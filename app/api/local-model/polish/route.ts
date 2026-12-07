import { NextResponse } from "next/server";
import { z } from "zod";
import { fetchWithTimeout } from "@/server/http";
import { withModelLease } from "@/server/model-limiter";
import { rejectCrossSiteWrite } from "@/server/local-api";
import { JSON_BODY_LIMITS, readJsonBody } from "@/server/json-body";
import { ApiError } from "@/server/errors";

const OLLAMA_URL = "http://127.0.0.1:11434/api/chat";
const SYSTEM_PROMPT = "你是中文课程笔记编辑，只做标点、断句、去口语、补术语释义，不增删事实";
const POLISH_DEADLINE_MS = 90_000;
const POLISH_SIMILARITY_MIN_RATIO = 0.5;

const requestSchema = z.object({
  sections: z.array(z.object({
    heading: z.string().max(500),
    body: z.string().max(20_000),
  })).min(1).max(20),
  model: z.string().trim().min(1).max(100),
  probe: z.boolean().optional().default(false),
}).strict().superRefine((input, context) => {
  const characters = input.sections.reduce((total, section) => total + section.heading.length + section.body.length, 0);
  if (characters > 100_000) {
    context.addIssue({ code: "custom", message: "润色总文本不得超过 100000 字" });
  }
});

const modelTermSchema = z.object({ en: z.string(), zh: z.string() });
const modelOutputSchema = z.object({
  body: z.string().min(1),
  terms: z.array(modelTermSchema).optional(),
});

type Section = z.infer<typeof requestSchema>["sections"][number];
type ModelOutput = z.infer<typeof modelOutputSchema>;
type SectionError = { index: number; code: string; detail?: LastErrorDetail | null };

type LastErrorDetail = {
  parseOk: boolean;
  lengthRatio: number;
  tokenRetention: number;
  bigramOverlap: number;
  rejected: boolean;
};

class ModelSectionError extends Error {
  detail: LastErrorDetail | null;

  constructor(code: string, detail: LastErrorDetail | null) {
    super(code);
    this.name = "ModelSectionError";
    this.detail = detail;
  }
}

function emptyErrorDetail(): LastErrorDetail {
  return { parseOk: false, lengthRatio: 0, tokenRetention: 0, bigramOverlap: 0, rejected: false };
}

function characterBigrams(text: string): Set<string> {
  const characters = Array.from(text);
  return new Set(characters.slice(1).map((character, index) => `${characters[index]}${character}`));
}

function factMetrics(originalBody: string, polishedBody: string): Omit<LastErrorDetail, "parseOk" | "rejected"> {
  const lengthRatio = originalBody.length === 0
    ? polishedBody.length === 0 ? 1 : 0
    : polishedBody.length / originalBody.length;
  const tokens = originalBody.match(/[A-Za-z][A-Za-z0-9+#.\-]*|\d+/g) ?? [];
  const normalizedBody = polishedBody.toLowerCase();
  const retained = tokens.filter((token) => normalizedBody.includes(token.toLowerCase())).length;
  const tokenRetention = tokens.length === 0 ? 1 : retained / tokens.length;
  const originalBigrams = characterBigrams(originalBody);
  const polishedBigrams = characterBigrams(polishedBody);
  const intersection = [...originalBigrams].filter((bigram) => polishedBigrams.has(bigram)).length;
  const bigramOverlap = originalBigrams.size === 0 ? 1 : intersection / originalBigrams.size;
  return { lengthRatio, tokenRetention, bigramOverlap };
}

// 少于 60 字时只豁免长度比和 bigram，英文词/数字仍须保留 80%；更长正文继续检查 bigram 重合度 50%。
export function isPolishFactPreserved(originalBody: string, polishedBody: string): boolean {
  if (originalBody.length === 0) return polishedBody.length === 0;
  const metrics = factMetrics(originalBody, polishedBody);
  if (metrics.tokenRetention < 0.8) return false;
  if (Array.from(originalBody).length < 60) return polishedBody.trim().length > 0;
  if (metrics.lengthRatio < 0.6 || metrics.lengthRatio > 1.4) return false;
  return metrics.bigramOverlap >= POLISH_SIMILARITY_MIN_RATIO;
}

function parseJsonCandidate(content: string): ModelOutput | null {
  try {
    const parsed = modelOutputSchema.safeParse(JSON.parse(content));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parseModelOutput(content: string): ModelOutput | null {
  const withoutFences = content.trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  const direct = parseJsonCandidate(withoutFences);
  if (direct) return direct;

  let start = withoutFences.indexOf("{");
  for (let attempt = 0; attempt < 3 && start >= 0; attempt += 1) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    let balanced = false;
    for (let index = start; index < withoutFences.length; index += 1) {
      const character = withoutFences[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === "\"") inString = false;
        continue;
      }
      if (character === "\"") {
        inString = true;
      } else if (character === "{") {
        depth += 1;
      } else if (character === "}") {
        depth -= 1;
        if (depth === 0) {
          const parsed = parseJsonCandidate(withoutFences.slice(start, index + 1));
          if (parsed) return parsed;
          start = withoutFences.indexOf("{", index + 1);
          balanced = true;
          break;
        }
      }
    }
    if (!balanced) start = withoutFences.indexOf("{", start + 1);
  }
  return null;
}

function isLocalConnectionRefused(reason: unknown): boolean {
  if (!(reason instanceof Error)) return false;
  const code = (reason as Error & { code?: string }).code;
  const cause = (reason as Error & { cause?: { code?: string } }).cause;
  return code === "ECONNREFUSED"
    || cause?.code === "ECONNREFUSED"
    || reason.message.includes("fetch failed")
    || reason.message.includes("ECONNREFUSED");
}

async function polishSection(section: Section, model: string, timeoutMs: number, signal: AbortSignal): Promise<ModelOutput> {
  const startedAt = Date.now();
  let response: Response;
  try {
    response = await withModelLease("interactive", "local-polish", () => fetchWithTimeout(OLLAMA_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      format: "json",
      think: false,
      options: {
        temperature: 0.2,
        num_ctx: 8192,
        num_predict: Math.min(2048, Math.max(1024, Math.ceil(section.body.length * 1.8) + 320)),
      },
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "user",
          content: `请润色以下课程章节。只返回 JSON 对象，不要输出 Markdown 或解释。body 字段只写润色后的正文，不要重复标题，不要添加“标题：”或“正文：”标签，正文长度保持在原文的 0.8 到 1.2 倍，不要增加解释、例子或新事实；术语释义只能放入 terms，不得写进 body：\n{"body":"润色后的正文","terms":[{"en":"需要释义的术语","zh":"中文释义"}]}\n\n标题：${section.heading}\n正文：${section.body}`,
        },
      ],
    }),
    cache: "no-store",
    redirect: "manual",
    signal,
    }, Math.min(120_000, timeoutMs)));
  } catch (reason) {
    const code = isLocalConnectionRefused(reason) && Date.now() - startedAt < 500
      ? "LOCAL_MODEL_NOT_RUNNING"
      : "LOCAL_MODEL_UNAVAILABLE";
    throw new ModelSectionError(code, null);
  }
  if (!response.ok) throw new ModelSectionError(`HTTP_${response.status}`, null);
  const payload = await response.json() as { done_reason?: string; message?: { content?: string } };
  const content = payload.message?.content;
  if (!content) throw new ModelSectionError("LOCAL_MODEL_INVALID_OUTPUT", emptyErrorDetail());
  const output = parseModelOutput(content);
  const detail: LastErrorDetail = output
    ? { parseOk: true, ...factMetrics(section.body, output.body), rejected: false }
    : emptyErrorDetail();
  if (payload.done_reason === "length") throw new ModelSectionError("LOCAL_MODEL_TRUNCATED", detail);
  if (!output) throw new ModelSectionError("LOCAL_MODEL_INVALID_OUTPUT", detail);
  return output;
}

function modelErrorCode(reason: unknown): string {
  if (reason instanceof Error && reason.message === "MODEL_BUSY") return reason.message;
  if (reason instanceof Error && (
    reason.message === "LOCAL_MODEL_INVALID_OUTPUT"
    || reason.message === "LOCAL_MODEL_REJECTED"
    || reason.message === "LOCAL_MODEL_TRUNCATED"
    || reason.message === "LOCAL_MODEL_NOT_RUNNING"
    || reason.message === "LOCAL_MODEL_UNAVAILABLE"
    || /^HTTP_\d+$/.test(reason.message)
  )) return reason.message;
  return "LOCAL_MODEL_UNAVAILABLE";
}

export async function POST(request: Request): Promise<Response> {
  const rejected = rejectCrossSiteWrite(request);
  if (rejected) return rejected;
  let input: z.infer<typeof requestSchema>;
  try {
    input = requestSchema.parse(await readJsonBody(request, JSON_BODY_LIMITS.polish));
  } catch (reason) {
    if (reason instanceof ApiError) {
      return NextResponse.json({
        error: { code: reason.code, message: reason.message },
      }, { status: reason.status });
    }
    return NextResponse.json({
      error: { code: "INVALID_REQUEST", message: "sections 与 model 为必填项；最多 20 节、单节正文 20000 字、总文本 100000 字" },
    }, { status: 400 });
  }

  const sections: Section[] = [];
  const terms: Array<z.infer<typeof modelTermSchema>> = [];
  const rejectedSections: number[] = [];
  const sectionErrors: SectionError[] = [];
  const startedAt = Date.now();
  let degraded = false;
  let truncated = false;
  let lastError: string | null = null;
  let lastErrorDetail: LastErrorDetail | null = null;
  // probe 只验证解析，不验证内容；sections 始终回填原文。
  let probeOk = input.probe;
  for (const [index, section] of input.sections.entries()) {
    if (request.signal.aborted) {
      sections.push(...input.sections.slice(index));
      for (let remainingIndex = index; remainingIndex < input.sections.length; remainingIndex += 1) {
        sectionErrors.push({ index: remainingIndex, code: "LOCAL_MODEL_ABORTED" });
      }
      degraded = true;
      truncated = true;
      probeOk = false;
      lastError ??= "LOCAL_MODEL_ABORTED";
      break;
    }
    const remaining = POLISH_DEADLINE_MS - (Date.now() - startedAt);
    if (remaining <= 0) {
      sections.push(...input.sections.slice(index));
      for (let remainingIndex = index; remainingIndex < input.sections.length; remainingIndex += 1) {
        sectionErrors.push({ index: remainingIndex, code: "LOCAL_MODEL_DEADLINE" });
      }
      degraded = true;
      truncated = true;
      probeOk = false;
      lastError ??= "LOCAL_MODEL_DEADLINE";
      break;
    }
    try {
      const output = await polishSection(section, input.model, remaining, request.signal);
      if (!input.probe && !isPolishFactPreserved(section.body, output.body)) {
        degraded = true;
        const detail = { parseOk: true, ...factMetrics(section.body, output.body), rejected: true };
        sectionErrors.push({ index, code: "LOCAL_MODEL_REJECTED", detail });
        if (lastError === null) {
          lastError = "LOCAL_MODEL_REJECTED";
          lastErrorDetail = detail;
        }
        rejectedSections.push(index);
        sections.push(section);
        continue;
      }
      sections.push(input.probe ? section : { heading: section.heading, body: output.body });
      if (output.terms) terms.push(...output.terms);
    } catch (reason) {
      degraded = true;
      probeOk = false;
      const code = request.signal.aborted ? "LOCAL_MODEL_ABORTED" : modelErrorCode(reason);
      const detail = reason instanceof ModelSectionError ? reason.detail : null;
      sectionErrors.push({ index, code, detail });
      if (lastError === null) {
        lastError = code;
        lastErrorDetail = detail;
      }
      sections.push(section);
    }
  }
  if (input.probe) {
    return NextResponse.json({ sections, sectionErrors, lastError, lastErrorDetail, probeOk });
  }
  const uniqueTerms = [...new Map(terms.map((term) => [term.en.toLowerCase(), term])).values()];
  return NextResponse.json({
    sections,
    ...(uniqueTerms.length > 0 ? { terms: uniqueTerms } : {}),
    degraded,
    truncated,
    rejectedSections,
    sectionErrors,
    lastError,
    lastErrorDetail,
    probeOk,
  });
}

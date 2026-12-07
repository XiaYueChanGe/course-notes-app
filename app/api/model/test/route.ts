import { NextResponse } from "next/server";
import { fetchModelEndpoint, normalizeModelBaseUrl, publicBaseUrl, type ModelLookup } from "@/server/model-endpoint";
import { z } from "zod";
import { withModelLease } from "@/server/model-limiter";
import { rejectCrossSiteWrite } from "@/server/local-api";
import { JSON_BODY_LIMITS, readJsonBody } from "@/server/json-body";
import { ApiError } from "@/server/errors";

const requestSchema = z.object({
  baseUrl: z.string().trim().min(1).max(2048),
  model: z.string().trim().min(1).max(200),
  apiKey: z.string().trim().min(1).max(4096),
  allowLocal: z.boolean().default(false),
}).strict();

export type ModelTestInput = z.infer<typeof requestSchema>;

export type ModelTestResult = {
  ok: boolean;
  status: number;
  reply?: string;
  error?: string;
};

export type ModelTestFetcher = (url: string, allowLocal: boolean, init: RequestInit) => Promise<Response>;

const TEST_PROMPT = "请只回复两个字：正常";
// D46：DeepSeek 等推理模型会先消耗 token 再产出正文，16 太小可能返回空 content。
export const MODEL_TEST_MAX_TOKENS = 512;
const TEST_TIMEOUT_MS = 20_000;

function json(result: ModelTestResult): Response {
  const httpStatus = result.ok ? 200 : result.status === 400 ? 400 : result.status === 413 ? 413 : result.status === 504 ? 504 : 502;
  return NextResponse.json(result, { status: httpStatus });
}

function safeText(value: string, apiKey: string): string {
  const text = value.split(apiKey).join("[API Key 已隐藏]").replace(/[\r\n]+/g, " ").trim().slice(0, 200);
  return text || "未知错误";
}

function upstreamError(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || !("error" in payload)) return null;
  if (!payload.error || typeof payload.error !== "object" || !("message" in payload.error)) return null;
  return typeof payload.error.message === "string" ? payload.error.message : null;
}

function modelReply(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || !("choices" in payload) || !Array.isArray(payload.choices)) {
    return null;
  }
  const first: unknown = payload.choices[0];
  if (!first || typeof first !== "object" || !("message" in first)) return null;
  if (!first.message || typeof first.message !== "object" || !("content" in first.message)) return null;
  return typeof first.message.content === "string" ? first.message.content : null;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// D46/D50：payload 构造（可测）。对 api.deepseek.com 条件发送 reasoning_effort=low。
export function buildModelTestPayload(model: string, baseUrl: string): { body: Record<string, unknown>; withReasoningEffort: boolean } {
  let hostname = "";
  try {
    hostname = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    hostname = "";
  }
  const withReasoningEffort = hostname === "api.deepseek.com" || hostname.endsWith(".api.deepseek.com");
  const body: Record<string, unknown> = {
    model,
    messages: [{ role: "user", content: TEST_PROMPT }],
    max_tokens: MODEL_TEST_MAX_TOKENS,
  };
  if (withReasoningEffort) body.reasoning_effort = "low";
  return { body, withReasoningEffort };
}

// D46/D50：上游 400 是否“明确不认识 reasoning_effort 字段”。
function reasoningFieldUnknown(payload: unknown, raw: string): boolean {
  const text = `${upstreamError(payload) ?? ""} ${raw}`.toLowerCase();
  return text.includes("reasoning_effort")
    || text.includes("reasoning effort")
    || text.includes("unsupported")
    || text.includes("unrecognized")
    || text.includes("unknown field")
    || text.includes("unexpected");
}

// D46/D50：错误映射（可测）。返回文本不得回显 Key（safeText 处理）。
export function mapModelTestError(status: number, payload: unknown, raw: string, apiKey: string): string {
  const upstream = upstreamError(payload) ?? (raw.trim() ? raw.trim() : "");
  const detail = upstream ? safeText(upstream, apiKey) : "";
  if (status === 401) return `401：API Key 无效或无权限${detail ? `（${detail}）` : ""}`;
  if (status === 400) return `400：${detail || "请求被上游拒绝"}；请检查模型名与 Base URL 是否正确`;
  return detail || `上游接口返回 ${status}`;
}

export async function runModelTest(
  input: ModelTestInput,
  fetcher: ModelTestFetcher,
  options: { resolve?: ModelLookup } = {},
): Promise<ModelTestResult> {
  let baseUrl: string;
  try {
    // D51：resolver 可注入（默认 dns.lookup），单测用 fake resolver 禁止真实 DNS。
    baseUrl = await publicBaseUrl(normalizeModelBaseUrl(input.baseUrl), input.allowLocal, options.resolve);
  } catch (reason) {
    // D51：非法 Base URL 单独返回 400，不得落入外层 catch 的 502。
    const message = reason instanceof Error ? reason.message : "API 地址不合法";
    return { ok: false, status: 400, error: safeText(`API 地址不合法：${message}`, input.apiKey) };
  }
  const post = (body: Record<string, unknown>) => fetcher(`${baseUrl}/chat/completions`, input.allowLocal, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    cache: "no-store",
    redirect: "manual",
  });
  const { body, withReasoningEffort } = buildModelTestPayload(input.model, baseUrl);
  let response = await withModelLease("interactive", "model-test", () => post(body));
  let raw = await response.text();
  let payload: unknown = parseJson(raw);
  if (!response.ok && withReasoningEffort && response.status === 400 && reasoningFieldUnknown(payload, raw)) {
    // D46：上游不认识 reasoning_effort 时自动重试一次（去掉该字段），不会第二次重试。
    const retryBody = { ...body };
    delete retryBody.reasoning_effort;
    response = await withModelLease("interactive", "model-test", () => post(retryBody));
    raw = await response.text();
    payload = parseJson(raw);
  }
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      error: mapModelTestError(response.status, payload, raw, input.apiKey),
    };
  }
  const reply = modelReply(payload);
  if (!reply || !reply.trim()) {
    return {
      ok: false,
      status: 502,
      error: "模型返回空内容，可能推理占满 token；已提高 max_tokens=512，请检查模型名是否正确",
    };
  }
  return { ok: true, status: response.status, reply: safeText(reply, input.apiKey) };
}

export async function POST(request: Request): Promise<Response> {
  const rejected = rejectCrossSiteWrite(request);
  if (rejected) return rejected;
  let input: ModelTestInput;
  try {
    input = requestSchema.parse(await readJsonBody(request, JSON_BODY_LIMITS.modelTest));
  } catch (reason) {
    if (reason instanceof ApiError && reason.status === 413) {
      return json({ ok: false, status: 413, error: reason.message });
    }
    return json({ ok: false, status: 400, error: "baseUrl、model、apiKey 均为必填项，且请求格式必须正确" });
  }

  try {
    return json(await runModelTest(input, (url, allowLocal, init) => fetchModelEndpoint(url, allowLocal, init, TEST_TIMEOUT_MS)));
  } catch (reason) {
    const timeout = reason instanceof Error && ["TimeoutError", "AbortError"].includes(reason.name);
    return json({
      ok: false,
      status: timeout ? 504 : 502,
      error: safeText(
        timeout ? "模型接口请求超过 20 秒" : reason instanceof Error ? reason.message : "模型接口请求失败",
        input.apiKey,
      ),
    });
  }
}

import { z } from "zod";
import { generatedNoteSchema, type GeneratedNote, type TranscriptInput } from "@/lib/api/contracts";
import { mindmapNodeSchema, type MindmapNode, type Note } from "@/lib/db/schema";
import { ERROR_MESSAGES } from "@/lib/errors";
import { ApiError } from "@/server/errors";
import { fetchModelEndpoint } from "@/server/model-endpoint";
import { withModelLease } from "@/server/model-limiter";

// 不超过该字数时单次调用完成（保持原有行为）；超过则走分块理解与合并流程。
const SINGLE_PASS_CHARACTER_BUDGET = 60_000;
// 每个分块的理解上限，按完整 segment 边界切分，避免丢句与重复。
const CHUNK_CHARACTER_BUDGET = 24_000;
// 全量覆盖的安全边界；超过即返回可见失败，绝不悄悄截断。
const MAX_CHUNKS = 8;

type ModelConfig = { baseUrl: string; model: string; apiKey: string; allowLocal?: boolean };
export type GenerationProgress =
  | { mode: "chunk"; done: number; total: number }
  | { mode: "single" }
  | { mode: "merge" };
type ProgressReporter = (percent: number, meta?: GenerationProgress) => void;
type TranscriptSegments = TranscriptInput["segments"];

function hasCompleteModelConfig(modelConfig?: ModelConfig): modelConfig is ModelConfig {
  return Boolean(
    modelConfig?.baseUrl.trim()
    && modelConfig.model.trim()
    && modelConfig.apiKey.trim(),
  );
}

function requireDeepSeekModel(modelConfig?: ModelConfig): string {
  const model = hasCompleteModelConfig(modelConfig)
    ? modelConfig.model.trim()
    : process.env.DEEPSEEK_MODEL?.trim();
  if (!model) {
    throw new ApiError(
      "AI_NOT_CONFIGURED",
      503,
      "已配置 Key 但未配置 DEEPSEEK_MODEL（请填写服务商实际 model id）",
    );
  }
  return model;
}

export interface TranscriptChunk {
  index: number;
  segments: TranscriptSegments;
  characters: number;
}

export function chunkTranscriptSegments(
  segments: TranscriptSegments,
  budget: number = CHUNK_CHARACTER_BUDGET,
): TranscriptChunk[] {
  const chunks: TranscriptChunk[] = [];
  let current: TranscriptSegments = [];
  let characters = 0;
  for (const segment of segments) {
    const length = segment.text.length;
    if (current.length > 0 && characters + length > budget) {
      chunks.push({ index: chunks.length, segments: current, characters });
      current = [];
      characters = 0;
    }
    current.push(segment);
    characters += length;
    if (length > budget) {
      chunks.push({ index: chunks.length, segments: current, characters });
      current = [];
      characters = 0;
    }
  }
  if (current.length > 0) {
    chunks.push({ index: chunks.length, segments: current, characters });
  }
  return chunks;
}

function systemPrompt(): string {
  return `你是中文课程笔记整理器。只能使用给定材料中的内容，禁止补充课程外知识。输出严格 JSON，格式为 {"summary":"...","sections":[{"heading":"...","body":"...","level":0,"uncertain":false,"examples":[{"text":"...","refs":[{"t":秒数}]}]}],"terms":[{"en":"英文术语","zh":"中文解释"}]}。
结构化规则：
0. 先通读全部给定材料（全部转写片段或全部分块整理结果），summary 必须用 2-4 句概括整门课的核心主题与主要结论，忠于原文、简明，不得只概括开头或某个局部。
1. 在理解全课的基础上按语义与主题切分，禁止按字数、段数或固定时长机械切分。
2. 每节只围绕一个核心观点，不得塞入多个并列观点。
3. 小标题直接概括该节结论，不超过 20 个汉字；禁止使用泛标题：其他、其他内容、总结、小结、杂项、补充、结语、重点总结、扩展。
4. level 只能为 0（章）、1（节）、2（点），最多三层。第一节必须为 level 0；level 1 前必须有 level 0，level 2 前必须有 level 1，不得跳级。
5. 因果类内容优先按“原因或核心结论 → 影响因素 → 作用过程 → 结果”组织。解释放 body，例子放 examples，不塞进 heading。
6. 保留重要解释与例子；合并重复表达后，body 仍须解释为什么，不得只留结论。
7. 不得补充材料没有的事实、因果关系、时间戳或例子。证据不足时写 "uncertain":true，正文只保留有依据的内容，不要额外添加标记。
8. 每个 examples[].refs[].t 必须逐字数值等于某个给定片段的 start，不得为凑数编造。
英文术语写入 en，中文解释写入 zh。若内容不是中文为主的学科、工具或人文社政课程，只输出 {"error":"OUT_OF_SCOPE"}。`;
}

function chunkDigestPrompt(): string {
  return `你是课程转写分块整理助手。输入是按时间排列的部分转写片段（全课的一个连续分块）。只依据本块内容输出严格 JSON：{"topics":[{"heading":"...","body":"...","examples":[{"text":"...","refs":[{"t":秒数}]}],"terms":[{"en":"英文术语","zh":"中文解释"}]}]}。
分块整理规则：
1. 按语义把本块内容分为若干话题，每块至少一个话题，每话题只讲一个核心主题。
2. heading 直接概括该话题结论，不超过 20 个汉字；禁止使用泛标题：其他、其他内容、总结、小结、杂项、补充、结语、重点总结、扩展。
3. body 完整保留该话题的关键论述、数据与因果链，不得只写结论；合并重复表达但不得丢信息。
4. examples[].refs[].t 必须逐字数值等于输入片段的 start，不得编造；没有合适例子时 examples 为空数组。
5. terms 只收本块出现过的英文术语，没有时为空数组。
6. 本块只是全课的一部分：不要写全课总结，不要推测其他分块内容，不得补充块外知识。`;
}

async function requestCompletion(
  messages: Array<{ role: "system" | "user"; content: string }>,
  signal?: AbortSignal,
  modelConfig?: ModelConfig,
): Promise<string> {
  const useModelConfig = hasCompleteModelConfig(modelConfig);
  const key = useModelConfig ? modelConfig.apiKey.trim() : process.env.DEEPSEEK_API_KEY?.trim();
  if (!key) throw new ApiError("AI_NOT_CONFIGURED", 503);
  const baseUrl = (
    useModelConfig
      ? modelConfig.baseUrl.trim()
      : process.env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com"
  ).replace(/\/$/, "");
  const model = requireDeepSeekModel(modelConfig);
  const failureMessage = useModelConfig ? "本机模型配置请求失败" : "服务端模型请求失败";
  let response: Response;
  try {
    response = await withModelLease("queue", "deepseek", () => fetchModelEndpoint(`${baseUrl}/chat/completions`, modelConfig?.allowLocal ?? false, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.2,
        response_format: { type: "json_object" },
      }),
      cache: "no-store",
      redirect: "manual",
      signal,
    }, 120_000));
  } catch (reason) {
    if (signal?.aborted) throw reason;
    throw new ApiError("AI_REQUEST_FAILED", 503, failureMessage);
  }
  if (!response.ok) throw new ApiError("AI_REQUEST_FAILED", 503, failureMessage);
  const body = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
  const content = body.choices?.[0]?.message?.content;
  if (!content) throw new ApiError("AI_INVALID_OUTPUT", 503);
  return content;
}

function validMindmapTimes(
  node: NonNullable<GeneratedNote["mindmap"]>,
  allowedTimes: Set<number>,
): boolean {
  return (node.t === undefined || allowedTimes.has(node.t))
    && node.children.every((child) => validMindmapTimes(child, allowedTimes));
}

export const GENERIC_HEADINGS = new Set(["其他", "其他内容", "总结", "小结", "杂项", "补充", "结语", "重点总结", "扩展"]);

function headingHanCount(heading: string): number {
  return (heading.match(/[㐀-鿿]/g) ?? []).length;
}

function validateSectionStructure(note: GeneratedNote): void {
  let previousLevel = 0;
  for (const [index, section] of note.sections.entries()) {
    if (headingHanCount(section.heading) > 20) throw new ApiError("AI_INVALID_OUTPUT", 503, `第 ${index + 1} 节标题超过 20 个汉字`);
    if (GENERIC_HEADINGS.has(section.heading.trim())) throw new ApiError("AI_INVALID_OUTPUT", 503, `第 ${index + 1} 节使用泛标题`);
    const level = section.level ?? 0;
    if (index === 0 && level !== 0) throw new ApiError("AI_INVALID_OUTPUT", 503, "首个章节必须为 level 0");
    if (level > previousLevel + 1) throw new ApiError("AI_INVALID_OUTPUT", 503, `第 ${index + 1} 节 level 跳级`);
    previousLevel = level;
  }
}

function parseOutput(content: string, allowedTimes: Set<number>): GeneratedNote {
  const cleaned = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let value: unknown;
  try {
    value = JSON.parse(cleaned);
  } catch {
    throw new ApiError("AI_INVALID_OUTPUT", 503);
  }
  if (typeof value === "object" && value !== null && "error" in value && value.error === "OUT_OF_SCOPE") {
    throw new ApiError("OUT_OF_SCOPE", 422);
  }
  const parsed = generatedNoteSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("；");
    throw new ApiError("AI_INVALID_OUTPUT", 503, issues);
  }
  validateSectionStructure(parsed.data);
  const validRefs = parsed.data.sections.every((section) => section.examples.every((example) =>
    example.refs.length > 0 && example.refs.every((ref) => allowedTimes.has(ref.t))));
  if (!validRefs) throw new ApiError("AI_INVALID_OUTPUT", 503, "例子 refs 为空或时间戳不在白名单");
  return parsed.data;
}

const chunkTopicSchema = z.object({
  heading: z.string().refine((value) => value.trim().length > 0, "话题标题不能为空"),
  body: z.string().refine((value) => value.trim().length > 0, "话题正文不能为空"),
  examples: z.array(z.object({
    text: z.string().refine((value) => value.trim().length > 0, "例子文本不能为空"),
    refs: z.array(z.object({ t: z.number().nonnegative() })).min(1, "例子必须至少有一个时间戳引用"),
  })),
  terms: z.array(z.object({ en: z.string(), zh: z.string() })),
});

const chunkDigestSchema = z.object({
  topics: z.array(chunkTopicSchema).min(1, "每块至少整理出一个话题"),
});

export type ChunkDigest = z.infer<typeof chunkDigestSchema>;

function parseChunkDigest(content: string, chunk: TranscriptChunk): ChunkDigest {
  const cleaned = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let value: unknown;
  try {
    value = JSON.parse(cleaned);
  } catch {
    throw new ApiError("AI_INVALID_OUTPUT", 503, `第 ${chunk.index + 1} 块分块整理输出不是有效 JSON`);
  }
  const parsed = chunkDigestSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("；");
    throw new ApiError("AI_INVALID_OUTPUT", 503, `第 ${chunk.index + 1} 块分块整理输出未通过校验：${issues}`);
  }
  const chunkTimes = new Set(chunk.segments.map((segment) => segment.start));
  for (const [topicIndex, topic] of parsed.data.topics.entries()) {
    if (headingHanCount(topic.heading) > 20) {
      throw new ApiError("AI_INVALID_OUTPUT", 503, `第 ${chunk.index + 1} 块第 ${topicIndex + 1} 个话题标题超过 20 个汉字`);
    }
    if (GENERIC_HEADINGS.has(topic.heading.trim())) {
      throw new ApiError("AI_INVALID_OUTPUT", 503, `第 ${chunk.index + 1} 块第 ${topicIndex + 1} 个话题使用泛标题`);
    }
    for (const example of topic.examples) {
      if (!example.refs.every((ref) => chunkTimes.has(ref.t))) {
        throw new ApiError("AI_INVALID_OUTPUT", 503, `第 ${chunk.index + 1} 块例子时间戳不在本分块白名单内`);
      }
    }
  }
  return parsed.data;
}

function transcriptSource(segments: TranscriptSegments): string {
  return JSON.stringify({
    segments: segments.map((segment) => ({
      start: segment.start,
      end: segment.end,
      text: segment.text,
    })),
  });
}

async function requestChunkDigest(
  chunk: TranscriptChunk,
  signal: AbortSignal | undefined,
  modelConfig: ModelConfig | undefined,
): Promise<ChunkDigest> {
  const messages: Array<{ role: "system" | "user"; content: string }> = [
    { role: "system", content: chunkDigestPrompt() },
    {
      role: "user",
      content: `这是全课转写按时间顺序切出的第 ${chunk.index + 1} 个连续分块，请整理：${transcriptSource(chunk.segments)}`,
    },
  ];
  const first = await requestCompletion(messages, signal, modelConfig);
  let failureReason = "未知结构错误";
  try {
    return parseChunkDigest(first, chunk);
  } catch (reason) {
    failureReason = reason instanceof Error ? reason.message : String(reason);
    console.warn(`[shiye] AI 分块整理首次校验失败（块 ${chunk.index + 1}）：${failureReason}`);
  }
  const repaired = await requestCompletion([
    ...messages,
    {
      role: "user",
      content: `上一次输出未通过结构或时间戳校验。失败原因：${failureReason}。请重新输出完整合法 JSON，不要输出 Markdown。每个 examples[].refs[].t 必须等于输入片段 start。上次输出如下：${first.slice(0, 20_000)}`,
    },
  ], signal, modelConfig);
  return parseChunkDigest(repaired, chunk);
}

function digestSource(chunks: TranscriptChunk[], digests: ChunkDigest[]): string {
  return JSON.stringify({
    chunks: chunks.map((chunk, index) => ({
      chunkIndex: chunk.index + 1,
      timeRange: {
        start: chunk.segments[0]?.start ?? 0,
        end: chunk.segments[chunk.segments.length - 1]?.end ?? 0,
      },
      segmentCount: chunk.segments.length,
      topics: digests[index].topics,
    })),
  });
}

async function generateFromMaterial(
  userContent: string,
  allowedTimes: Set<number>,
  signal: AbortSignal | undefined,
  modelConfig: ModelConfig | undefined,
): Promise<GeneratedNote> {
  const messages: Array<{ role: "system" | "user"; content: string }> = [
    { role: "system", content: systemPrompt() },
    { role: "user", content: userContent },
  ];
  const first = await requestCompletion(messages, signal, modelConfig);
  let failureReason = "未知结构错误";
  try {
    return parseOutput(first, allowedTimes);
  } catch (reason) {
    if (reason instanceof ApiError && reason.code === "OUT_OF_SCOPE") throw reason;
    failureReason = reason instanceof Error ? reason.message : String(reason);
    console.warn(`[shiye] AI 笔记首次校验失败：${failureReason}`);
  }
  const repaired = await requestCompletion([
    ...messages,
    {
      role: "user",
      content: `上一次输出未通过结构或时间戳校验。失败原因：${failureReason}。请重新输出完整合法 JSON，不要输出 Markdown。每个 refs.t 必须等于输入片段 start。上次输出如下：${first.slice(0, 60_000)}`,
    },
  ], signal, modelConfig);
  try {
    return parseOutput(repaired, allowedTimes);
  } catch (reason) {
    if (reason instanceof ApiError && reason.code === "OUT_OF_SCOPE") throw reason;
    console.warn(`[shiye] AI 笔记第二次校验失败：${reason instanceof Error ? reason.message : String(reason)}`);
    throw new ApiError("AI_INVALID_OUTPUT", 503, ERROR_MESSAGES.AI_INVALID_OUTPUT);
  }
}

export async function generateNotes(
  transcript: TranscriptInput,
  signal?: AbortSignal,
  modelConfig?: ModelConfig,
  onProgress?: ProgressReporter,
): Promise<GeneratedNote> {
  if (!hasCompleteModelConfig(modelConfig) && !process.env.DEEPSEEK_API_KEY?.trim()) {
    throw new ApiError("AI_NOT_CONFIGURED", 503);
  }
  requireDeepSeekModel(modelConfig);
  const segments = transcript.segments;
  if (segments.length === 0) throw new ApiError("AI_INVALID_OUTPUT", 503, "转写稿为空");
  const allowedTimes = new Set(segments.map((segment) => segment.start));
  const totalCharacters = segments.reduce((total, segment) => total + segment.text.length, 0);
  if (totalCharacters <= SINGLE_PASS_CHARACTER_BUDGET) {
    onProgress?.(10, { mode: "single" });
    const note = await generateFromMaterial(
      `根据以下已确认转写生成笔记：${transcriptSource(segments)}`,
      allowedTimes,
      signal,
      modelConfig,
    );
    onProgress?.(95, { mode: "single" });
    return note;
  }

  const chunks = chunkTranscriptSegments(segments);
  if (chunks.length > MAX_CHUNKS) {
    throw new ApiError(
      "TRANSCRIPT_TOO_LONG",
      422,
      `转写共 ${totalCharacters} 字，按完整片段切分为 ${chunks.length} 块，超过单任务 ${MAX_CHUNKS} 块的处理上限`,
    );
  }
  const digests: ChunkDigest[] = [];
  for (const chunk of chunks) {
    const digest = await requestChunkDigest(chunk, signal, modelConfig);
    digests.push(digest);
    onProgress?.(Math.round(10 + 50 * ((chunk.index + 1) / chunks.length)), { mode: "chunk", done: chunk.index + 1, total: chunks.length });
  }
  onProgress?.(70, { mode: "merge" });
  const note = await generateFromMaterial(
    `全课转写按时间顺序分块整理结果如下（块间不重叠、不遗漏，汇总时请综合全课内容而不是拼接各块）：${digestSource(chunks, digests)}`,
    allowedTimes,
    signal,
    modelConfig,
  );
  onProgress?.(95, { mode: "merge" });
  return note;
}

function parseMindmapOutput(content: string, allowedTimes: Set<number>): MindmapNode {
  const cleaned = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let value: unknown;
  try {
    value = JSON.parse(cleaned);
  } catch {
    throw new ApiError("AI_INVALID_OUTPUT", 503);
  }
  const parsed = mindmapNodeSchema.safeParse(value);
  if (!parsed.success || !validMindmapTimes(parsed.data, allowedTimes)) {
    throw new ApiError("AI_INVALID_OUTPUT", 503);
  }
  const ids = new Set<string>();
  function visit(node: MindmapNode): void {
    if (ids.has(node.id)) throw new ApiError("AI_INVALID_OUTPUT", 503);
    ids.add(node.id);
    node.children.forEach(visit);
  }
  visit(parsed.data);
  return parsed.data;
}

export async function generateMindmap(
  note: Note,
  title: string,
  signal?: AbortSignal,
  modelConfig?: ModelConfig,
): Promise<MindmapNode> {
  const allowedTimes = new Set(note.sections.flatMap((section) => section.examples.flatMap((example) => example.refs.map((ref) => ref.t))));
  const source = JSON.stringify({
    title,
    summary: note.summary,
    sections: note.sections.map((section) => ({
      heading: section.heading,
      body: section.body,
      examples: section.examples,
    })),
  });
  const messages: Array<{ role: "system" | "user"; content: string }> = [
    {
      role: "system",
      content: "你只根据当前笔记重建思维导图，不生成或修改笔记。输出严格 JSON：{\"id\":\"root\",\"label\":\"课程中心主题\",\"children\":[{\"id\":\"section-1\",\"label\":\"章节\",\"t\":秒数,\"children\":[{\"id\":\"point-1\",\"label\":\"要点\",\"t\":秒数,\"children\":[]}]}]}。id 必须唯一，children 必须是数组，t 只能使用输入 examples.refs 中已有的时间，没有依据时省略 t。",
    },
    { role: "user", content: `根据以下当前笔记生成导图：${source}` },
  ];
  const first = await requestCompletion(messages, signal, modelConfig);
  try {
    return parseMindmapOutput(first, allowedTimes);
  } catch {
    const repaired = await requestCompletion([
      ...messages,
      { role: "user", content: `上一次输出未通过导图结构或时间戳校验。请重新输出完整合法 JSON，不要输出 Markdown，不要生成笔记。上次输出如下：${first.slice(0, 60_000)}` },
    ], signal, modelConfig);
    return parseMindmapOutput(repaired, allowedTimes);
  }
}

import { z } from "zod";
import type { Note, ReplacementAnnotation, ReplacementScope } from "@/lib/db/schema";
import { getTermCheckParagraphs, type LocalTermSuggestion, type TermCheckParagraph } from "@/lib/notes/term-check";
import { ApiError } from "@/server/errors";
import { getDb } from "@/server/db";
import { withModelLease } from "@/server/model-limiter";
import { fetchModelEndpoint, publicBaseUrl } from "@/server/model-endpoint";

export const TERM_CHECK_TIMEOUT_MS = 60_000;
export type TermCheckStatus = "waiting_consent" | "running" | "timeout" | "canceled" | "failed" | "done";
export type TermCheckDto = {
  id: string;
  status: TermCheckStatus;
  hitCount: number;
  charCount: number;
  model: string | null;
  expectedCalls: number;
  suggestions: LocalTermSuggestion[];
  errorCode: string | null;
};
type ModelConfig = { baseUrl: string; model: string; apiKey: string; allowLocal: boolean };
type TermCheckInput = {
  id: string;
  clientId: string;
  note: Note;
  term: { en: string; zh: string };
  scopes: ReplacementScope[];
  annotations?: ReplacementAnnotation[];
  modelConfig?: ModelConfig;
};
type Row = {
  id: string;
  client_id: string;
  note_id: string;
  status: TermCheckStatus;
  term_json: string;
  scope_json: string;
  hit_count: number;
  char_count: number;
  model: string | null;
  payload_json: string | null;
  result_json: string | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
};

const SuggestionSchema = z.object({
  suggestions: z.array(z.object({ en: z.string(), zh: z.string(), reason: z.string() })).default([]),
});
const globalChecks = globalThis as unknown as { shiyeTermCheckControllers?: Map<string, AbortController> };
const controllers = globalChecks.shiyeTermCheckControllers ??= new Map<string, AbortController>();

function toDto(row: Row): TermCheckDto {
  return {
    id: row.id,
    status: row.status,
    hitCount: row.hit_count,
    charCount: row.char_count,
    model: row.model,
    expectedCalls: row.hit_count > 0 ? 1 : 0,
    suggestions: row.result_json ? JSON.parse(row.result_json) as LocalTermSuggestion[] : [],
    errorCode: row.error_code,
  };
}

function abortRunning(id: string, reason: DOMException): void {
  controllers.get(id)?.abort(reason);
  getDb().prepare("DELETE FROM model_leases WHERE owner_id = ?").run(id);
}

function getRow(id: string, clientId: string): Row | undefined {
  const row = getDb().prepare("SELECT * FROM term_check_requests WHERE id = ? AND client_id = ?").get(id, clientId) as Row | undefined;
  if (!row) return undefined;
  const staleRunning = row.status === "running"
    && new Date(row.updated_at).getTime() <= Date.now() - 30_000
    && (getDb().prepare("SELECT COUNT(*) AS count FROM model_leases WHERE owner_id = ? AND expires_at > ?").get(row.id, new Date().toISOString()) as { count: number }).count === 0;
  if (staleRunning) {
    const now = new Date().toISOString();
    getDb().prepare("UPDATE term_check_requests SET status = 'timeout', error_code = 'CHECK_TIMEOUT', updated_at = ? WHERE id = ?").run(now, id);
    abortRunning(id, new DOMException("术语核查已超时", "TimeoutError"));
    row.status = "timeout";
    row.error_code = "CHECK_TIMEOUT";
    row.updated_at = now;
  }
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    if (["waiting_consent", "running"].includes(row.status)) {
      const now = new Date().toISOString();
      getDb().prepare("UPDATE term_check_requests SET status = 'timeout', error_code = 'CHECK_TIMEOUT', updated_at = ? WHERE id = ?").run(now, id);
      abortRunning(id, new DOMException("术语核查已超时", "TimeoutError"));
      row.status = "timeout";
      row.error_code = "CHECK_TIMEOUT";
      row.updated_at = now;
    } else {
      getDb().prepare("DELETE FROM term_check_requests WHERE id = ?").run(id);
      throw new ApiError("PAYLOAD_EXPIRED", 410);
    }
  }
  return row;
}

function modelDisplayName(config?: ModelConfig): string {
  return config?.model ?? (process.env.DEEPSEEK_MODEL?.trim() || "deepseek-chat");
}

async function callModel(row: Row, paragraphs: TermCheckParagraph[], config: ModelConfig | undefined, timeoutMs: number): Promise<LocalTermSuggestion[]> {
  const apiKey = config?.apiKey ?? process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) throw new ApiError("AI_NOT_CONFIGURED", 503);
  const controller = new AbortController();
  controllers.set(row.id, controller);
  const timeout = setTimeout(() => controller.abort(new DOMException("术语核查已超时", "TimeoutError")), timeoutMs);
  timeout.unref();
  try {
    const configuredBaseUrl = config?.baseUrl ?? (process.env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com");
    const baseUrl = await publicBaseUrl(configuredBaseUrl, config?.allowLocal ?? false);
    const current = getDb().prepare("SELECT status FROM term_check_requests WHERE id = ?").get(row.id) as { status: TermCheckStatus };
    if (current.status !== "running") throw new DOMException("术语核查已取消", "AbortError");
    const model = row.model ?? modelDisplayName(config);
    const source = JSON.stringify({ paragraphs });
    return await withModelLease("interactive", row.id, async () => {
      const beforeFetch = getDb().prepare("SELECT status FROM term_check_requests WHERE id = ?").get(row.id) as { status: TermCheckStatus };
      if (beforeFetch.status !== "running") throw new DOMException("术语核查已取消", "AbortError");
      const response = await fetchModelEndpoint(`${baseUrl}/chat/completions`, config?.allowLocal ?? false, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          temperature: 0.1,
          reasoning_effort: "low",
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: "只返回疑似术语和不一致建议，不改正文。输出 JSON：{\"suggestions\":[{\"en\":\"...\",\"zh\":\"...\",\"reason\":\"...\"}]}" },
            { role: "user", content: `核查这些命中段落：${source}` },
          ],
        }),
        cache: "no-store",
        redirect: "manual",
        signal: controller.signal,
      }, timeoutMs);
      if (!response.ok) throw new ApiError("AI_REQUEST_FAILED", 503);
      const body = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
      const content = body.choices?.[0]?.message?.content;
      if (!content) throw new ApiError("AI_INVALID_OUTPUT", 503);
      const parsed = SuggestionSchema.safeParse(JSON.parse(content));
      if (!parsed.success) throw new ApiError("AI_INVALID_OUTPUT", 503);
      return parsed.data.suggestions;
    });
  } finally {
    clearTimeout(timeout);
    controllers.delete(row.id);
  }
}

export async function createTermCheck(input: TermCheckInput): Promise<TermCheckDto> {
  const existing = getRow(input.id, input.clientId);
  if (existing) return toDto(existing);
  const expired = getDb().prepare("SELECT id, client_id FROM term_check_requests WHERE expires_at <= ? OR (status = 'running' AND updated_at <= ?)")
    .all(new Date().toISOString(), new Date(Date.now() - 30_000).toISOString()) as Array<{ id: string; client_id: string }>;
  for (const row of expired) {
    try {
      getRow(row.id, row.client_id);
    } catch (reason) {
      if (!(reason instanceof ApiError && reason.code === "PAYLOAD_EXPIRED")) throw reason;
    }
  }
  getDb().prepare("DELETE FROM term_check_requests WHERE expires_at <= ? AND status NOT IN ('waiting_consent', 'running')").run(new Date().toISOString());
  const active = getDb().prepare(
    "SELECT id FROM term_check_requests WHERE status IN ('waiting_consent', 'running') LIMIT 1",
  ).get();
  if (active) throw new ApiError("MODEL_BUSY", 429);
  const paragraphs = getTermCheckParagraphs(input.note, input.term, input.scopes, input.annotations ?? []);
  const now = new Date().toISOString();
  getDb().prepare(`
    INSERT INTO term_check_requests(
      id, client_id, note_id, status, term_json, scope_json, hit_count, char_count,
      model, payload_json, result_json, error_code, created_at, updated_at, expires_at
    ) VALUES (?, ?, ?, 'waiting_consent', ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
  `).run(
    input.id,
    input.clientId,
    input.note.courseId,
    JSON.stringify(input.term),
    JSON.stringify(input.scopes),
    paragraphs.length,
    paragraphs.reduce((total, paragraph) => total + paragraph.text.length, 0),
    modelDisplayName(input.modelConfig),
    JSON.stringify(paragraphs),
    now,
    now,
    new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  );
  return toDto(getRow(input.id, input.clientId) as Row);
}

export async function consentTermCheck(id: string, clientId: string, config?: ModelConfig, timeoutMs = TERM_CHECK_TIMEOUT_MS): Promise<TermCheckDto> {
  const row = getRow(id, clientId);
  if (!row) throw new ApiError("TASK_NOT_FOUND", 404);
  if (row.status !== "waiting_consent") return toDto(row);
  const paragraphs = row.payload_json ? JSON.parse(row.payload_json) as TermCheckParagraph[] : [];
  if (paragraphs.length === 0) {
    const now = new Date().toISOString();
    getDb().prepare("UPDATE term_check_requests SET status = 'done', result_json = '[]', updated_at = ? WHERE id = ?").run(now, id);
    return toDto(getRow(id, clientId) as Row);
  }
  const now = new Date().toISOString();
  getDb().prepare("UPDATE term_check_requests SET status = 'running', updated_at = ? WHERE id = ?").run(now, id);
  try {
    const suggestions = await callModel(row, paragraphs, config, timeoutMs);
    const finishedAt = new Date().toISOString();
    getDb().prepare("UPDATE term_check_requests SET status = 'done', result_json = ?, updated_at = ? WHERE id = ? AND status = 'running'")
      .run(JSON.stringify(suggestions), finishedAt, id);
  } catch (reason) {
    const current = getRow(id, clientId) as Row;
    if (current.status === "canceled" || current.status === "timeout") return toDto(current);
    const code = reason instanceof ApiError && reason.code === "MODEL_BUSY"
      ? "MODEL_BUSY"
      : reason instanceof Error && reason.name === "TimeoutError"
        ? "CHECK_TIMEOUT"
        : "CHECK_FAILED";
    getDb().prepare("UPDATE term_check_requests SET status = ?, error_code = ?, updated_at = ? WHERE id = ? AND status = 'running'")
      .run(code === "CHECK_TIMEOUT" ? "timeout" : "failed", code, new Date().toISOString(), id);
  }
  return toDto(getRow(id, clientId) as Row);
}

export async function cancelTermCheck(id: string, clientId: string): Promise<TermCheckDto> {
  const row = getRow(id, clientId);
  if (!row) throw new ApiError("TASK_NOT_FOUND", 404);
  if (row.status === "waiting_consent" || row.status === "running") {
    const now = new Date().toISOString();
    getDb().prepare("UPDATE term_check_requests SET status = 'canceled', updated_at = ? WHERE id = ?").run(now, id);
    abortRunning(id, new DOMException("术语核查已取消", "AbortError"));
  }
  return toDto(getRow(id, clientId) as Row);
}

export async function cancelActiveTermChecks(clientId: string): Promise<number> {
  const rows = getDb().prepare(
    "SELECT id FROM term_check_requests WHERE client_id = ? AND status IN ('waiting_consent', 'running')",
  ).all(clientId) as Array<{ id: string }>;
  for (const row of rows) await cancelTermCheck(row.id, clientId);
  return rows.length;
}

export function getTermCheck(id: string, clientId: string): TermCheckDto {
  const row = getRow(id, clientId);
  if (!row) throw new ApiError("TASK_NOT_FOUND", 404);
  return toDto(row);
}

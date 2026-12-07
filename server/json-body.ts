import { ApiError } from "@/server/errors";

export const JSON_BODY_LIMITS = {
  task: 2 * 1024 * 1024,
  command: 16 * 1024,
  modelTest: 16 * 1024,
  polish: 256 * 1024,
  termCheck: 2 * 1024 * 1024,
} as const;

function sizeLabel(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${bytes / (1024 * 1024)}MB` : `${bytes / 1024}KB`;
}

function tooLarge(maxBytes: number): ApiError {
  return new ApiError("INVALID_REQUEST", 413, `请求体超过 ${sizeLabel(maxBytes)} 上限`);
}

function assertDepth(value: unknown, maxDepth: number): void {
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 1 }];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (!current.value || typeof current.value !== "object") continue;
    if (current.depth > maxDepth) {
      throw new ApiError("INVALID_REQUEST", 400, `JSON 嵌套深度超过 ${maxDepth} 层上限`);
    }
    const children = Array.isArray(current.value) ? current.value : Object.values(current.value);
    for (const child of children) pending.push({ value: child, depth: current.depth + 1 });
  }
}

export async function readJsonBody(
  request: Request,
  maxBytes: number,
  maxDepth = 40,
): Promise<unknown> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge(maxBytes);
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (request.body) {
    const reader = request.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw tooLarge(maxBytes);
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new ApiError("INVALID_REQUEST", 400, "请求体不是有效 JSON");
  }
  assertDepth(value, maxDepth);
  return value;
}

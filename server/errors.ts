import { ERROR_MESSAGES, type ErrorCode } from "@/lib/errors";

export class ApiError extends Error {
  constructor(
    public readonly code: ErrorCode,
    public readonly status: number,
    message?: string,
    public readonly extra?: Record<string, unknown>,
    public readonly internalMessage?: string,
  ) {
    super(message ?? ERROR_MESSAGES[code]);
    this.name = "ApiError";
  }
}

export function asApiError(reason: unknown): ApiError {
  if (reason instanceof ApiError) return reason;
  return new ApiError(
    "BILIBILI_UNAVAILABLE",
    503,
    undefined,
    undefined,
    reason instanceof Error ? reason.message : String(reason),
  );
}

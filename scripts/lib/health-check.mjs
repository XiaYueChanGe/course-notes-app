export async function readHealthResponse(url, timeoutMs) {
  const startedAt = performance.now();
  const elapsedMs = () => Math.round(performance.now() - startedAt);
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        payload: null,
        reason: "HTTP_STATUS",
        errorMessage: `HTTP ${response.status}`,
        elapsedMs: elapsedMs(),
      };
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      return {
        ok: false,
        status: response.status,
        payload: null,
        reason: "INVALID_JSON",
        errorMessage: "健康接口没有返回有效 JSON",
        elapsedMs: elapsedMs(),
      };
    }
    return { ok: true, status: response.status, payload, reason: "OK", errorMessage: "", elapsedMs: elapsedMs() };
  } catch (error) {
    const name = error instanceof Error ? error.name : "UnknownError";
    return {
      ok: false,
      status: null,
      payload: null,
      reason: name === "TimeoutError" || name === "AbortError" ? "TIMEOUT" : "CONNECTION_FAILED",
      errorMessage: error instanceof Error ? error.message : String(error),
      elapsedMs: elapsedMs(),
    };
  }
}

export function healthReadiness(payload, instanceId, buildId) {
  if (payload?.instanceId !== instanceId || payload?.buildId !== buildId) {
    return { ready: false, reason: "INSTANCE_MISMATCH" };
  }
  if (payload?.db?.ok !== true) return { ready: false, reason: "DB_NOT_READY" };
  if (payload?.worker?.alive !== true) return { ready: false, reason: "WORKER_NOT_READY" };
  return { ready: true, reason: "READY" };
}

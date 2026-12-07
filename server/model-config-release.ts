const APP_URL = process.env.SHIYE_APP_URL ?? "http://127.0.0.1:3000";

export async function releaseModelConfigViaHttp(
  token: string,
): Promise<{ ok: boolean; status?: number }> {
  try {
    const response = await fetch(`${APP_URL}/api/worker/model-config/release`, {
      method: "POST",
      headers: {
        "x-worker-token": token,
        "x-worker-secret": process.env.SHIYE_WORKER_SECRET ?? "",
      },
      signal: AbortSignal.timeout(5000),
      cache: "no-store",
      redirect: "manual",
    });
    return { ok: response.ok, status: response.status };
  } catch {
    return { ok: false };
  }
}

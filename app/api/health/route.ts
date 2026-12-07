import { connection, NextResponse } from "next/server";
import { apiResponse } from "@/server/api-response";
import { DB_DRIVER, getDb, getWorkerState } from "@/server/db";
import { remainingModelConfigTokens } from "@/server/model-config-store";
import { getTaskConcurrency } from "@/server/queue";
import { getWhisperHealth, getWhisperHealthSnapshot } from "@/server/whisper/probe";

type LocalModelHealth = { reachable: boolean; model: string | null };
let localModelSnapshot: LocalModelHealth = { reachable: false, model: null };

export async function getLocalModelHealth(): Promise<LocalModelHealth> {
  if (process.env.SHIYE_STARTUP_TEST === "1") return localModelSnapshot;
  try {
    const response = await fetch("http://127.0.0.1:11434/api/tags", {
      cache: "no-store",
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return localModelSnapshot = { reachable: false, model: null };
    const payload = await response.json() as { models?: Array<{ name?: string }> };
    return localModelSnapshot = { reachable: true, model: payload.models?.[0]?.name ?? null };
  } catch {
    return localModelSnapshot = { reachable: false, model: null };
  }
}

type HealthPayloadOptions = {
  diagnostics?: boolean;
  loadWhisper?: () => ReturnType<typeof getWhisperHealth>;
  loadLocalModel?: () => ReturnType<typeof getLocalModelHealth>;
};

export async function getHealthPayload({
  diagnostics = false,
  loadWhisper = getWhisperHealth,
  loadLocalModel = getLocalModelHealth,
}: HealthPayloadOptions = {}) {
  const whisper = diagnostics
    ? process.env.SHIYE_STARTUP_TEST === "1"
      ? { available: false, missing: ["隔离启动测试已跳过"], python: null }
      : await loadWhisper()
    : getWhisperHealthSnapshot();
  const localModel = diagnostics ? await loadLocalModel() : localModelSnapshot;
  const worker = getWorkerState();
  const alive = Boolean(worker.heartbeat_at
    && Date.now() - new Date(worker.heartbeat_at).getTime() <= 45_000);
  const db = getDb().prepare("SELECT 1 AS ok").get() as { ok: number };
  return {
    deepseek: {
      configured: Boolean(process.env.DEEPSEEK_API_KEY?.trim()),
      model: process.env.DEEPSEEK_MODEL?.trim() || null,
    },
    whisper,
    worker: { alive, lastHeartbeat: worker.heartbeat_at },
    db: { ok: db.ok === 1, driver: DB_DRIVER },
    concurrency: getTaskConcurrency(),
    pendingModelConfigs: remainingModelConfigTokens(),
    localModel,
    instanceId: process.env.SHIYE_INSTANCE_ID ?? null,
    buildId: process.env.SHIYE_BUILD_ID ?? null,
  };
}

export async function GET(request: Request): Promise<Response> {
  await connection();
  const diagnostics = new URL(request.url).searchParams.get("diagnostics") === "1";
  return apiResponse(async () => NextResponse.json(await getHealthPayload({ diagnostics })));
}

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fetchPublicSubtitles, fetchVideoInfo, type VideoInfo } from "@/server/bilibili/api";
import { ERROR_MESSAGES } from "@/lib/errors";
import { getTaskRow as getTaskRowRaw, recordTaskEvent as recordTaskEventRaw, type TaskRow } from "@/server/db";
import { generateMindmap, generateNotes } from "@/server/deepseek/generate";
import { ApiError } from "@/server/errors";
import { releaseModelConfigViaHttp } from "@/server/model-config-release";
import { publicBaseUrl } from "@/server/model-endpoint";
import {
  claimNextTask as claimNextTaskRaw,
  cleanup as cleanupRaw,
  clearTaskModelToken as clearTaskModelTokenRaw,
  completeTask as completeTaskRaw,
  failTask as failTaskRaw,
  findTasksWithModelToken as findTasksWithModelTokenRaw,
  getTaskConcurrency,
  heartbeat as heartbeatRaw,
  heartbeatWorker as heartbeatWorkerRaw,
  isCancelRequested,
  markTaskCancelled as markTaskCancelledRaw,
  readTaskInput,
  reclaimStale as reclaimStaleRaw,
  startWorkerInstance as startWorkerInstanceRaw,
  updateTaskProgress as updateTaskProgressRaw,
} from "@/server/queue";
import { OperationCancelledError } from "@/server/task-control";
import { getWhisperHealth } from "@/server/whisper/probe";
import { runWhisper } from "@/server/whisper/runner";
import { withModelLease } from "@/server/model-limiter";

const environmentFile = path.join(process.cwd(), ".env.local");
if (!process.env.SHIYE_WORKER_SECRET && existsSync(environmentFile)) process.loadEnvFile(environmentFile);

let stopping = false;
let lastCleanup = 0;

function log(event: string, taskId: string | null, detail: string): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, taskId, detail }));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const SQLITE_BUSY_MAX_ATTEMPTS = 10;
const SQLITE_BUSY_RETRY_MS = 200;

function isSqliteBusy(reason: unknown): boolean {
  if (!(reason instanceof Error)) return false;
  if ((reason as NodeJS.ErrnoException).code === "SQLITE_BUSY") return true;
  return reason.message.includes("database is locked");
}

async function withSqliteBusyRetry<T>(name: string, operation: () => T): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return operation();
    } catch (reason) {
      if (!isSqliteBusy(reason) || attempt >= SQLITE_BUSY_MAX_ATTEMPTS) {
        if (isSqliteBusy(reason)) {
          log("sqlite_busy_exhausted", null, `${name} 重试 ${SQLITE_BUSY_MAX_ATTEMPTS} 次仍 SQLITE_BUSY`);
        }
        throw reason;
      }
      await sleep(SQLITE_BUSY_RETRY_MS);
    }
  }
}

// D45：主循环函数与任务内写路径统一接入 SQLite busy 重试。
// 重试耗尽后抛错：主循环函数的异常由 main().catch 记 worker_fatal 并退出、由启动器重启；
// 任务内函数的异常由 processTask 捕获并按任务失败/取消处理，随后由 reclaimStale 兜底重新认领。
// 各封装只调用对应的 Raw 原函数、互不调用，无递归/死锁；isCancelRequested 为同步热路径读，
// 保持原样（读取仍有 busy_timeout=10000 兜底）。
const claimNextTask = (excludeIds: string[] = [], instanceId = "") =>
  withSqliteBusyRetry("claimNextTask", () => claimNextTaskRaw(excludeIds, instanceId));
const cleanup = () => withSqliteBusyRetry("cleanup", () => cleanupRaw());
const clearTaskModelToken = (taskId: string) =>
  withSqliteBusyRetry("clearTaskModelToken", () => clearTaskModelTokenRaw(taskId));
const completeTask = (
  taskId: string,
  result: { source: "bilibili_subtitle" | "whisper" | null; payload: unknown; payloadExpiresAt: string | null },
) => withSqliteBusyRetry("completeTask", () => completeTaskRaw(taskId, result));
const failTask = (taskId: string, code: string, message: string, internalMessage?: string) =>
  withSqliteBusyRetry("failTask", () => failTaskRaw(taskId, code, message, internalMessage));
const findTasksWithModelToken = (statuses: Array<TaskRow["status"]>) =>
  withSqliteBusyRetry("findTasksWithModelToken", () => findTasksWithModelTokenRaw(statuses));
const getTaskRow = (id: string) => withSqliteBusyRetry("getTaskRow", () => getTaskRowRaw(id));
const heartbeat = (taskId: string) => withSqliteBusyRetry("heartbeat", () => heartbeatRaw(taskId));
const heartbeatWorker = (instanceId = "") =>
  withSqliteBusyRetry("heartbeatWorker", () => heartbeatWorkerRaw(instanceId));
const markTaskCancelled = (taskId: string) =>
  withSqliteBusyRetry("markTaskCancelled", () => markTaskCancelledRaw(taskId));
const recordTaskEvent = (taskId: string, status: string, message: string) =>
  withSqliteBusyRetry("recordTaskEvent", () => recordTaskEventRaw(taskId, status, message));
const reclaimStale = (instanceId = "") =>
  withSqliteBusyRetry("reclaimStale", () => reclaimStaleRaw(instanceId));
const startWorkerInstance = (instanceId: string) =>
  withSqliteBusyRetry("startWorkerInstance", () => startWorkerInstanceRaw(instanceId));
const updateTaskProgress = (taskId: string, stage: string, progress: number) =>
  withSqliteBusyRetry("updateTaskProgress", () => updateTaskProgressRaw(taskId, stage, progress));

async function videoInfo(task: TaskRow): Promise<VideoInfo> {
  const input = readTaskInput<{ ownerName?: string; cid?: number }>(task);
  if (task.bvid && task.title && task.duration_sec !== null && input.ownerName && input.cid) {
    return {
      bvid: task.bvid,
      title: task.title,
      durationSec: task.duration_sec,
      ownerName: input.ownerName,
      cid: input.cid,
    };
  }
  if (!task.url) throw new ApiError("INVALID_URL", 400);
  return fetchVideoInfo(task.url);
}

async function processTranscribe(task: TaskRow, signal: AbortSignal): Promise<void> {
  const info = await videoInfo(task);
  await updateTaskProgress(task.id, "读取 B 站公开字幕", 15);
  try {
    const segments = await fetchPublicSubtitles(info);
    if (signal.aborted) throw new OperationCancelledError();
    await completeTask(task.id, {
      source: "bilibili_subtitle",
      payload: {
        kind: "transcribe",
        bvid: info.bvid,
        title: info.title,
        ownerName: info.ownerName,
        durationSec: info.durationSec,
        source: "bilibili_subtitle",
        segments,
      },
      payloadExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    await releaseTaskModelConfig(task);
  } catch (reason) {
    if (signal.aborted || isCancelRequested(task.id)) throw new OperationCancelledError();
    if (!(reason instanceof ApiError) || reason.code !== "NO_SUBTITLE") throw reason;
    await recordTaskEvent(task.id, "processing", `NO_SUBTITLE: ${reason.internalMessage ?? reason.message}`);
    const health = await getWhisperHealth(true);
    if (!health.available || !health.python || !task.url) {
      const missing = health.missing.length > 0 ? health.missing.join("、") : "任务 URL";
      await failTask(task.id, "WHISPER_UNAVAILABLE", `公开字幕不可用；Whisper 当前不可用：${missing}`);
      await releaseTaskModelConfig(task);
      return;
    }
    await updateTaskProgress(task.id, "公开字幕不可用，Whisper 转写中", 20);
    const { segments, elapsedSec, audioSec } = await withModelLease("queue", task.id, () => runWhisper({
      python: health.python!,
      url: task.url!,
      model: process.env.WHISPER_MODEL?.trim() || "small",
      onProgress: (percent) => {
        void updateTaskProgress(task.id, "Whisper 转写中", 20 + percent * 0.79).catch((reason: unknown) => {
          log("task_progress_failed", task.id, reason instanceof Error ? reason.message : String(reason));
        });
      },
      shouldCancel: () => signal.aborted || isCancelRequested(task.id),
    }));
    if (signal.aborted) throw new OperationCancelledError();
    if (segments.length === 0) {
      throw new ApiError("WHISPER_FAILED", 503, "未识别到语音内容（可能是纯音乐、静音或无人声）");
    }
    if (elapsedSec !== undefined && audioSec !== undefined && audioSec > 0) {
      await recordTaskEvent(
        task.id,
        "processing",
        `Whisper 完成：音频 ${Math.round(audioSec)}s，耗时 ${Math.round(elapsedSec)}s（${(elapsedSec / audioSec).toFixed(2)}x）`,
      );
    }
    await completeTask(task.id, {
      source: "whisper",
      payload: {
        kind: "transcribe",
        bvid: info.bvid,
        title: info.title,
        ownerName: info.ownerName,
        durationSec: info.durationSec,
        source: "whisper",
        segments,
      },
      payloadExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    await releaseTaskModelConfig(task);
  }
}

const APP_URL = process.env.SHIYE_APP_URL ?? "http://127.0.0.1:3000";

type ModelConfigReleaseResult = "released" | "failed" | "unauthorized";

async function releaseTaskModelConfig(task: TaskRow): Promise<ModelConfigReleaseResult> {
  const { modelToken } = readTaskInput<{ modelToken?: string }>(task);
  if (!modelToken) return "released";
  let status: number | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await releaseModelConfigViaHttp(modelToken);
    if (result.ok) return "released";
    if (result.status === 401) return "unauthorized";
    status = result.status;
  }
  await recordTaskEvent(task.id, "release", `模型配置释放失败：HTTP ${status ?? "请求失败"}`);
  return "failed";
}

async function processNotes(task: TaskRow, signal: AbortSignal): Promise<void> {
  const input = readTaskInput<{
    transcript?: Parameters<typeof generateNotes>[0];
    operation?: "mindmap";
    note?: Parameters<typeof generateMindmap>[0];
    title?: string;
    modelToken?: string;
  }>(task);
  if (input.operation === "mindmap" ? !input.note || !input.title : !input.transcript) {
    await failTask(task.id, "INVALID_REQUEST", input.operation === "mindmap" ? "任务缺少当前笔记或课程标题" : "任务缺少已确认的转写稿");
    await releaseTaskModelConfig(task);
    return;
  }
  let modelConfig: { baseUrl: string; model: string; apiKey: string; allowLocal: boolean } | undefined;
  if (input.modelToken) {
    let responseStatus: number | undefined;
    let failureCode:
      | "WORKER_UNAUTHORIZED"
      | "MODEL_CONFIG_EXPIRED"
      | "MODEL_CONFIG_INVALID"
      | "MODEL_CONFIG_UNAVAILABLE" = "MODEL_CONFIG_UNAVAILABLE";
    try {
      const response = await fetch(`${APP_URL}/api/worker/model-config`, {
        method: "POST",
        headers: {
          "x-worker-token": input.modelToken,
          "x-worker-secret": process.env.SHIYE_WORKER_SECRET ?? "",
        },
        signal: AbortSignal.timeout(5000),
        cache: "no-store",
        redirect: "manual",
      });
      responseStatus = response.status;
      if (response.status === 401) {
        failureCode = "WORKER_UNAUTHORIZED";
        throw new Error(failureCode);
      }
      if (response.status === 404) {
        failureCode = "MODEL_CONFIG_EXPIRED";
        throw new Error(failureCode);
      }
      if (!response.ok) throw new Error("MODEL_CONFIG_UNAVAILABLE");
      const config = await response.json().catch(() => null) as {
        baseUrl?: unknown;
        model?: unknown;
        apiKey?: unknown;
        allowLocal?: unknown;
      } | null;
      if (
        typeof config?.baseUrl !== "string"
        || typeof config.model !== "string"
        || typeof config.apiKey !== "string"
        || typeof config.allowLocal !== "boolean"
      ) {
        failureCode = "MODEL_CONFIG_INVALID";
        throw new Error(failureCode);
      }
      let baseUrl: string;
      try {
        baseUrl = await publicBaseUrl(config.baseUrl, config.allowLocal);
      } catch {
        await recordTaskEvent(task.id, "failed", "本机模型配置读取失败：地址校验未通过");
        await failTask(task.id, "MODEL_CONFIG_BLOCKED", ERROR_MESSAGES.MODEL_CONFIG_BLOCKED);
        await releaseTaskModelConfig(task);
        return;
      }
      modelConfig = {
        baseUrl,
        model: config.model,
        apiKey: config.apiKey,
        allowLocal: config.allowLocal,
      };
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      const status = responseStatus === undefined ? "" : `；HTTP ${responseStatus}`;
      await recordTaskEvent(task.id, "failed", `本机模型配置读取失败：${message}${status}`.slice(0, 300));
      await failTask(task.id, failureCode, ERROR_MESSAGES[failureCode]);
      await releaseTaskModelConfig(task);
      return;
    }
  }
  if (input.operation === "mindmap" && input.note && input.title) {
    if (!input.note.contentHash) {
      await failTask(task.id, "INVALID_REQUEST", "当前笔记缺少 contentHash，无法绑定导图");
      await releaseTaskModelConfig(task);
      return;
    }
    await updateTaskProgress(task.id, "AI 重建思维导图（不修改笔记）", 25);
    const tree = await generateMindmap(input.note, input.title, signal, modelConfig);
    if (signal.aborted) throw new OperationCancelledError();
    await completeTask(task.id, {
      source: null,
      payload: {
        kind: "mindmap",
        mindmap: tree,
        noteContentHash: input.note.contentHash,
        ...(input.modelToken ? { modelToken: input.modelToken } : {}),
      },
      payloadExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    if (await releaseTaskModelConfig(task) === "released") await clearTaskModelToken(task.id);
    return;
  }
  if (!input.transcript) {
    await failTask(task.id, "INVALID_REQUEST", "任务缺少已确认的转写稿");
    await releaseTaskModelConfig(task);
    return;
  }
  await updateTaskProgress(task.id, "DeepSeek 生成结构化笔记", 25);
  const notes = await generateNotes(input.transcript, signal, modelConfig, (percent, meta) => {
    const stage = meta?.mode === "chunk"
      ? `DeepSeek 分块整理（${meta.done}/${meta.total} 块）`
      : meta?.mode === "merge"
        ? "DeepSeek 汇总分块结果"
        : "DeepSeek 生成结构化笔记";
    void updateTaskProgress(task.id, stage, 25 + Math.round(percent * 0.7)).catch((reason: unknown) => {
      log("task_progress_failed", task.id, reason instanceof Error ? reason.message : String(reason));
    });
  });
  if (signal.aborted) throw new OperationCancelledError();
  await completeTask(task.id, {
    source: null,
    payload: {
      kind: "notes",
      notes,
      ...(input.modelToken ? { modelToken: input.modelToken } : {}),
    },
    payloadExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  });
  if (await releaseTaskModelConfig(task) === "released") clearTaskModelToken(task.id);
}

async function processTask(task: TaskRow): Promise<void> {
  const controller = new AbortController();
  const cancelTimer = setInterval(() => {
    if (isCancelRequested(task.id)) controller.abort();
  }, 5000);
  const heartbeatTimer = setInterval(() => {
    void heartbeat(task.id).catch((reason: unknown) => {
      log("task_heartbeat_failed", task.id, reason instanceof Error ? reason.message : String(reason));
    });
  }, 15_000);
  try {
    if (task.kind === "transcribe") await processTranscribe(task, controller.signal);
    else await processNotes(task, controller.signal);
    const current = await getTaskRow(task.id);
    if (current?.status === "done") log("task_done", task.id, current.source ?? task.kind);
    else if (current?.status === "failed") log("task_failed", task.id, current.error_code ?? "UNKNOWN");
  } catch (reason) {
    if (controller.signal.aborted || reason instanceof OperationCancelledError) {
      await markTaskCancelled(task.id);
      await releaseTaskModelConfig(task);
      log("task_cancelled", task.id, "子进程或网络请求已终止");
    } else {
      const error = reason instanceof ApiError ? reason : null;
      const fullMessage = reason instanceof Error ? reason.message : String(reason);
      await failTask(
        task.id,
        error?.code ?? "WORKER_FAILED",
        error?.message ?? fullMessage.replace(/[\r\n]+/g, " ").trim().slice(0, 300),
        error?.internalMessage ?? fullMessage,
      );
      await releaseTaskModelConfig(task);
      log("task_failed", task.id, error?.code ?? "WORKER_FAILED");
    }
  } finally {
    clearInterval(cancelTimer);
    clearInterval(heartbeatTimer);
  }
}

async function main(): Promise<void> {
  const instanceId = randomUUID();
  await startWorkerInstance(instanceId);
  await heartbeatWorker(instanceId);
  const workerTimer = setInterval(() => {
    void heartbeatWorker(instanceId).catch((reason: unknown) => {
      log("worker_fatal", null, `heartbeatWorker: ${reason instanceof Error ? reason.message : String(reason)}`);
      process.exit(1);
    });
  }, 15_000);
  const activeTasks = new Map<string, Promise<void>>();
  log("worker_started", null, `pid=${process.pid} concurrency=${getTaskConcurrency()} instance=${instanceId}`);
  while (!stopping) {
    await reclaimStale(instanceId);
    while (activeTasks.size < getTaskConcurrency()) {
      const task = await claimNextTask([...activeTasks.keys()], instanceId);
      if (!task) break;
      log("task_claimed", task.id, task.kind);
      const running = processTask(task)
        .catch((reason: unknown) => {
          log("task_failed", task.id, reason instanceof Error ? reason.name : "UnknownError");
        })
        .finally(() => {
          if (activeTasks.get(task.id) === running) activeTasks.delete(task.id);
        });
      activeTasks.set(task.id, running);
    }
    if (Date.now() - lastCleanup > 10 * 60 * 1000) {
      const result = await cleanup();
      lastCleanup = Date.now();
      if (result.expiredPayloads || result.temporaryFiles || result.events || result.terminalTasks) {
        log("cleanup", null, JSON.stringify(result));
      }
      const pendingModelConfigs = await findTasksWithModelToken(["done", "failed", "cancelled"]);
      if (pendingModelConfigs.length > 0) {
        log("model_config_cleanup", null, `待释放模型配置 ${pendingModelConfigs.length} 条`);
      }
      for (const pendingTask of pendingModelConfigs.slice(0, 20)) {
        const releaseResult = await releaseTaskModelConfig(pendingTask);
        if (releaseResult === "unauthorized") {
          log("model_config_release_paused", null, `本地服务密钥不可用，暂缓释放 ${pendingModelConfigs.length} 条`);
          break;
        }
        if (releaseResult === "released") await clearTaskModelToken(pendingTask.id);
      }
    }
    await sleep(1000);
  }
  await Promise.allSettled(activeTasks.values());
  clearInterval(workerTimer);
}

process.on("SIGINT", () => { stopping = true; });
process.on("SIGTERM", () => { stopping = true; });

void main().catch((reason: unknown) => {
  log("worker_fatal", null, reason instanceof Error ? reason.message : String(reason));
  process.exit(1);
});

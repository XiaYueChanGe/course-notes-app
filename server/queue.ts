import { randomUUID } from "node:crypto";
import { readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { transcriptInputSchema, type TaskDto, type TaskPayload, type TranscriptInput } from "@/lib/api/contracts";
import { noteSchema, type Note } from "@/lib/db/schema";
import { ERROR_MESSAGES } from "@/lib/errors";
import { fetchVideoInfo } from "@/server/bilibili/api";
import { getDb, getTaskRow, insertTaskEvent, TMP_DIR, type TaskRow } from "@/server/db";
import { ApiError } from "@/server/errors";

export const STALE_AFTER_MS = 5 * 60 * 1000;
export const PAYLOAD_TTL_MS = 24 * 60 * 60 * 1000;
export const TERMINAL_TASK_RETENTION_DAYS = 30;
export const TERMINAL_TASKS_PER_CLIENT = 200;

export function getTaskConcurrency(): number {
  const configured = Number.parseInt(process.env.TASK_CONCURRENCY ?? "", 10);
  return Number.isFinite(configured) && configured > 0 ? configured : 3;
}

function now(): string {
  return new Date().toISOString();
}

function today(): string {
  return new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export function queuePosition(taskId: string): number {
  const db = getDb();
  const task = getTaskRow(taskId);
  if (!task || task.status !== "queued") return 0;
  const row = db.prepare(`
    SELECT COUNT(*) AS count FROM tasks
    WHERE status = 'queued' AND created_at < ?
  `).get(task.created_at) as { count: number };
  return row.count + 1;
}

export function toTaskDto(task: TaskRow, includeQueuePosition = false): TaskDto {
  const input = readTaskInput<{ operation?: "mindmap"; kind?: string }>(task);
  return {
    id: task.id,
    kind: task.kind,
    ...(input.operation === "mindmap" || input.kind === "mindmap" ? { operation: "mindmap" as const } : {}),
    bvid: task.bvid,
    title: task.title,
    status: task.status,
    stage: task.stage,
    progress: task.progress,
    source: task.source,
    errorCode: task.error_code,
    errorMessage: task.error_message,
    createdAt: task.created_at,
    updatedAt: task.updated_at,
    ...(includeQueuePosition ? { queuePosition: queuePosition(task.id) } : {}),
  };
}

export function listTasks(clientId: string, legacyClientId = clientId): TaskDto[] {
  const db = getDb();
  const active = db.prepare(
    "SELECT * FROM tasks WHERE (client_id = ? OR client_id = ?) AND status IN ('queued', 'processing') ORDER BY created_at DESC",
  ).all(clientId, legacyClientId) as TaskRow[];
  const terminal = db.prepare(
    "SELECT * FROM tasks WHERE (client_id = ? OR client_id = ?) AND status IN ('done', 'failed', 'cancelled') ORDER BY updated_at DESC LIMIT ?",
  ).all(clientId, legacyClientId, TERMINAL_TASKS_PER_CLIENT) as TaskRow[];
  return [...active, ...terminal]
    .sort((left, right) => right.created_at.localeCompare(left.created_at))
    .map((row) => toTaskDto(row));
}

export function getTask(id: string, clientId: string, legacyClientId = clientId): TaskDto {
  return toTaskDto(ownedTask(id, clientId, legacyClientId), true);
}

function recordPreflightFailure(clientId: string, url: string, error: ApiError): void {
  if (["DUPLICATE", "INVALID_URL"].includes(error.code)) return;
  const db = getDb();
  const id = randomUUID();
  const timestamp = now();
  db.transaction(() => {
    db.prepare(`
      INSERT INTO tasks(
        id, kind, client_id, url, status, stage, progress, error_code, error_message,
        created_at, updated_at, finished_at
      ) VALUES (?, 'transcribe', ?, ?, 'failed', '预检失败', 0, ?, ?, ?, ?, ?)
    `).run(id, clientId, url, error.code, error.message, timestamp, timestamp, timestamp);
    insertTaskEvent(db, id, "failed", error.internalMessage ?? error.message);
  })();
}

export async function createTranscribeTask(
  { clientId, url }: { clientId: string; url: string },
): Promise<{ taskId: string; status: "queued"; queuePosition: number }> {
  let info;
  try {
    info = await fetchVideoInfo(url);
  } catch (reason) {
    const error = reason instanceof ApiError
      ? reason
      : new ApiError("BILIBILI_UNAVAILABLE", 503, undefined, undefined,
          reason instanceof Error ? reason.message : String(reason));
    recordPreflightFailure(clientId, url, error);
    throw error;
  }

  const db = getDb();
  const taskId = randomUUID();
  try {
    return db.transaction(() => {
      const duplicate = db.prepare(`
        SELECT id FROM tasks
        WHERE client_id = ? AND bvid = ? AND kind = 'transcribe'
          AND status IN ('queued', 'processing', 'done')
      `).get(clientId, info.bvid);
      if (duplicate) throw new ApiError("DUPLICATE", 409, ERROR_MESSAGES.COURSE_EXISTS, { bvid: info.bvid });

      const timestamp = now();
      db.prepare(`
        INSERT INTO tasks(
          id, kind, client_id, bvid, url, title, duration_sec, status, stage,
          progress, payload_json, created_at, updated_at
        ) VALUES (?, 'transcribe', ?, ?, ?, ?, ?, 'queued', '等待 worker', 0, ?, ?, ?)
      `).run(
        taskId,
        clientId,
        info.bvid,
        url,
        info.title,
        info.durationSec,
        JSON.stringify({ ownerName: info.ownerName, cid: info.cid }),
        timestamp,
        timestamp,
      );
      db.prepare(`
        INSERT INTO client_usage(client_id, day, count) VALUES (?, ?, 1)
        ON CONFLICT(client_id, day) DO UPDATE SET count = count + 1
      `).run(clientId, today());
      insertTaskEvent(db, taskId, "queued", `任务已创建；B 站 view 预检通过，cid=${info.cid}`);
      return { taskId, status: "queued" as const, queuePosition: queuePosition(taskId) };
    })();
  } catch (reason) {
    if (reason instanceof ApiError) throw reason;
    if (reason instanceof Error && reason.message.includes("UNIQUE constraint failed")) {
      throw new ApiError("DUPLICATE", 409, ERROR_MESSAGES.COURSE_EXISTS, { bvid: info.bvid });
    }
    throw reason;
  }
}

export function createNotesTask(
  { clientId, bvid, transcript, modelToken }: { clientId: string; bvid: string; transcript: TranscriptInput; modelToken?: string },
): { taskId: string; status: "queued"; queuePosition: number } {
  const parsed = transcriptInputSchema.parse(transcript);
  const text = parsed.segments.map((segment) => segment.text).join("");
  const visibleCharacters = Array.from(text.replace(/\s/g, ""));
  const cjkCharacters = Array.from(text).filter((character) => /[\u3400-\u9fff]/u.test(character));
  const ratio = visibleCharacters.length === 0 ? 0 : cjkCharacters.length / visibleCharacters.length;
  if (ratio < 0.3) throw new ApiError("OUT_OF_SCOPE", 422);

  const db = getDb();
  const taskId = randomUUID();
  return db.transaction(() => {
    const timestamp = now();
    db.prepare(`
      INSERT INTO tasks(
        id, kind, client_id, bvid, status, stage, progress, payload_json, created_at, updated_at
      ) VALUES (?, 'notes', ?, ?, 'queued', '等待 worker', 0, ?, ?, ?)
    `).run(taskId, clientId, bvid, JSON.stringify({ transcript: parsed, modelToken }), timestamp, timestamp);
    insertTaskEvent(db, taskId, "queued", "笔记生成任务已创建");
    return { taskId, status: "queued" as const, queuePosition: queuePosition(taskId) };
  })();
}

export function createMindmapTask(
  { clientId, bvid, title, note, modelToken }: { clientId: string; bvid: string; title: string; note: Note; modelToken?: string },
): { taskId: string; status: "queued"; queuePosition: number } {
  const parsed = noteSchema.parse(note);
  if (parsed.status === "stale") {
    throw new ApiError("INVALID_REQUEST", 409, "笔记已过期，请先重新生成笔记");
  }
  if (!parsed.contentHash) {
    throw new ApiError("INVALID_REQUEST", 409, "当前笔记缺少 contentHash，无法绑定导图");
  }
  const db = getDb();
  const taskId = randomUUID();
  return db.transaction(() => {
    const timestamp = now();
    db.prepare(`
      INSERT INTO tasks(
        id, kind, client_id, bvid, title, status, stage, progress, payload_json, created_at, updated_at
      ) VALUES (?, 'notes', ?, ?, ?, 'queued', 'AI 导图重建排队', 0, ?, ?, ?)
    `).run(taskId, clientId, bvid, title, JSON.stringify({ operation: "mindmap", note: parsed, title, modelToken }), timestamp, timestamp);
    insertTaskEvent(db, taskId, "queued", "AI 导图重建任务已创建，不重新生成笔记");
    return { taskId, status: "queued" as const, queuePosition: queuePosition(taskId) };
  })();
}

function syncWorkerState(db: ReturnType<typeof getDb>, timestamp: string): void {
  const taskIds = (db.prepare("SELECT id FROM tasks WHERE status = 'processing' ORDER BY created_at ASC")
    .all() as Array<{ id: string }>).map((task) => task.id);
  db.prepare(`
    INSERT INTO worker_state(id, heartbeat_at, current_task_id) VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET heartbeat_at = excluded.heartbeat_at,
      current_task_id = excluded.current_task_id
  `).run(timestamp, JSON.stringify(taskIds));
}

export function claimNextTask(excludeIds: string[] = [], instanceId = ""): TaskRow | null {
  const db = getDb();
  const claimedTask = db.transaction(() => {
    const processing = db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE status = 'processing'")
      .get() as { count: number };
    if (processing.count >= getTaskConcurrency()) return null;
    const exclusion = excludeIds.length > 0 ? `AND id NOT IN (${excludeIds.map(() => "?").join(",")})` : "";
    const candidate = db.prepare(
      `SELECT * FROM tasks WHERE status = 'queued' AND cancel_requested = 0 ${exclusion} ORDER BY created_at ASC LIMIT 1`,
    ).get(...excludeIds) as TaskRow | undefined;
    if (!candidate) {
      syncWorkerState(db, now());
      return null;
    }
    const timestamp = now();
    const claimed = db.prepare(`
      UPDATE tasks SET status = 'processing', stage = 'worker 已领取',
        started_at = ?, heartbeat_at = ?, updated_at = ?, worker_instance = ?
      WHERE id = ? AND status = 'queued'
    `).run(timestamp, timestamp, timestamp, instanceId || null, candidate.id);
    if (claimed.changes !== 1) return null;
    syncWorkerState(db, timestamp);
    insertTaskEvent(db, candidate.id, "processing", "worker 已领取任务");
    return getTaskRow(candidate.id) ?? null;
  })();
  if (claimedTask?.cancel_requested === 1) {
    markTaskCancelled(claimedTask.id);
    return null;
  }
  return claimedTask;
}

export function heartbeat(taskId: string): void {
  const db = getDb();
  db.transaction(() => {
    const timestamp = now();
    db.prepare("UPDATE tasks SET heartbeat_at = ? WHERE id = ? AND status = 'processing'")
      .run(timestamp, taskId);
    db.prepare("UPDATE worker_state SET heartbeat_at = ? WHERE id = 1").run(timestamp);
  })();
}

export function startWorkerInstance(instanceId: string): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare(`
      INSERT INTO worker_state(id, heartbeat_at, current_task_id, instance_id) VALUES (1, ?, '[]', ?)
      ON CONFLICT(id) DO UPDATE SET heartbeat_at = excluded.heartbeat_at,
        current_task_id = excluded.current_task_id, instance_id = excluded.instance_id
    `).run(now(), instanceId);
  })();
}

export function heartbeatWorker(instanceId = ""): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare(`
      INSERT INTO worker_state(id, heartbeat_at, current_task_id, instance_id) VALUES (1, ?, NULL, ?)
      ON CONFLICT(id) DO UPDATE SET heartbeat_at = excluded.heartbeat_at,
        instance_id = excluded.instance_id
    `).run(now(), instanceId);
  })();
}

export function updateTaskProgress(taskId: string, stage: string, progress: number): void {
  const db = getDb();
  db.transaction(() => {
    const timestamp = now();
    db.prepare(`
      UPDATE tasks SET stage = ?, progress = ?, heartbeat_at = ?, updated_at = ?
      WHERE id = ? AND status = 'processing'
    `).run(stage, Math.max(0, Math.min(100, Math.round(progress))), timestamp, timestamp, taskId);
  })();
}

export function isCancelRequested(taskId: string): boolean {
  return getTaskRow(taskId)?.cancel_requested === 1;
}

export function reclaimStale(instanceId = ""): void {
  const db = getDb();
  db.transaction(() => {
    const threshold = new Date(Date.now() - STALE_AFTER_MS).toISOString();
    const stale = db.prepare(`
      SELECT * FROM tasks WHERE status = 'processing'
        AND (heartbeat_at IS NULL OR heartbeat_at < ?)
        AND (? = '' OR worker_instance IS NULL OR worker_instance != ?)
    `).all(threshold, instanceId, instanceId) as TaskRow[];
    for (const task of stale) {
      const attempts = task.attempts + 1;
      const timestamp = now();
      if (task.cancel_requested === 1) {
        db.prepare(`
          UPDATE tasks SET status = 'cancelled', stage = '已取消', updated_at = ?, finished_at = ?
          WHERE id = ?
        `).run(timestamp, timestamp, task.id);
        insertTaskEvent(db, task.id, "cancelled", "心跳超时，保留取消意图并终止任务");
      } else if (attempts > 3) {
        db.prepare(`
          UPDATE tasks SET status = 'failed', stage = '超过回收重试上限', attempts = ?,
            error_code = 'STALE_RECLAIMED', error_message = '任务多次失去 worker 心跳',
            updated_at = ?, finished_at = ? WHERE id = ?
        `).run(attempts, timestamp, timestamp, task.id);
        insertTaskEvent(db, task.id, "failed", `STALE_RECLAIMED；attempts=${attempts}`);
      } else {
        db.prepare(`
          UPDATE tasks SET status = 'queued', stage = '心跳超时，等待重新领取', attempts = ?,
            heartbeat_at = NULL, started_at = NULL, updated_at = ? WHERE id = ?
        `).run(attempts, timestamp, task.id);
        insertTaskEvent(db, task.id, "queued", `STALE_RECLAIMED；attempts=${attempts}`);
      }
    }
    if (stale.length > 0) syncWorkerState(db, now());
  })();
}

export function completeTask(
  taskId: string,
  { source, payload, payloadExpiresAt }: {
    source: "bilibili_subtitle" | "whisper" | null;
    payload: unknown;
    payloadExpiresAt: string | null;
  },
): void {
  const db = getDb();
  db.transaction(() => {
    const timestamp = now();
    const completed = db.prepare(`
      UPDATE tasks SET status = 'done', stage = '已完成', progress = 100, source = ?,
        payload_json = ?, payload_expires_at = ?, error_code = NULL, error_message = NULL,
        updated_at = ?, finished_at = ?, heartbeat_at = ?
      WHERE id = ? AND status = 'processing' AND cancel_requested = 0
    `).run(source, JSON.stringify(payload), payloadExpiresAt, timestamp, timestamp, timestamp, taskId);
    if (completed.changes !== 1) {
      db.prepare(`
        UPDATE tasks SET status = 'cancelled', stage = '已取消', updated_at = ?, finished_at = ?
        WHERE id = ? AND cancel_requested = 1
      `).run(timestamp, timestamp, taskId);
      insertTaskEvent(db, taskId, "cancelled", "取消请求优先于后续完成结果");
    } else {
      insertTaskEvent(db, taskId, "done", "任务完成，结果已写入");
    }
    syncWorkerState(db, timestamp);
  })();
}

export function failTask(
  taskId: string,
  code: string,
  message: string,
  internalMessage?: string,
  allowQueued = false,
): void {
  const db = getDb();
  db.transaction(() => {
    const timestamp = now();
    const current = getTaskRow(taskId);
    if (current?.cancel_requested === 1) {
      const cancelled = db.prepare(`
        UPDATE tasks SET status = 'cancelled', stage = '已取消', updated_at = ?, finished_at = ?
        WHERE id = ? AND status = 'processing'
      `).run(timestamp, timestamp, taskId);
      if (cancelled.changes > 0) syncWorkerState(db, timestamp);
      insertTaskEvent(db, taskId, "cancelled", cancelled.changes > 0
        ? "取消请求优先于后续失败结果"
        : "任务已结束，忽略迟到的取消结果");
      return;
    }
    const failed = db.prepare(`
      UPDATE tasks SET status = 'failed', stage = '失败', error_code = ?, error_message = ?,
        updated_at = ?, finished_at = ? WHERE id = ? AND status IN ('processing', ?)
    `).run(code, message, timestamp, timestamp, taskId, allowQueued ? "queued" : "processing");
    if (failed.changes > 0) syncWorkerState(db, timestamp);
    insertTaskEvent(db, taskId, "failed", failed.changes > 0
      ? internalMessage ?? `${code}: ${message}`
      : `任务已结束，忽略迟到的失败结果：${internalMessage ?? `${code}: ${message}`}`);
  })();
}

export function markTaskCancelled(taskId: string): void {
  const db = getDb();
  db.transaction(() => {
    const timestamp = now();
    db.prepare(`
      UPDATE tasks SET status = 'cancelled', stage = '已取消', updated_at = ?, finished_at = ?
      WHERE id = ?
    `).run(timestamp, timestamp, taskId);
    syncWorkerState(db, timestamp);
    insertTaskEvent(db, taskId, "cancelled", "worker 已终止任务");
  })();
}

function ownedTask(taskId: string, clientId: string, legacyClientId = clientId): TaskRow {
  const task = getTaskRow(taskId);
  if (!task || (task.client_id !== clientId && task.client_id !== legacyClientId)) throw new ApiError("TASK_NOT_FOUND", 404);
  return task;
}

export function cancelTask(taskId: string, clientId: string): TaskDto {
  const db = getDb();
  return db.transaction(() => {
    const task = ownedTask(taskId, clientId);
    if (!["queued", "processing"].includes(task.status)) {
      throw new ApiError("TASK_NOT_CANCELLABLE", 409);
    }
    const timestamp = now();
    if (task.status === "queued") {
      db.prepare(`
        UPDATE tasks SET status = 'cancelled', cancel_requested = 1, stage = '已取消',
          updated_at = ?, finished_at = ? WHERE id = ?
      `).run(timestamp, timestamp, taskId);
      insertTaskEvent(db, taskId, "cancelled", "排队任务已取消");
    } else {
      db.prepare("UPDATE tasks SET status = 'cancelled', cancel_requested = 1, stage = '已取消', updated_at = ?, finished_at = ? WHERE id = ?")
        .run(timestamp, timestamp, taskId);
      insertTaskEvent(db, taskId, "cancelled", "运行中任务已取消，名额立即释放");
    }
    return toTaskDto(getTaskRow(taskId) as TaskRow, true);
  })();
}

export function discardTask(taskId: string): number {
  const db = getDb();
  return db.transaction(() => {
    const discarded = db.prepare("DELETE FROM tasks WHERE id = ? AND status = 'queued'").run(taskId).changes;
    if (discarded > 0) db.prepare("DELETE FROM task_events WHERE task_id = ?").run(taskId);
    return discarded;
  })();
}

export function deleteTask(taskId: string, clientId: string, courseId: string, skipTermCheck = false): number {
  const existing = getTaskRow(taskId);
  if (existing && existing.client_id !== clientId) {
    throw new ApiError("TASK_NOT_FOUND", 403, "任务不属于当前客户端");
  }
  if (existing && ["queued", "processing"].includes(existing.status)) {
    throw new ApiError("TASK_NOT_CANCELLABLE", 409, "请先取消活动任务，再删除任务记录");
  }
  const db = getDb();
  return db.transaction(() => {
    const termChecks = skipTermCheck ? [] : db.prepare(
      "SELECT id, status FROM term_check_requests WHERE note_id = ? AND client_id = ?",
    ).all(courseId, clientId) as Array<{ id: string; status: string }>;
    for (const check of termChecks) {
      if (["waiting_consent", "running"].includes(check.status)) {
        db.prepare("UPDATE term_check_requests SET status = 'canceled', updated_at = ? WHERE id = ?")
          .run(now(), check.id);
      }
      db.prepare("DELETE FROM term_check_requests WHERE id = ?").run(check.id);
    }
    if (!existing || existing.status !== "cancelled") return 0;
    const deleted = db.prepare("DELETE FROM tasks WHERE id = ? AND status = 'cancelled'").run(taskId).changes;
    if (deleted > 0) db.prepare("DELETE FROM task_events WHERE task_id = ?").run(taskId);
    return deleted;
  })();
}

export function clearTaskModelToken(taskId: string): void {
  const db = getDb();
  db.transaction(() => {
    const task = getTaskRow(taskId);
    if (!task?.payload_json) return;
    const input = readTaskInput<Record<string, unknown>>(task);
    if (!("modelToken" in input)) return;
    delete input.modelToken;
    db.prepare("UPDATE tasks SET payload_json = ? WHERE id = ?")
      .run(JSON.stringify(input), taskId);
  })();
}

export function findTasksWithModelToken(statuses: Array<TaskRow["status"]>): TaskRow[] {
  if (statuses.length === 0) return [];
  const placeholders = statuses.map(() => "?").join(",");
  return getDb().prepare(`
    SELECT * FROM tasks WHERE status IN (${placeholders}) AND payload_json LIKE '%"modelToken"%'
  `).all(...statuses) as TaskRow[];
}

export function retryTask(taskId: string, clientId: string, modelToken?: string): TaskDto {
  const db = getDb();
  return db.transaction(() => {
    const task = ownedTask(taskId, clientId);
    if (!["failed", "cancelled"].includes(task.status)) {
      throw new ApiError("TASK_NOT_RETRYABLE", 409);
    }
    if (task.kind === "notes" && !task.payload_json) {
      throw new ApiError("TASK_NOT_RETRYABLE", 409, "笔记任务的结果已过期，请回到笔记页重新生成");
    }
    if (modelToken && task.kind === "notes") {
      const input = readTaskInput<Record<string, unknown>>(task);
      db.prepare("UPDATE tasks SET payload_json = ? WHERE id = ?")
        .run(JSON.stringify({ ...input, modelToken }), taskId);
    } else if (task.kind === "notes") {
      clearTaskModelToken(taskId);
    }
    const timestamp = now();
    db.prepare(`
      UPDATE tasks SET status = 'queued', stage = '等待 worker', progress = 0,
        error_code = NULL, error_message = NULL, cancel_requested = 0,
        attempts = attempts + 1, created_at = ?, updated_at = ?, started_at = NULL,
        heartbeat_at = NULL, finished_at = NULL, payload_expires_at = NULL
      WHERE id = ?
    `).run(timestamp, timestamp, taskId);
    insertTaskEvent(db, taskId, "queued", "任务已重试");
    return toTaskDto(getTaskRow(taskId) as TaskRow, true);
  })();
}

export function getTaskPayload(taskId: string, clientId: string, legacyClientId = clientId): TaskPayload {
  const task = ownedTask(taskId, clientId, legacyClientId);
  if (task.status !== "done" || !task.payload_json) {
    if (task.payload_expires_at && new Date(task.payload_expires_at).getTime() <= Date.now()) {
      throw new ApiError("PAYLOAD_EXPIRED", 410);
    }
    throw new ApiError("PAYLOAD_NOT_READY", 409);
  }
  if (task.payload_expires_at && new Date(task.payload_expires_at).getTime() <= Date.now()) {
    throw new ApiError("PAYLOAD_EXPIRED", 410);
  }
  const payload = JSON.parse(task.payload_json) as TaskPayload & { modelToken?: string };
  if (payload.kind === "notes" || payload.kind === "mindmap") delete payload.modelToken;
  return payload;
}

export function readTaskInput<T = { ownerName?: string; transcript?: TranscriptInput }>(task: TaskRow): T {
  return task.payload_json ? JSON.parse(task.payload_json) as T : {} as T;
}

export function cleanup(): { expiredPayloads: number; temporaryFiles: number; events: number; terminalTasks: number } {
  const db = getDb();
  const result = db.transaction(() => {
    const timestamp = now();
    const expiredTasks = db.prepare(`
      SELECT id FROM tasks
      WHERE status = 'done' AND payload_expires_at IS NOT NULL AND payload_expires_at <= ?
    `).all(timestamp) as Array<{ id: string }>;
    for (const task of expiredTasks) {
      db.prepare(`
        UPDATE tasks SET status = 'failed', stage = '结果已过期', payload_json = NULL,
          error_code = 'PAYLOAD_EXPIRED', error_message = '任务结果已过期，请重新提交该课程',
          updated_at = ?, finished_at = ? WHERE id = ?
      `).run(timestamp, timestamp, task.id);
      insertTaskEvent(db, task.id, "failed", "PAYLOAD_EXPIRED: 任务结果已过期，请重新提交该课程");
    }
    const expired = expiredTasks.length;
    const eventThreshold = new Date(Date.now() - TERMINAL_TASK_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    let events = db.prepare("DELETE FROM task_events WHERE at < ?").run(eventThreshold).changes;
    const candidates = db.prepare(`
      SELECT id, updated_at,
        ROW_NUMBER() OVER (PARTITION BY client_id ORDER BY updated_at DESC, id DESC) AS retention_rank
      FROM tasks
      WHERE status IN ('done', 'failed', 'cancelled')
        AND (status != 'done' OR payload_expires_at IS NULL OR payload_expires_at <= ?)
    `).all(timestamp) as Array<{ id: string; updated_at: string; retention_rank: number }>;
    let terminalTasks = 0;
    for (const task of candidates) {
      if (task.retention_rank <= TERMINAL_TASKS_PER_CLIENT && task.updated_at > eventThreshold) continue;
      const deleted = db.prepare("DELETE FROM tasks WHERE id = ? AND status IN ('done', 'failed', 'cancelled')").run(task.id).changes;
      if (deleted === 1) {
        terminalTasks += 1;
        events += db.prepare("DELETE FROM task_events WHERE task_id = ?").run(task.id).changes;
      }
    }
    return { expiredPayloads: expired, events, terminalTasks };
  })();

  let temporaryFiles = 0;
  try {
    const threshold = Date.now() - 60 * 60 * 1000;
    for (const name of readdirSync(TMP_DIR)) {
      const file = path.join(TMP_DIR, name);
      const stat = statSync(file);
      if (stat.mtimeMs >= threshold) continue;
      if (stat.isDirectory()) {
        rmSync(file, { recursive: true, force: true });
        temporaryFiles += 1;
      } else if (stat.isFile()) {
        unlinkSync(file);
        temporaryFiles += 1;
      }
    }
  } catch {
  }
  return { ...result, temporaryFiles };
}

export function parseJsonBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError("INVALID_REQUEST", 400, "请求体不是有效 JSON");
  }
}


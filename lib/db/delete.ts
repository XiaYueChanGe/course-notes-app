import { ApiClientError, cancelTask, deleteTask, getTask } from "@/lib/api/client";
import { saveMindmapPayload, saveNotesPayload, saveTranscriptPayload, syncServerTasks } from "@/lib/api/sync";
import { discardTranscriptDraftAndCourse, importBackup, openShiyeDb, putRecord, saveNewCourse, saveNoteAndMindmap, saveTranscriptDraftAndCourse } from "@/lib/db/indexeddb";
import type { Course } from "@/lib/db/schema";

export const DELETE_STORES = [
  "courses",
  "transcripts",
  "notes",
  "mindmaps",
  "transcriptDrafts",
  "replacementAnnotations",
  "replacementEvents",
  "meta",
] as const;

export type DeleteStage = "cancel" | "indexeddb" | "sqlite";
export type DeleteSummary = {
  notes: number;
  mindmaps: number;
  transcripts: number;
  activeTasks: number;
};
export type DeleteResult = DeleteSummary & {
  deleted: 0 | 1;
  stage: "completed" | "not_found" | "cleanup_pending";
};

export class DeleteStageError extends Error {
  constructor(
    public readonly stage: DeleteStage,
    cause: unknown,
    public readonly unregisteredTaskIds: string[] = [],
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "DeleteStageError";
    this.cause = cause;
  }
}

let failureHook: ((store: string) => void) | undefined;

export function setDeleteFailureHookForTest(hook?: (store: string) => void): void {
  failureHook = hook;
}

function taskIds(course: Course): string[] {
  return [...new Set([course.taskId, course.notesTaskId, course.mindmapTaskId].filter((id): id is string => Boolean(id)))];
}

export async function getCourseDeleteSummary(course: Course, clientId: string): Promise<DeleteSummary> {
  const db = await openShiyeDb();
  const [notes, mindmaps, transcripts] = await Promise.all([
    db.get("notes", course.id),
    db.get("mindmaps", course.id),
    db.get("transcripts", course.id),
  ]);
  let activeTasks = 0;
  for (const id of taskIds(course)) {
    try {
      const task = await getTask(id, clientId);
      if (["queued", "processing"].includes(task.status)) activeTasks += 1;
    } catch (reason) {
      if (!(reason instanceof Error && "code" in reason && reason.code === "TASK_NOT_FOUND")) throw reason;
    }
  }
  return { notes: notes ? 1 : 0, mindmaps: mindmaps ? 1 : 0, transcripts: transcripts ? 1 : 0, activeTasks };
}

async function deleteLocal(courseId: string, mode: "course" | "note"): Promise<DeleteResult> {
  const db = await openShiyeDb();
  const tx = db.transaction([...DELETE_STORES], "readwrite");
  try {
    const courseStore = tx.objectStore("courses");
    const course = await courseStore.get(courseId);
    if (!course) {
      await tx.done;
      return { deleted: 0, stage: "not_found", notes: 0, mindmaps: 0, transcripts: 0, activeTasks: 0 };
    }
    const noteStore = tx.objectStore("notes");
    const note = await noteStore.get(courseId);
    if (mode === "note" && !note) {
      await tx.done;
      return { deleted: 0, stage: "not_found", notes: 0, mindmaps: 0, transcripts: 0, activeTasks: 0 };
    }
    const transcriptStore = tx.objectStore("transcripts");
    const mindmapStore = tx.objectStore("mindmaps");
    const [transcript, mindmap] = await Promise.all([
      transcriptStore.get(courseId),
      mindmapStore.get(courseId),
    ]);
    const annotationStore = tx.objectStore("replacementAnnotations");
    const eventStore = tx.objectStore("replacementEvents");
    const [annotations, events] = await Promise.all([
      annotationStore.index("by_noteId").getAll(courseId),
      eventStore.index("by_noteId").getAll(courseId),
    ]);
    if (mode === "course") {
      for (const store of ["transcriptDrafts", "notes", "mindmaps", "transcripts", "courses"] as const) {
        failureHook?.(store);
        await tx.objectStore(store).delete(courseId);
      }
    } else {
      failureHook?.("notes");
      await noteStore.delete(courseId);
      failureHook?.("mindmaps");
      await mindmapStore.delete(courseId);
      await courseStore.put({
        ...course,
        status: "transcript_confirmed",
        notesTaskId: undefined,
        mindmapTaskId: undefined,
        taskStage: "笔记已删除",
        updatedAt: new Date().toISOString(),
      });
    }
    for (const annotation of annotations) {
      failureHook?.("replacementAnnotations");
      await annotationStore.delete(annotation.id);
    }
    for (const event of events) {
      failureHook?.("replacementEvents");
      await eventStore.delete(event.id);
    }
    await tx.done;
    return {
      deleted: 1,
      stage: "completed",
      notes: note ? 1 : 0,
      mindmaps: mindmap ? 1 : 0,
      transcripts: transcript ? 1 : 0,
      activeTasks: 0,
    };
  } catch (reason) {
    tx.abort();
    void tx.done.catch(() => undefined);
    throw new DeleteStageError("indexeddb", reason);
  }
}

async function cancelOwnedTasks(course: Course, clientId: string, includeRoot: boolean): Promise<void> {
  const ids = taskIds(course).filter((id) => includeRoot || id !== course.taskId);
  for (const id of ids) {
    try {
      const task = await getTask(id, clientId);
      if (["queued", "processing"].includes(task.status)) await cancelTask(id, clientId);
    } catch (reason) {
      if (reason instanceof Error && "code" in reason && reason.code === "TASK_NOT_FOUND") continue;
      if (reason instanceof Error && "code" in reason && reason.code === "TASK_NOT_CANCELLABLE") continue;
      throw new DeleteStageError("cancel", reason);
    }
  }
}

async function cleanupSqlite(course: Course, clientId: string, mode: "course" | "note"): Promise<"completed" | "pending"> {
  try {
    for (const id of taskIds(course)) await deleteTask(id, clientId, course.id);
    return "completed";
  } catch (reason) {
    const pending = addPendingTaskCleanup(course, mode);
    console.warn(`[shiye] SQLite 清理待重试 courseId=${course.id}`, reason);
    if (pending.rejected.length > 0) {
      throw new DeleteStageError("sqlite", reason, pending.rejected);
    }
    if (reason instanceof Error && "code" in reason && reason.code === "TASK_NOT_CANCELLABLE") {
      return "pending";
    }
    throw new DeleteStageError("sqlite", reason);
  }
}

function removeCustomTerms(courseId: string): void {
  try {
    localStorage.removeItem(`shiye-custom-terms:${courseId}`);
  } catch (reason) {
    console.warn(`[shiye] 自定义术语清理失败 courseId=${courseId}`, reason);
  }
}

type PendingTaskCleanup = { taskId: string; courseId: string; mode: "course" | "note"; at: string; dead?: boolean };
const PENDING_TASK_CLEANUP_KEY = "shiye-pending-task-cleanup";
const PENDING_TASK_CLEANUP_LIMIT = 50;
const PENDING_TASK_CLEANUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function readPendingTaskCleanup(): PendingTaskCleanup[] {
  let value: unknown;
  try {
    value = JSON.parse(localStorage.getItem(PENDING_TASK_CLEANUP_KEY) ?? "[]") as unknown;
  } catch (reason) {
    console.warn("[shiye] 待清理清单 JSON 非法，已丢弃", reason);
    localStorage.setItem(PENDING_TASK_CLEANUP_KEY, "[]");
    return [];
  }
  if (!Array.isArray(value)) {
    console.warn("[shiye] 待清理清单不是数组，已丢弃");
    localStorage.setItem(PENDING_TASK_CLEANUP_KEY, "[]");
    return [];
  }
  const entries: PendingTaskCleanup[] = [];
  let changed = false;
  for (const item of value as unknown[]) {
    const candidate = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    const mode = candidate.mode ?? "course";
    const valid = typeof candidate.taskId === "string" && Boolean(candidate.taskId.trim())
      && typeof candidate.courseId === "string"
      && (mode === "course" || mode === "note")
      && typeof candidate.at === "string" && /^\d{4}-\d{2}-\d{2}T/.test(candidate.at) && Number.isFinite(Date.parse(candidate.at))
      && (candidate.dead === undefined || typeof candidate.dead === "boolean");
    if (!valid) {
      changed = true;
      console.warn("[shiye] 丢弃非法待清理条目", item);
      continue;
    }
    if (Date.parse(candidate.at as string) <= Date.now() - PENDING_TASK_CLEANUP_TTL_MS) {
      changed = true;
      console.warn(`[shiye] 待清理条目已超过 7 天，丢弃 taskId=${candidate.taskId}`);
      continue;
    }
    if (candidate.mode === undefined) {
      changed = true;
      console.warn(`[shiye] 待清理条目缺少 mode，按 course 兼容迁移 taskId=${candidate.taskId}`);
    }
    entries.push({
      taskId: candidate.taskId as string,
      courseId: candidate.courseId as string,
      mode,
      at: candidate.at as string,
      ...(candidate.dead === true ? { dead: true } : {}),
    });
  }
  if (changed || entries.length !== value.length) {
    localStorage.setItem(PENDING_TASK_CLEANUP_KEY, JSON.stringify(entries));
  }
  return entries;
}

function addPendingTaskCleanup(course: Course, mode: "course" | "note"): { registered: string[]; rejected: string[] } {
  const ids = taskIds(course).filter((id) => mode === "course" || id !== course.taskId);
  try {
    const existing = readPendingTaskCleanup();
    const now = new Date().toISOString();
    const rejected: string[] = [];
    for (const taskId of ids) {
      const index = existing.findIndex((item) => item.taskId === taskId && item.courseId === course.id);
      const activeCount = existing.filter((item) => !item.dead).length;
      if (index < 0 && activeCount >= PENDING_TASK_CLEANUP_LIMIT) {
        rejected.push(taskId);
        console.warn(`[shiye] 待清理清单已达 ${PENDING_TASK_CLEANUP_LIMIT} 条，拒绝新增 taskId=${taskId}`);
        continue;
      }
      if (index >= 0) existing.splice(index, 1);
      existing.push({ taskId, courseId: course.id, mode, at: now });
    }
    localStorage.setItem(PENDING_TASK_CLEANUP_KEY, JSON.stringify(existing));
    return { registered: ids.filter((id) => !rejected.includes(id)), rejected };
  } catch (reason) {
    console.warn(`[shiye] 待清理清单写入失败 courseId=${course.id}`, reason);
    return { registered: [], rejected: ids };
  }
}

export async function retryPendingTaskCleanup(clientId: string): Promise<{ attempted: number; resolved: number; deleted: number; pending: number }> {
  const entries = readPendingTaskCleanup();
  const remaining: PendingTaskCleanup[] = [];
  let attempted = 0;
  let resolved = 0;
  let deleted = 0;
  for (const entry of entries) {
    if (entry.dead) {
      remaining.push(entry);
      continue;
    }
    let courseExists = false;
    if (entry.courseId) {
      const db = await openShiyeDb();
      courseExists = Boolean(await db.get("courses", entry.courseId));
    }
    attempted += 1;
    try {
      if (!entry.courseId) console.warn("缺少 courseId，跳过术语清理");
      const skipTermCheck = entry.mode === "note" || !entry.courseId || courseExists;
      const result = await deleteTask(entry.taskId, clientId, entry.courseId, skipTermCheck);
      deleted += result.deleted;
      resolved += 1;
      console.info(`[shiye] 待清理任务完成 taskId=${entry.taskId} deleted=${result.deleted} mode=${entry.mode} courseExists=${courseExists} skipTermCheck=${skipTermCheck}`);
    } catch (reason) {
      const permanent = reason instanceof ApiClientError && (reason.code === "INVALID_RESPONSE"
        || (reason.status !== undefined && reason.status >= 400 && reason.status < 500));
      remaining.push(permanent ? { ...entry, dead: true } : entry);
      if (permanent) {
        console.warn(`[shiye] 待清理任务永久失败，停止重试 taskId=${entry.taskId}`, reason);
      } else {
        console.warn(`[shiye] 待清理任务保留 taskId=${entry.taskId}`, reason);
      }
    }
  }
  localStorage.setItem(PENDING_TASK_CLEANUP_KEY, JSON.stringify(remaining));
  return { attempted, resolved, deleted, pending: remaining.length };
}

export async function deleteCourseEverywhere(course: Course, clientId: string): Promise<DeleteResult> {
  await cancelOwnedTasks(course, clientId, true);
  const result = await deleteLocal(course.id, "course");
  if (!result.deleted) {
    return await cleanupSqlite(course, clientId, "course") === "pending" ? { ...result, stage: "cleanup_pending" } : result;
  }
  removeCustomTerms(course.id);
  return await cleanupSqlite(course, clientId, "course") === "pending" ? { ...result, stage: "cleanup_pending" } : result;
}

export async function deleteNoteEverywhere(course: Course, clientId: string): Promise<DeleteResult> {
  await cancelOwnedTasks(course, clientId, false);
  const result = await deleteLocal(course.id, "note");
  if (!result.deleted) {
    return await cleanupSqlite(course, clientId, "note") === "pending" ? { ...result, stage: "cleanup_pending" } : result;
  }
  removeCustomTerms(course.id);
  return await cleanupSqlite(course, clientId, "note") === "pending" ? { ...result, stage: "cleanup_pending" } : result;
}

export async function deleteCourseLocallyForTest(courseId: string): Promise<DeleteResult> {
  return deleteLocal(courseId, "course");
}

export async function deleteNoteLocallyForTest(courseId: string): Promise<DeleteResult> {
  return deleteLocal(courseId, "note");
}

type DeleteTestApi = {
  deleteCourseEverywhere: typeof deleteCourseEverywhere;
  deleteCourseLocallyForTest: typeof deleteCourseLocallyForTest;
  deleteNoteLocallyForTest: typeof deleteNoteLocallyForTest;
  setDeleteFailureHookForTest: typeof setDeleteFailureHookForTest;
  saveTranscriptPayload: typeof saveTranscriptPayload;
  saveNotesPayload: typeof saveNotesPayload;
  saveMindmapPayload: typeof saveMindmapPayload;
  saveNoteAndMindmap: typeof saveNoteAndMindmap;
  syncServerTasks: typeof syncServerTasks;
  retryPendingTaskCleanup: typeof retryPendingTaskCleanup;
  saveNewCourse: typeof saveNewCourse;
  importBackup: typeof importBackup;
  putRecord: typeof putRecord;
  saveTranscriptDraftAndCourse: typeof saveTranscriptDraftAndCourse;
  discardTranscriptDraftAndCourse: typeof discardTranscriptDraftAndCourse;
};

declare global {
  interface Window {
    __shiyeDeleteTest?: DeleteTestApi;
  }
}

if (typeof window !== "undefined" && process.env.NODE_ENV !== "production" && localStorage.getItem("shiye-delete-test") === "1") {
  console.info("[shiye] 删除测试钩子已启用（仅开发环境）");
  window.__shiyeDeleteTest = {
    deleteCourseEverywhere,
    deleteCourseLocallyForTest,
    deleteNoteLocallyForTest,
    setDeleteFailureHookForTest,
    saveTranscriptPayload,
    saveNotesPayload,
    saveMindmapPayload,
    saveNoteAndMindmap,
    syncServerTasks,
    retryPendingTaskCleanup,
    saveNewCourse,
    importBackup,
    putRecord,
    saveTranscriptDraftAndCourse,
    discardTranscriptDraftAndCourse,
  };
}

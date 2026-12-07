import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import { ERROR_MESSAGES } from "@/lib/errors";
import { pruneReplacementHistory } from "@/lib/notes/replace";
import type {
  Backup,
  Category,
  Course,
  DataSnapshot,
  MetaRecord,
  Mindmap,
  Note,
  ReplacementAnnotation,
  ReplacementEvent,
  StoreName,
  StoreRecord,
  Tag,
  Transcript,
  TranscriptDraft,
} from "@/lib/db/schema";

export const DB_NAME = "shiye-course-notes";
export const DB_VERSION = 4;
export const STORE_NAMES: StoreName[] = [
  "courses",
  "transcripts",
  "notes",
  "categories",
  "tags",
  "mindmaps",
  "meta",
  "replacementAnnotations",
  "transcriptDrafts",
  "replacementEvents",
];

interface ShiyeDB extends DBSchema {
  courses: {
    key: string;
    value: Course;
    indexes: { by_bvid: string; by_category: string; by_status: string };
  };
  transcripts: { key: string; value: Transcript };
  notes: { key: string; value: Note };
  categories: { key: string; value: Category };
  tags: { key: string; value: Tag };
  mindmaps: { key: string; value: Mindmap };
  meta: { key: string; value: MetaRecord };
  replacementAnnotations: {
    key: string;
    value: ReplacementAnnotation;
    indexes: {
      by_noteId: string;
      by_noteVersionId: number;
      by_contentHash: string;
      by_eventId: string;
      by_state: string;
    };
  };
  transcriptDrafts: {
    key: string;
    value: TranscriptDraft;
    indexes: { by_baseRevision: number; by_baseContentHash: string };
  };
  replacementEvents: {
    key: string;
    value: ReplacementEvent;
    indexes: {
      by_noteId: string;
      by_noteVersionId: number;
      by_contentHash: string;
      by_eventKey: string;
      by_state: string;
      by_createdAt: string;
    };
  };
}

let databasePromise: Promise<IDBPDatabase<ShiyeDB>> | undefined;

export function openShiyeDb(): Promise<IDBPDatabase<ShiyeDB>> {
  databasePromise ??= openDB<ShiyeDB>(DB_NAME, DB_VERSION, {
    upgrade(db, oldVersion) {
      if (oldVersion < 1) {
        const courses = db.createObjectStore("courses", { keyPath: "id" });
        courses.createIndex("by_bvid", "bvid", { unique: true });
        courses.createIndex("by_category", "categoryId");
        courses.createIndex("by_status", "status");
        db.createObjectStore("transcripts", { keyPath: "courseId" });
        db.createObjectStore("notes", { keyPath: "courseId" });
        db.createObjectStore("categories", { keyPath: "id" });
        db.createObjectStore("tags", { keyPath: "id" });
        db.createObjectStore("mindmaps", { keyPath: "courseId" });
        db.createObjectStore("meta", { keyPath: "key" });
      }
      if (oldVersion < 2) {
        const annotations = db.createObjectStore("replacementAnnotations", { keyPath: "id" });
        annotations.createIndex("by_noteId", "noteId");
        annotations.createIndex("by_noteVersionId", "noteVersionId");
        annotations.createIndex("by_contentHash", "contentHash");
        annotations.createIndex("by_eventId", "eventId");
        annotations.createIndex("by_state", "state");
      }
      if (oldVersion < 3) {
        const drafts = db.createObjectStore("transcriptDrafts", { keyPath: "courseId" });
        drafts.createIndex("by_baseRevision", "baseRevision");
        drafts.createIndex("by_baseContentHash", "baseContentHash");
      }
      if (oldVersion < 4) {
        const events = db.createObjectStore("replacementEvents", { keyPath: "id" });
        events.createIndex("by_noteId", "noteId");
        events.createIndex("by_noteVersionId", "noteVersionId");
        events.createIndex("by_contentHash", "contentHash");
        events.createIndex("by_eventKey", "eventKey");
        events.createIndex("by_state", "state");
        events.createIndex("by_createdAt", "createdAt");
      }
    },
  });
  databasePromise.then((db) => {
    db.onversionchange = () => db.close();
  }).catch(() => undefined);
  return databasePromise;
}

export async function closeShiyeDb(): Promise<void> {
  const pending = databasePromise;
  databasePromise = undefined;
  if (!pending) return;
  try {
    (await pending).close();
  } catch {
  }
}

export async function readSnapshot(): Promise<DataSnapshot> {
  const db = await openShiyeDb();
  const [courses, categories, tags, transcripts, notes, mindmaps, meta, replacementAnnotations, transcriptDrafts, replacementEvents] = await Promise.all([
    db.getAll("courses"),
    db.getAll("categories"),
    db.getAll("tags"),
    db.getAll("transcripts"),
    db.getAll("notes"),
    db.getAll("mindmaps"),
    db.getAll("meta"),
    db.getAll("replacementAnnotations"),
    db.getAll("transcriptDrafts"),
    db.getAll("replacementEvents"),
  ]);
  return { courses, categories, tags, transcripts, notes, mindmaps, meta, replacementAnnotations, transcriptDrafts, replacementEvents };
}

export async function getCourseByBvid(bvid: string): Promise<Course | undefined> {
  const db = await openShiyeDb();
  return db.getFromIndex("courses", "by_bvid", bvid);
}

export async function saveNewCourse(course: Omit<Course, "categoryId">): Promise<Course> {
  const db = await openShiyeDb();
  const tx = db.transaction(["courses", "categories"], "readwrite");
  const categories = await tx.objectStore("categories").getAll();
  let category = categories.find((item) => item.name === "未分类");
  if (!category) {
    category = { id: crypto.randomUUID(), name: "未分类" };
    await tx.objectStore("categories").put(category);
  }
  const saved = { ...course, categoryId: category.id };
  await tx.objectStore("courses").put(saved);
  await tx.done;
  return saved;
}

export class CourseDeletedError extends Error {
  constructor(public readonly courseId: string) {
    super(`课程不存在或已被删除：${courseId}`);
    this.name = "CourseDeletedError";
  }
}

type CourseReader =
  | { get(name: "courses", key: string): Promise<Course | undefined> }
  | { objectStore(name: "courses"): { get(key: string): Promise<Course | undefined> } };

export async function assertCourseExists(
  db: CourseReader,
  courseId: string,
): Promise<void> {
  const course = "get" in db
    ? await db.get("courses", courseId)
    : await db.objectStore("courses").get(courseId);
  if (!course) throw new CourseDeletedError(courseId);
}

export async function putRecord(store: StoreName, value: StoreRecord): Promise<void> {
  const db = await openShiyeDb();
  if (store === "courses" || store === "notes" || store === "mindmaps") {
    const stores = store === "courses" ? ["courses"] as const : ["courses", store] as const;
    const tx = db.transaction(stores, "readwrite");
    await assertCourseExists(tx, store === "courses" ? (value as Course).id : (value as Note | Mindmap).courseId);
    await tx.objectStore(store).put(value as never);
    await tx.done;
    return;
  }
  await db.put(store, value as never);
}

export async function deleteRecord(store: StoreName, key: string): Promise<void> {
  const db = await openShiyeDb();
  await db.delete(store, key);
}

export async function saveTranscriptAndCourse(
  transcript: Transcript,
  course: Course,
): Promise<void> {
  const db = await openShiyeDb();
  const tx = db.transaction(["transcripts", "courses"], "readwrite");
  const current = await tx.objectStore("courses").get(course.id);
  if (!current) {
    console.warn(`[shiye] 丢弃迟到转写结果，课程已删除 courseId=${course.id}`);
    return;
  }
  await tx.objectStore("transcripts").put(transcript);
  await tx.objectStore("courses").put(course);
  await tx.done;
}

export async function saveTranscriptDraftAndCourse(
  draft: TranscriptDraft,
  course: Course,
): Promise<void> {
  const db = await openShiyeDb();
  const tx = db.transaction(["transcriptDrafts", "transcripts", "courses"], "readwrite");
  await assertCourseExists(tx, draft.courseId);
  const confirmed = await tx.objectStore("transcripts").get(draft.courseId);
  if (!confirmed) throw new Error("找不到已确认转写稿");
  await tx.objectStore("transcripts").put({ ...confirmed, status: "editing" });
  await tx.objectStore("transcriptDrafts").put(draft);
  await tx.objectStore("courses").put(course);
  await tx.done;
}

export async function discardTranscriptDraftAndCourse(
  courseId: string,
  course: Course,
): Promise<void> {
  const db = await openShiyeDb();
  const tx = db.transaction(["transcriptDrafts", "transcripts", "courses"], "readwrite");
  await assertCourseExists(tx, courseId);
  const confirmed = await tx.objectStore("transcripts").get(courseId);
  if (!confirmed) throw new Error("找不到已确认转写稿");
  await tx.objectStore("transcripts").put({ ...confirmed, status: "confirmed" });
  await tx.objectStore("transcriptDrafts").delete(courseId);
  await tx.objectStore("courses").put(course);
  await tx.done;
}

export class NoteConflictError extends Error {
  constructor() {
    super("笔记版本或确认状态已变化");
    this.name = "NOTE_CONFLICT";
  }
}

export class MindmapConflictError extends Error {
  constructor() {
    super("导图已在别处更新，请刷新后重试");
    this.name = "MINDMAP_CONFLICT";
  }
}

export type MindmapReadOnlyReason = "stale" | "hash-mismatch" | "missing-note";

export class MindmapReadOnlyError extends Error {
  constructor(public readonly reason: MindmapReadOnlyReason) {
    super("笔记已过期，导图不可编辑");
    this.name = "MINDMAP_READONLY";
  }
}

export async function saveManualMindmap(courseId: string, tree: Mindmap["tree"], baseMapRevision: number): Promise<Mindmap> {
  const db = await openShiyeDb();
  const tx = db.transaction(["courses", "mindmaps", "notes"], "readwrite");
  await assertCourseExists(tx, courseId);
  const current = await tx.objectStore("mindmaps").get(courseId);
  if (!current) throw new Error("当前没有导图");
  if ((current.mapRevision ?? 0) !== baseMapRevision) {
    tx.abort();
    void tx.done.catch(() => undefined);
    throw new MindmapConflictError();
  }
  const note = await tx.objectStore("notes").get(courseId);
  if (!note || note.status === "stale") {
    tx.abort();
    void tx.done.catch(() => undefined);
    throw new MindmapReadOnlyError(note ? "stale" : "missing-note");
  }
  if (current.source !== "manual" && current.contentHash !== note.contentHash) {
    tx.abort();
    void tx.done.catch(() => undefined);
    throw new MindmapReadOnlyError("hash-mismatch");
  }
  const next: Mindmap = {
    ...current,
    tree,
    status: current.status === "none" ? "base" : current.status,
    source: "manual",
    mapRevision: baseMapRevision + 1,
    syncedAt: current.syncedAt,
  };
  await tx.objectStore("mindmaps").put(next);
  await tx.done;
  return next;
}

export async function saveNoteAndMindmap(
  note: Note,
  mindmap: Mindmap | null,
  course: Course,
  expect?: { expectedVersion?: number; expectedConfirmedAt?: string | null },
  options?: { invalidatePendingReplacements?: boolean },
): Promise<void> {
  const db = await openShiyeDb();
  const tx = db.transaction(["notes", "mindmaps", "courses", "replacementEvents", "replacementAnnotations"], "readwrite");
  await assertCourseExists(tx, note.courseId);
  const previous = await tx.objectStore("notes").get(note.courseId);
  const versionConflict = expect?.expectedVersion !== undefined
    && (previous?.version ?? 0) !== expect.expectedVersion;
  const confirmationConflict = expect?.expectedConfirmedAt !== undefined
    && (previous?.confirmedAt ?? null) !== expect.expectedConfirmedAt;
  if (versionConflict || confirmationConflict) {
    tx.abort();
    void tx.done.catch(() => undefined);
    throw new NoteConflictError();
  }
  await tx.objectStore("notes").put(note);
  if (options?.invalidatePendingReplacements) {
    const events = await tx.objectStore("replacementEvents").getAll();
    for (const event of events) {
      if (event.noteId === note.courseId && event.state === "pending") {
        await tx.objectStore("replacementEvents").put({ ...event, state: "invalidated" });
      }
    }
    const annotations = await tx.objectStore("replacementAnnotations").getAll();
    for (const annotation of annotations) {
      if (annotation.noteId === note.courseId && annotation.state === "pending") {
        await tx.objectStore("replacementAnnotations").put({ ...annotation, state: "invalidated" });
      }
    }
  }
  if (note.status === "confirmed") {
    const events = await tx.objectStore("replacementEvents").getAll();
    for (const event of events) {
      if (event.noteId === note.courseId && event.state === "pending") {
        await tx.objectStore("replacementEvents").put({ ...event, state: "cleared" });
      }
    }
    const annotations = await tx.objectStore("replacementAnnotations").getAll();
    for (const annotation of annotations) {
      if (annotation.noteId === note.courseId && annotation.state === "pending") {
        await tx.objectStore("replacementAnnotations").put({ ...annotation, state: "cleared" });
      }
    }
    const retention = pruneReplacementHistory(
      events.filter((event) => event.noteId === note.courseId),
      annotations.filter((annotation) => annotation.noteId === note.courseId),
      new Date(),
    );
    for (const eventId of retention.deletedEventIds) {
      await tx.objectStore("replacementEvents").delete(eventId);
    }
    const deletedEventIds = new Set(retention.deletedEventIds);
    for (const annotation of annotations) {
      if (deletedEventIds.has(annotation.eventId)) {
        await tx.objectStore("replacementAnnotations").delete(annotation.id);
      }
    }
  }
  if (mindmap) await tx.objectStore("mindmaps").put(mindmap);
  await tx.objectStore("courses").put(course);
  await tx.done;
}

export async function mergeCategories(sourceId: string, targetId: string): Promise<number> {
  const db = await openShiyeDb();
  const tx = db.transaction(["courses", "categories"], "readwrite");
  const sourceCourses = await tx.objectStore("courses").index("by_category").getAll(sourceId);
  for (const course of sourceCourses) {
    await tx.objectStore("courses").put({
      ...course,
      categoryId: targetId,
      updatedAt: new Date().toISOString(),
    });
  }
  await tx.objectStore("categories").delete(sourceId);
  await tx.done;
  return sourceCourses.length;
}

export async function deleteCategory(id: string): Promise<void> {
  const db = await openShiyeDb();
  const tx = db.transaction(["courses", "categories"], "readwrite");
  const count = await tx.objectStore("courses").index("by_category").count(id);
  if (count > 0) {
    tx.abort();
    void tx.done.catch(() => undefined);
    throw new Error(ERROR_MESSAGES.CATEGORY_NOT_EMPTY);
  }
  await tx.objectStore("categories").delete(id);
  await tx.done;
}

export async function deleteTagAndDetach(id: string): Promise<void> {
  const db = await openShiyeDb();
  const tx = db.transaction(["courses", "tags"], "readwrite");
  const courses = await tx.objectStore("courses").getAll();
  const now = new Date().toISOString();
  for (const course of courses) {
    if (!course.tagIds.includes(id)) continue;
    await tx.objectStore("courses").put({
      ...course,
      tagIds: course.tagIds.filter((tagId) => tagId !== id),
      updatedAt: now,
    });
  }
  await tx.objectStore("tags").delete(id);
  await tx.done;
}

function recordKey(store: StoreName, record: StoreRecord): string {
  if (store === "courses" || store === "categories" || store === "tags") {
    return (record as Course | Category | Tag).id;
  }
  if (store === "meta") return (record as MetaRecord).key;
  if (store === "replacementAnnotations" || store === "replacementEvents") return (record as ReplacementAnnotation | ReplacementEvent).id;
  return (record as Transcript | Note | Mindmap).courseId;
}

function recordTimestamp(record: StoreRecord): string {
  if ("updatedAt" in record && record.updatedAt) return record.updatedAt;
  if ("editedAt" in record && record.editedAt) return record.editedAt;
  if ("confirmedAt" in record && record.confirmedAt) return record.confirmedAt;
  if ("syncedAt" in record && record.syncedAt) return record.syncedAt;
  if ("createdAt" in record && record.createdAt) return record.createdAt;
  return "";
}

export async function importBackup(
  backup: Backup,
  mode: "merge" | "overwrite",
): Promise<number> {
  const db = await openShiyeDb();
  const tx = db.transaction(STORE_NAMES, "readwrite");
  let written = 0;

  if (mode === "overwrite") {
    const localClientId = await tx.objectStore("meta").get("clientId") ?? {
      key: "clientId",
      value: crypto.randomUUID(),
    };
    for (const store of STORE_NAMES) await tx.objectStore(store).clear();
    await tx.objectStore("meta").put(localClientId);
  }

  for (const store of STORE_NAMES) {
    const existing = mode === "merge" ? await tx.objectStore(store).getAll() : [];
    const existingByKey = new Map(
      existing.map((record) => [recordKey(store, record as StoreRecord), record as StoreRecord]),
    );
    for (const record of backup.stores[store] as StoreRecord[]) {
      const key = recordKey(store, record);
      if (store === "meta" && key === "clientId") continue;
      const previous = existingByKey.get(key);
      // notes 平局保留本地：词库编辑不改 updatedAt，同时间戳时导入值不得覆盖本地词条。
      const shouldWrite = store === "notes"
        ? !previous || recordTimestamp(record) > recordTimestamp(previous)
        : !previous || recordTimestamp(record) >= recordTimestamp(previous);
      if (shouldWrite) {
        await tx.objectStore(store).put(record as never);
        written += 1;
      }
    }
  }

  await tx.done;
  return written;
}

export async function markLastExportAt(): Promise<string> {
  const db = await openShiyeDb();
  const exportedAt = new Date().toISOString();
  await db.put("meta", { key: "lastExportAt", value: exportedAt, updatedAt: exportedAt });
  return exportedAt;
}

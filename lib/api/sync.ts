import type { TaskDto, TaskPayload } from "@/lib/api/contracts";
import { assertCourseExists, NoteConflictError, openShiyeDb, putRecord, readSnapshot, saveTranscriptAndCourse } from "@/lib/db/indexeddb";
import type { Course, Note, Transcript } from "@/lib/db/schema";
import { noteContentHash } from "@/lib/db/content-hash.mjs";
import { transcriptContentHash } from "@/lib/db/state-base";
import { planStalePropagation, revisionAfterConfirmation } from "@/lib/transcript-revision";
import { mergeTranscriptSegments } from "@/lib/transcript";

export function applyTaskToCourse(course: Course, task: TaskDto): Course {
  const next: Course = {
    ...course,
    title: task.kind === "transcribe" ? task.title ?? course.title : course.title,
    bvid: task.kind === "transcribe" ? task.bvid ?? course.bvid : course.bvid,
    taskStage: task.stage ?? undefined,
    taskProgress: task.progress,
    taskErrorCode: task.errorCode ?? undefined,
    taskErrorMessage: task.errorMessage ?? undefined,
    updatedAt: new Date().toISOString(),
  };
  if (task.kind === "transcribe") {
    next.source = task.source ?? course.source;
    if (task.status === "queued") next.status = "queued";
    if (task.status === "processing") next.status = "processing";
    if (task.status === "failed") next.status = "failed";
    if (task.status === "cancelled") next.status = "cancelled";
    if (task.status === "done" && ["queued", "processing", "failed", "cancelled"].includes(course.status)) {
      next.status = "transcript_ready";
    }
  } else if (task.operation === "mindmap") {
    next.mindmapTaskId = task.id;
    next.mindmapTaskStage = task.stage ?? undefined;
  } else {
    if (course.notesTaskId !== task.id) return course;
    next.notesTaskId = task.id;
    if (task.status === "queued" || task.status === "processing") {
      next.status = "notes_generating";
    } else if (task.status !== "done" && course.status === "notes_generating") {
      next.status = "transcript_confirmed";
    }
  }
  return next;
}

export async function getCourseRecord(id: string): Promise<Course | undefined> {
  const db = await openShiyeDb();
  return db.get("courses", id);
}

export async function syncServerTasks(tasks: TaskDto[]): Promise<boolean> {
  const { courses } = await readSnapshot();
  const db = await openShiyeDb();
  let changed = false;
  for (const course of courses) {
    const taskIds = [course.taskId, course.notesTaskId, course.mindmapTaskId].filter(Boolean);
    if (taskIds.length === 0) continue;
    let next = course;
    for (const task of tasks) {
      if (task.id === course.taskId || task.id === course.notesTaskId) next = applyTaskToCourse(next, task);
      if (task.id === course.mindmapTaskId) next = { ...next, mindmapTaskStage: task.stage ?? undefined };
    }
    const comparable = (value: Course) => JSON.stringify({ ...value, updatedAt: undefined });
    if (comparable(next) !== comparable(course)) {
      try {
        await assertCourseExists(db, next.id);
      } catch {
        console.warn("丢弃已删除课程的任务同步");
        continue;
      }
      await putRecord("courses", next);
      changed = true;
    }
  }
  return changed;
}

export async function saveNotesPayload(
  course: Course,
  payload: Extract<TaskPayload, { kind: "notes" }>,
): Promise<{ overwrittenConfirmedVersion: number | null }> {
  const db = await openShiyeDb();
  const tx = db.transaction(["notes", "courses", "transcripts", "replacementEvents", "replacementAnnotations"], "readwrite");
  const current = await tx.objectStore("courses").get(course.id);
  if (!current) {
    console.warn(`[shiye] 丢弃迟到笔记结果，课程已删除 courseId=${course.id}`);
    return { overwrittenConfirmedVersion: null };
  }
  if (current.notesTaskId !== course.notesTaskId) {
    tx.abort();
    void tx.done.catch(() => undefined);
    throw new NoteConflictError();
  }
  const previous = await tx.objectStore("notes").get(course.id);
  const transcript = await tx.objectStore("transcripts").get(course.id);
  if (!transcript) throw new Error("缺少来源转写稿");
  const now = new Date().toISOString();
  const note: Note = {
    courseId: current.id,
    summary: payload.notes.summary,
    sections: payload.notes.sections.map((section) => ({
      ...section,
      id: crypto.randomUUID(),
    })),
    terms: payload.notes.terms,
    version: (previous?.version ?? 0) + 1,
    status: "draft",
    contentHash: await noteContentHash({
      courseId: current.id,
      summary: payload.notes.summary,
      sections: payload.notes.sections.map((section) => ({
        ...section,
        id: crypto.randomUUID(),
      })),
      terms: payload.notes.terms,
      version: (previous?.version ?? 0) + 1,
      updatedAt: now,
    }),
    noteVersionId: previous?.noteVersionId ?? previous?.version,
    sourceTranscriptRevision: transcript.revision ?? 1,
    updatedAt: now,
  };
  await tx.objectStore("notes").put(note);
  const pendingEvents = await tx.objectStore("replacementEvents").getAll();
  for (const event of pendingEvents) {
    if (event.noteId === current.id && event.state === "pending") {
      await tx.objectStore("replacementEvents").put({ ...event, state: "invalidated" });
    }
  }
  const pendingAnnotations = await tx.objectStore("replacementAnnotations").getAll();
  for (const annotation of pendingAnnotations) {
    if (annotation.noteId === current.id && annotation.state === "pending") {
      await tx.objectStore("replacementAnnotations").put({ ...annotation, state: "invalidated" });
    }
  }
  await tx.objectStore("courses").put({
    ...current,
    status: "notes_draft",
    notesTaskId: undefined,
    taskStage: "笔记已保存到本地",
    taskProgress: 100,
    taskErrorCode: undefined,
    taskErrorMessage: undefined,
    updatedAt: now,
  });
  await tx.done;
  return { overwrittenConfirmedVersion: previous?.confirmedAt ? previous.version : null };
}

export async function saveMindmapPayload(
  course: Course,
  payload: Extract<TaskPayload, { kind: "mindmap" }>,
): Promise<{ noteContentHash: string }> {
  const db = await openShiyeDb();
  const tx = db.transaction(["notes", "mindmaps", "courses"], "readwrite");
  const current = await tx.objectStore("courses").get(course.id);
  if (!current) {
    console.warn(`[shiye] 丢弃迟到导图结果，课程已删除 courseId=${course.id}`);
    return { noteContentHash: payload.noteContentHash };
  }
  if (current.mindmapTaskId !== course.mindmapTaskId) {
    tx.abort();
    void tx.done.catch(() => undefined);
    throw new NoteConflictError();
  }
  const note = await tx.objectStore("notes").get(course.id);
  if (!note || note.status === "stale" || note.contentHash !== payload.noteContentHash) {
    tx.abort();
    void tx.done.catch(() => undefined);
    throw new NoteConflictError();
  }
  const now = new Date().toISOString();
  const previousMindmap = await tx.objectStore("mindmaps").get(course.id);
  await tx.objectStore("mindmaps").put({
    courseId: current.id,
    tree: payload.mindmap,
    mapRevision: (previousMindmap?.mapRevision ?? 0) + 1,
    builtFromNoteVersion: note.version,
    syncedAt: null,
    status: "ai",
    source: "ai",
    contentHash: note.contentHash,
  });
  await tx.objectStore("courses").put({
    ...current,
    mindmapTaskId: undefined,
    mindmapTaskStage: "AI 导图已保存，笔记未修改",
    updatedAt: now,
  });
  await tx.done;
  return { noteContentHash: note.contentHash };
}

export async function saveTranscriptPayload(
  course: Course,
  payload: Extract<TaskPayload, { kind: "transcribe" }>,
): Promise<void> {
  const now = new Date().toISOString();
  const segments = mergeTranscriptSegments(payload.segments, 5);
  const lowConfidenceCount = segments.filter((segment) => segment.lowConfidence).length;
  const transcript = {
    courseId: course.id,
    source: payload.source,
    segments,
    granularitySec: 5 as const,
    progress: {
      done: payload.source === "bilibili_subtitle"
        ? segments.length
        : segments.length - lowConfidenceCount,
      total: segments.length,
    },
  };
  await saveTranscriptAndCourse({
    ...transcript,
    status: "draft",
    revision: 1,
    contentHash: await transcriptContentHash(transcript),
  }, {
    ...course,
    bvid: payload.bvid,
    title: payload.title,
    ownerName: payload.ownerName,
    durationSec: payload.durationSec,
    source: payload.source,
    status: "transcript_ready",
    taskStage: "转写稿已保存到本地",
    taskProgress: 100,
    taskErrorCode: undefined,
    taskErrorMessage: undefined,
    updatedAt: now,
  });
}

export async function reconfirmTranscriptAndDerivatives(
  course: Course,
  transcript: Transcript,
): Promise<{ revision: number; hashChanged: boolean; noteCount: number; mindmapCount: number }> {
  const segments = transcript.segments.map((segment) => ({ ...segment, lowConfidence: false }));
  const nextHash = await transcriptContentHash({ ...transcript, segments });
  const now = new Date().toISOString();
  const db = await openShiyeDb();
  const tx = db.transaction(["transcripts", "transcriptDrafts", "notes", "mindmaps", "courses"], "readwrite");
  await assertCourseExists(tx, transcript.courseId);
  const previous = await tx.objectStore("transcripts").get(transcript.courseId);
  if (!previous) throw new Error("找不到上次确认的转写稿");
  const draft = await tx.objectStore("transcriptDrafts").get(transcript.courseId);
  if (!draft || draft.baseContentHash !== previous.contentHash) {
    throw new Error("修订草稿与已确认基线不一致，请放弃后重新编辑");
  }
  const transition = revisionAfterConfirmation(
    previous.revision ?? 1,
    previous.contentHash ?? nextHash,
    nextHash,
  );
  const confirmedSegments = transition.hashChanged ? draft.segments : previous.segments;
  await tx.objectStore("transcripts").put({
    ...previous,
    segments: confirmedSegments,
    progress: { done: confirmedSegments.length, total: confirmedSegments.length },
    confirmedAt: now,
    status: "confirmed",
    revision: transition.revision,
    contentHash: nextHash,
  });
  let noteCount = 0;
  let mindmapCount = 0;
  if (transition.hashChanged) {
    const propagation = planStalePropagation({
      courseId: course.id,
      nextRevision: transition.revision,
      notes: await tx.objectStore("notes").getAll(),
      mindmaps: await tx.objectStore("mindmaps").getAll(),
    });
    noteCount = propagation.notes.length;
    mindmapCount = propagation.mindmaps.length;
    for (const note of propagation.notes) await tx.objectStore("notes").put(note);
    for (const mindmap of propagation.mindmaps) await tx.objectStore("mindmaps").put(mindmap);
  }
  await tx.objectStore("transcriptDrafts").delete(course.id);
  await tx.objectStore("courses").put({ ...course, updatedAt: now });
  await tx.done;
  return { revision: transition.revision, hashChanged: transition.hashChanged, noteCount, mindmapCount };
}

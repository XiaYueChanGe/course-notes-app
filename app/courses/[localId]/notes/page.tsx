"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAppData } from "@/components/AppDataProvider";
import ConfirmDialog from "@/components/ConfirmDialog";
import CourseTermLibrary from "@/components/CourseTermLibrary";
import InlineMessage from "@/components/InlineMessage";
import PageLoading from "@/components/PageLoading";
import ReplacementText from "@/components/ReplacementText";
import TermReplacement from "@/components/TermReplacement";
import { ApiClientError, createTask, getTask, getTaskPayload } from "@/lib/api/client";
import { getCourseRecord, saveNotesPayload, syncServerTasks } from "@/lib/api/sync";
import { ensureClientId } from "@/lib/client-id";
import { deleteNoteEverywhere, DeleteStageError } from "@/lib/db/delete";
import { CourseDeletedError, NoteConflictError, putRecord, saveNoteAndMindmap } from "@/lib/db/indexeddb";
import type { Note } from "@/lib/db/schema";
import { noteContentHash } from "@/lib/db/content-hash.mjs";
import { ERROR_MESSAGES } from "@/lib/errors";
import { exportNoteDocx } from "@/lib/export/docx";
import { getExportEligibility, type ExportEligibility } from "@/lib/export/eligibility";
import { formatDuration, SOURCE_LABELS } from "@/lib/format";
import { mergePolishedTerms, organizeNotesLocally } from "@/lib/notes/local-organizer";
import { chunkProgressFromStage, isMergeStage } from "@/lib/progress";

type Notice = { tone: "success" | "error" | "info"; text: string } | null;
const LOCAL_MODEL_NOT_RUNNING_MESSAGE = "本机模型服务未启动。请双击 scripts\\启动本机模型.bat，或重启应用（启动器会自动拉起）";
type LocalModelPolishResult = {
  sections: Array<{ heading: string; body: string }>;
  terms?: Array<{ en: string; zh: string }>;
  degraded: boolean;
  truncated: boolean;
  rejectedSections: number[];
  lastError: string | null;
};

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

export default function CourseNotesPage() {
  const params = useParams<{ localId: string }>();
  const router = useRouter();
  const localId = params.localId;
  const {
    loading,
    error,
    courses,
    categories,
    tags,
    transcripts,
    notes,
    replacementEvents,
    replacementAnnotations,
    refresh,
    setNoteDirty,
    clearNoteDirty,
  } = useAppData();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Note | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const [polishing, setPolishing] = useState(false);
  const [localBusy, setLocalBusy] = useState(false);
  const [includeTranscript, setIncludeTranscript] = useState(false);
  const [payloadExpired, setPayloadExpired] = useState(false);
  const [overwriteAction, setOverwriteAction] = useState<"ai" | "local" | null>(null);
  const [exportReason, setExportReason] = useState<ExportEligibility["reason"] | null>(null);
  const [exportWarningAction, setExportWarningAction] = useState<"docx" | "pdf" | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const polishAbortRef = useRef<AbortController | null>(null);
  const polling = useRef(false);
  const course = courses.find((item) => item.id === localId);
  const transcript = transcripts.find((item) => item.courseId === localId);
  const note = notes.find((item) => item.courseId === localId);
  const courseId = course?.id;
  const notesTaskId = course?.notesTaskId;
  const courseStatus = course?.status;
  const generating = courseStatus === "notes_generating";
  const chunkProgress = chunkProgressFromStage(course?.taskStage);
  const generatingLabel = chunkProgress
    ? `生成中 ${chunkProgress.percent}%（${chunkProgress.done}/${chunkProgress.total} 块）`
    : isMergeStage(course?.taskStage)
      ? "汇总中…"
      : "生成中…";
  const handleCourseDeleted = useCallback(async (reason: unknown): Promise<boolean> => {
    if (!(reason instanceof CourseDeletedError)) return false;
    console.warn(reason.message);
    await refresh();
    return true;
  }, [refresh]);

  useEffect(() => {
    if (loading || !courseId || !notesTaskId || courseStatus !== "notes_generating" || payloadExpired) return;
    let active = true;
    async function markPayloadExpired() {
      const current = await getCourseRecord(courseId as string);
      if (!current) return;
      try {
        await putRecord("courses", {
          ...current,
          status: "transcript_confirmed",
          notesTaskId: undefined,
          taskStage: "结果已过期",
          taskErrorCode: "PAYLOAD_EXPIRED",
          taskErrorMessage: "任务结果已过期，请重新提交该课程",
          updatedAt: new Date().toISOString(),
        });
      } catch (reason) {
        if (await handleCourseDeleted(reason)) return;
        throw reason;
      }
      setPayloadExpired(true);
      await refresh();
      if (active) setNotice({ tone: "error", text: "任务结果已过期，请回到课程库重新提交" });
    }
    async function poll() {
      if (polling.current) return;
      polling.current = true;
      try {
        const current = await getCourseRecord(courseId as string);
        if (!current) return;
        const clientId = await ensureClientId();
        const task = await getTask(notesTaskId as string, clientId);
        if (task.kind !== "notes") return;
        if (task.status === "done") {
          const latest = await getCourseRecord(courseId as string);
          if (latest?.status !== "notes_generating" || latest.notesTaskId !== task.id) return;
          const payload = await getTaskPayload(task.id, clientId);
          if (payload.kind !== "notes") throw new Error("任务结果类型与笔记不匹配");
          const result = await saveNotesPayload(latest, payload);
          await refresh();
          if (active) {
            setNotice({
              tone: "success",
              text: result.overwrittenConfirmedVersion === null
                ? "DeepSeek 返回的结构化笔记已保存为草稿"
                : `已覆盖已确认笔记（原版本 ${result.overwrittenConfirmedVersion}）`,
            });
          }
        } else if (task.status === "failed" && task.errorCode === "PAYLOAD_EXPIRED") {
          await markPayloadExpired();
        } else {
          const latest = await getCourseRecord(courseId as string);
          if (!latest || latest.notesTaskId !== task.id || latest.status !== "notes_generating") return;
          const changed = await syncServerTasks([task]);
          if (changed) await refresh();
          if (active && task.status === "failed") {
            setNotice({ tone: "error", text: `${task.errorCode ?? "WORKER_FAILED"}：${task.errorMessage ?? "笔记生成失败"}` });
          }
        }
      } catch (reason) {
        if (await handleCourseDeleted(reason)) return;
        if (reason instanceof ApiClientError && reason.code === "PAYLOAD_EXPIRED") {
          await markPayloadExpired();
        } else if (reason instanceof NoteConflictError) {
          await refresh();
          if (active) setNotice({ tone: "error", text: "笔记已在其他标签页或其它操作中变更，已刷新，请重试" });
        } else if (active) {
          setNotice({ tone: "error", text: reason instanceof Error ? reason.message : "笔记任务同步失败" });
        }
      } finally {
        polling.current = false;
      }
    }
    void poll();
    const timer = setInterval(() => void poll(), 2000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [loading, courseId, notesTaskId, courseStatus, payloadExpired, refresh, handleCourseDeleted]);

  useEffect(() => {
    return () => {
      if (courseId) clearNoteDirty(courseId);
    };
  }, [courseId, clearNoteDirty]);

  useEffect(() => {
    if (!editing) return;
    function warnBeforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", warnBeforeUnload);
    return () => window.removeEventListener("beforeunload", warnBeforeUnload);
  }, [editing]);

  if (loading) {
    return (
      <>
        <PageLoading label="正在读取本地笔记…" />
      </>
    );
  }

  if (!course) {
    return (
      <section className="card empty">
        <p className="empty-title">{ERROR_MESSAGES.COURSE_NOT_FOUND}</p>
        <Link className="btn btn-primary" href="/">返回课程库</Link>
      </section>
    );
  }

  const transcriptConfirmed =
    Boolean(transcript?.confirmedAt) ||
    ["transcript_confirmed", "notes_generating", "notes_draft", "notes_confirmed"].includes(course.status);

  if (!transcriptConfirmed) {
    return (
      <>
        <section className="card empty">
          <p className="empty-title">{ERROR_MESSAGES.TRANSCRIPT_NOT_READY}</p>
          <p>确认全部低置信度片段后，才能整理和导出结构化笔记。</p>
          <Link className="btn btn-primary" href={`/courses/${course.id}/transcript`}>去校对</Link>
        </section>
      </>
    );
  }

  const dirty = editing && draft !== null;
  const displayedTerms = (editing && draft ? draft.terms : note?.terms) ?? [];
  const noteStatus = note?.status ?? (note?.confirmedAt ? "confirmed" : "draft");
  const noteStale = noteStatus === "stale";
  const noteConfirmed = noteStatus === "confirmed";
  const category = categories.find((item) => item.id === course.categoryId);
  const courseTags = tags.filter((tag) => course.tagIds.includes(tag.id));
  const termLibraryDisabled = editing || noteStale || generating;
  const termLibraryDisabledReason = editing
    ? "笔记正在编辑，请先保存或取消编辑"
    : noteStale
      ? "笔记已过期，请重新生成后再维护词库"
      : "笔记正在生成中，请等待完成";

  async function confirmDeleteNote(): Promise<void> {
    if (!course || deleteBusy) return;
    setDeleteBusy(true);
    try {
      const clientId = await ensureClientId();
      const result = await deleteNoteEverywhere(course, clientId);
      if (result.deleted) {
        setDeleteConfirmOpen(false);
        await refresh();
        setNotice({
          tone: result.stage === "cleanup_pending" ? "info" : "success",
          text: result.stage === "cleanup_pending"
            ? "本地已删除；服务端任务行将自动重试清理；术语核查记录仅在该课程已删除时清理"
            : "笔记与该课替换记录已删除；课程与转写稿已保留",
        });
      } else {
        setDeleteConfirmOpen(false);
        await refresh();
        setNotice({
          tone: "info",
          text: result.stage === "cleanup_pending"
            ? "该笔记已不存在；服务端任务行将自动重试清理；术语核查记录仅在该课程已删除时清理"
            : "该笔记已不存在，已刷新页面",
        });
      }
    } catch (reason) {
      const text = reason instanceof DeleteStageError && reason.stage === "sqlite"
        ? reason.unregisteredTaskIds.length > 0
          ? `有 ${reason.unregisteredTaskIds.length} 个任务未能登记清理，可稍后重试或到 /queue 排查任务状态`
          : "笔记本地数据已删除，但 SQLite 清理未完成，请检查任务接口"
        : reason instanceof DeleteStageError && reason.stage === "cancel"
          ? "删除失败，本地数据未变更；任务取消未完成"
          : "删除失败，数据未变更";
      setDeleteConfirmOpen(false);
      setNotice({ tone: "error", text });
    } finally {
      setDeleteBusy(false);
    }
  }

  function requestGeneration(kind: "ai" | "local") {
    if (note?.confirmedAt) {
      setOverwriteAction(kind);
      return;
    }
    if (kind === "ai") void generateNote();
    else void organizeLocally();
  }

  async function generateNote() {
    if (!course || busy || editing || generating) return;
    if (!transcript?.confirmedAt) {
      setNotice({ tone: "error", text: "生成笔记前必须先确认本地转写稿" });
      return;
    }
    if (transcript.segments.length === 0) {
      setNotice({ tone: "error", text: "转写稿为空，不能创建笔记任务" });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const clientId = await ensureClientId();
      const baseUrl = (localStorage.getItem("shiye-model-base-url") ?? "").trim();
      const model = (localStorage.getItem("shiye-model-name") ?? "").trim();
      const apiKey = (localStorage.getItem("shiye-model-api-key") ?? "").trim();
      const modelConfig = baseUrl && model && apiKey
        ? {
            baseUrl,
            model,
            apiKey,
            allowLocal: localStorage.getItem("shiye-model-allow-local") === "true",
          }
        : undefined;
      const created = await createTask({
        kind: "notes",
        clientId,
        bvid: course.bvid,
        transcript: { source: transcript.source, segments: transcript.segments },
        ...(modelConfig ? { modelConfig } : {}),
      });
      const now = new Date().toISOString();
      await putRecord("courses", {
        ...course,
        notesTaskId: created.taskId,
        status: "notes_generating",
        taskStage: "笔记任务已排队",
        taskProgress: 0,
        taskErrorCode: undefined,
        taskErrorMessage: undefined,
        updatedAt: now,
      });
      await refresh();
      setNotice({ tone: "success", text: `笔记任务已加入队列，当前位置 ${created.queuePosition}` });
    } catch (reason) {
      if (await handleCourseDeleted(reason)) return;
      setNotice({ tone: "error", text: reason instanceof Error ? reason.message : "笔记任务创建失败" });
    } finally {
      setBusy(false);
    }
  }

  async function organizeLocally() {
    if (!course || busy || editing || generating || localBusy) return;
    if (!transcript?.confirmedAt) {
      setNotice({ tone: "error", text: "本地整理前必须先确认本地转写稿" });
      return;
    }
    if (transcript.segments.length === 0) {
      setNotice({ tone: "error", text: "本地整理失败：转写稿为空" });
      return;
    }
    setBusy(true);
    setLocalBusy(true);
    setNotice(null);
    await nextFrame();
    try {
      const generated = organizeNotesLocally({ title: course.title, segments: transcript.segments });
      let finalGenerated = generated;
      let polishNotice = "本机模型不可用，已使用规则结果";
      let polishError: string | null = null;
      let includePolishError = false;
      const shouldPolish = localStorage.getItem("shiye-local-model-polish") === "true";
      if (shouldPolish) {
        const controller = new AbortController();
        polishAbortRef.current = controller;
        setPolishing(true);
        await nextFrame();
        try {
          const response = await fetch("/api/local-model/polish", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sections: generated.sections,
              model: localStorage.getItem("shiye-local-model-name") || "qwen3:4b-instruct-q4_K_M",
            }),
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(110_000)]),
          });
          const payload = await response.json() as LocalModelPolishResult;
          if (!response.ok) {
            polishError = `HTTP_${response.status}`;
            includePolishError = true;
          } else if (payload.sections.length !== generated.sections.length) {
            polishError = "LOCAL_MODEL_INVALID_OUTPUT";
            includePolishError = true;
          } else {
            const polishedCount = payload.sections.filter((section, index) => section.body !== generated.sections[index].body).length;
            finalGenerated = {
              ...generated,
              sections: payload.sections.map((section, index) => ({
                ...generated.sections[index],
                ...section,
              })),
              terms: mergePolishedTerms(generated.terms, payload.terms ?? []),
            };
            if (!payload.degraded && !payload.truncated) {
              polishNotice = `已用本机模型润色 ${generated.sections.length} 段`;
            } else if (polishedCount > 0) {
              polishNotice = `已润色 ${polishedCount} 段，${generated.sections.length - polishedCount} 段保留规则结果`;
            } else {
              polishNotice = payload.lastError === "LOCAL_MODEL_NOT_RUNNING"
                ? LOCAL_MODEL_NOT_RUNNING_MESSAGE
                : `本机模型可用，但结果未通过校验或超时（${payload.rejectedSections.length} 段被拦下），已保留规则结果`;
              polishError = payload.lastError;
              includePolishError = true;
              if (payload.truncated) polishNotice += "；超时段落已保留原文";
            }
          }
        } catch (reason) {
          if (reason instanceof Error && reason.name === "AbortError") {
            polishNotice = "已取消润色，已保存规则结果";
            includePolishError = false;
          } else {
            polishNotice = "本机模型不可用，已使用规则结果";
            polishError = "LOCAL_MODEL_UNAVAILABLE";
            includePolishError = true;
          }
        } finally {
          polishAbortRef.current = null;
          setPolishing(false);
        }
      }
      const now = new Date().toISOString();
      const nextNote: Note = {
        courseId: course.id,
        summary: generated.summary,
        sections: finalGenerated.sections.map((section) => ({
          ...section,
          id: crypto.randomUUID(),
        })),
        terms: finalGenerated.terms,
        version: (note?.version ?? 0) + 1,
        status: "draft",
        contentHash: await noteContentHash({
          courseId: course.id,
          summary: generated.summary,
          sections: finalGenerated.sections.map((section) => ({
            ...section,
            id: crypto.randomUUID(),
          })),
          terms: finalGenerated.terms,
          version: (note?.version ?? 0) + 1,
          updatedAt: now,
        }),
        noteVersionId: note?.noteVersionId ?? note?.version,
        sourceTranscriptRevision: transcript.revision ?? 1,
        updatedAt: now,
      };
      await saveNoteAndMindmap(
        nextNote,
        null,
        {
          ...course,
          status: "notes_draft",
          taskStage: "本地规则整理已完成",
          taskErrorCode: undefined,
          taskErrorMessage: undefined,
          updatedAt: now,
        },
        { expectedVersion: note?.version ?? 0, expectedConfirmedAt: note?.confirmedAt ?? null },
        { invalidatePendingReplacements: true },
      );
      await refresh();
      setNotice({
        tone: "success",
        text: shouldPolish
          ? `${polishNotice}${includePolishError && polishError ? `（${polishError}）` : ""}`
          : "已用本地规则生成草稿（未调用大模型、未入队），建议重点校对章节标题与术语解释",
      });
    } catch (reason) {
      if (await handleCourseDeleted(reason)) return;
      if (reason instanceof NoteConflictError) {
        await refresh();
        setNotice({ tone: "error", text: "笔记已在其他标签页或其它操作中变更，已刷新，请重试" });
      } else {
        setNotice({
          tone: "error",
          text: `本地整理失败：${reason instanceof Error ? reason.message : "未知原因"}`,
        });
      }
    } finally {
      setLocalBusy(false);
      setBusy(false);
    }
  }

  function updateDraft(next: Note) {
    if (!course) return;
    setDraft(next);
    setNoteDirty(course.id, true);
  }

  async function saveNote() {
    if (!course || !note || !draft) return;
    if (generating) {
      setNotice({ tone: "error", text: "笔记正在生成中，请等待结果或先在队列页取消该任务" });
      return;
    }
    setBusy(true);
    try {
      const now = new Date().toISOString();
      const nextNote: Note = {
        ...draft,
        version: note.version + 1,
        status: "draft",
        contentHash: await noteContentHash(draft),
        noteVersionId: note.noteVersionId ?? note.version,
        sourceTranscriptRevision: transcript?.revision ?? note.sourceTranscriptRevision ?? 1,
        confirmedAt: undefined,
        updatedAt: now,
      };
      await saveNoteAndMindmap(
        nextNote,
        null,
        { ...course, status: "notes_draft", updatedAt: now },
        { expectedVersion: note.version, expectedConfirmedAt: note.confirmedAt ?? null },
        { invalidatePendingReplacements: true },
      );
      setNoteDirty(course.id, false);
      setEditing(false);
      setDraft(null);
      await refresh();
      setNotice({ tone: "success", text: `笔记已保存为版本 ${nextNote.version}；手动编辑已取消未确认的替换标记` });
    } catch (reason) {
      if (await handleCourseDeleted(reason)) return;
      if (reason instanceof NoteConflictError) {
        await refresh();
        setNotice({ tone: "error", text: "笔记已在其他标签页或其它操作中变更，已刷新，请重试" });
      } else {
        setNotice({ tone: "error", text: reason instanceof Error ? reason.message : "笔记保存失败" });
      }
    } finally {
      setBusy(false);
    }
  }

  async function syncNote() {
    if (!course || !note) return;
    if (generating) {
      setNotice({ tone: "error", text: "笔记正在生成中，请等待结果或先在队列页取消该任务" });
      return;
    }
    if (dirty || editing) {
      setNotice({ tone: "error", text: ERROR_MESSAGES.EXPORT_UNSAVED });
      return;
    }
    setBusy(true);
    try {
      const now = new Date().toISOString();
      await saveNoteAndMindmap(
        {
          ...note,
          status: "confirmed",
          contentHash: await noteContentHash(note),
          noteVersionId: (note.noteVersionId ?? note.version) + 1,
          confirmedAt: now,
          updatedAt: now,
        },
        null,
        { ...course, status: "notes_confirmed", updatedAt: now },
        { expectedVersion: note.version, expectedConfirmedAt: note.confirmedAt ?? null },
      );
      await refresh();
      setNotice({ tone: "success", text: "笔记已确认" });
    } catch (reason) {
      if (await handleCourseDeleted(reason)) return;
      if (reason instanceof NoteConflictError) {
        await refresh();
        setNotice({ tone: "error", text: "笔记已在其他标签页或其它操作中变更，已刷新，请重试" });
      } else {
        setNotice({ tone: "error", text: reason instanceof Error ? reason.message : "同步失败" });
      }
    } finally {
      setBusy(false);
    }
  }

  function checkExport(action: "docx" | "pdf"): boolean {
    if (!note) return false;
    if (dirty || editing) {
      setExportReason(null);
      setNotice({ tone: "error", text: ERROR_MESSAGES.EXPORT_UNSAVED });
      return false;
    }
    const eligibility = getExportEligibility({
      note,
      transcript,
      dirty: false,
      hasPendingReplacement: replacementEvents.some((event) => event.noteId === note.courseId && event.state === "pending"),
    });
    if (!eligibility.allowed) {
      const reason = eligibility.reason!;
      setExportReason(reason);
      setNotice({ tone: "error", text: `${reason.code}：${reason.message}` });
      return false;
    }
    setExportReason(null);
    if (eligibility.warning) {
      setNotice(null);
      setExportWarningAction(action);
      return false;
    }
    return true;
  }

  async function performDocx() {
    if (!course || !note) return;
    setBusy(true);
    try {
      await exportNoteDocx({
        course,
        note: {
          ...note,
          sections: note.sections.map((section) => section.uncertain === true
            ? { ...section, heading: `${section.heading} ⟨证据不足⟩` }
            : section),
        },
        transcript,
        includeTranscript,
      });
      setNotice({ tone: "success", text: "DOCX 已在浏览器内生成并开始下载" });
    } catch (reason) {
      setNotice({ tone: "error", text: reason instanceof Error ? reason.message : "DOCX 导出失败" });
    } finally {
      setBusy(false);
    }
  }

  async function downloadDocx() {
    if (!course || !note || !checkExport("docx")) return;
    await performDocx();
  }

  function performPrint() {
    if (!course || !note) return;
    if (includeTranscript && !transcript) {
      setNotice({ tone: "error", text: "没有可附加的时间戳转写稿" });
      return;
    }
    const query = new URLSearchParams();
    if (includeTranscript) query.set("transcript", "1");
    const suffix = query.toString();
    router.push(`/print/notes/${course.id}${suffix ? `?${suffix}` : ""}`);
  }

  function openPrint() {
    if (!course || !note || !checkExport("pdf")) return;
    performPrint();
  }

  function exportCtaLabel(): string {
    if (!exportReason) return "";
    return {
      "regenerate-note": "重新生成笔记",
      "confirm-note": "去确认笔记",
      "save-note": "先保存笔记",
      "export-old-confirmed": "基于已确认旧稿导出",
    }[exportReason.cta];
  }

  function runExportCta() {
    if (!exportReason) return;
    if (exportReason.cta === "regenerate-note") requestGeneration("ai");
    else if (exportReason.cta === "confirm-note") void syncNote();
    else if (exportReason.cta === "save-note") void saveNote();
  }

  const localButtonLabel = polishing ? "润色中…" : localBusy ? "本地整理中…" : "本地整理";

  return (
    <>
      <div className="page-head">
        <Link className="btn btn-quiet btn-sm back-link" href={`/courses/${course.id}/transcript`}>← 返回转写校对</Link>
        <div className="between">
          <div>
            <h1>{course.title}</h1>
            <p className="sub">结构化笔记 · {dirty ? "有未保存修改" : noteStale ? "已过期只读" : noteConfirmed ? "已确认" : "草稿预览"}</p>
          </div>
          <div className="row">
            {course.origin === "dev_seed" && <span className="tag tag-danger">自检数据</span>}
            <span className={`tag ${noteStale ? "tag-danger" : noteConfirmed ? "tag-success" : "tag-warn"}`}>
              {dirty ? "未保存修改" : noteStale ? "已过期只读" : noteConfirmed ? "已确认" : "草稿预览"}
            </span>
          </div>
        </div>
        <div className="note-actions">
          <div className="action-group" role="group" aria-label="生成">
            <span className="action-group-label">生成</span>
            <button className="btn btn-quiet" type="button" disabled={busy || editing || generating || localBusy} onClick={() => requestGeneration("local")}>
              {localButtonLabel}
            </button>
            <button
              className={`btn ${!note && !editing ? "btn-primary" : "btn-quiet"}${generating ? " btn-generating" : ""}`}
              type="button"
              disabled={busy || editing || generating}
              onClick={() => requestGeneration("ai")}
            >
              {generating ? generatingLabel : note?.confirmedAt ? "重新生成" : "生成笔记"}
            </button>
          </div>
          {note && (
            <div className="action-group" role="group" aria-label="编辑与确认">
              <span className="action-group-label">编辑与确认</span>
              {!editing ? (
                <button
                  className="btn btn-quiet"
                  type="button"
                  disabled={busy || noteStale || generating}
                  onClick={() => {
                    setDraft(structuredClone(note));
                    setEditing(true);
                    setNotice(null);
                  }}
                >
                  {noteStale ? "过期只读" : "编辑"}
                </button>
              ) : (
                <>
                  <button className="btn btn-primary" type="button" disabled={busy || generating} onClick={() => void saveNote()}>
                    保存笔记
                  </button>
                  <button
                    className="btn btn-quiet"
                    type="button"
                    onClick={() => {
                      setEditing(false);
                      setDraft(null);
                      clearNoteDirty(course.id);
                    }}
                  >
                    取消编辑
                  </button>
                </>
              )}
              <button
                className={`btn ${!noteConfirmed && !editing ? "btn-primary" : "btn-quiet"}`}
                type="button"
                disabled={busy || noteStale || noteConfirmed || editing || generating}
                onClick={() => void syncNote()}
              >
                {noteConfirmed ? "笔记已确认" : "确认笔记"}
              </button>
            </div>
          )}
          {polishing && (
            <button className="btn btn-quiet cancel-polish-button" type="button" onClick={() => polishAbortRef.current?.abort()}>
              取消润色
            </button>
          )}
          {note && (
            <div className="action-group" role="group" aria-label="输出">
              <span className="action-group-label">输出</span>
              <button className="btn btn-quiet" type="button" disabled={busy || editing || generating} onClick={() => void downloadDocx()}>
                导出 Word
              </button>
              <button className="btn btn-quiet" type="button" disabled={busy || editing || generating} onClick={openPrint}>
                导出 PDF
              </button>
            </div>
          )}
          {note && (
            <div className="action-group" role="group" aria-label="数据">
              <span className="action-group-label">数据</span>
              <button className="btn btn-danger" type="button" disabled={deleteBusy || editing} onClick={() => setDeleteConfirmOpen(true)}>
                删除笔记
              </button>
            </div>
          )}
        </div>
        <div className="note-action-notes">
          <p className="local-organize-note">纯本地规则，不联网、不调用大模型，质量低于 AI 生成</p>
          {note?.confirmedAt && <p className="local-organize-note">将覆盖已确认版本，操作不可撤销</p>}
        </div>
      </div>
      {error ? <InlineMessage tone="error">{error}</InlineMessage> : notice ? <InlineMessage tone={notice.tone}>{notice.text}</InlineMessage> : null}
      {exportReason && (
        <div className="row">
          <button className="btn btn-ghost btn-sm" type="button" onClick={runExportCta}>{exportCtaLabel()}</button>
        </div>
      )}
      {payloadExpired && <Link className="btn btn-ghost" href="/">回到课程库重新提交</Link>}
      {!note ? (
        <section className="card empty">
          <p className="empty-title">还没有笔记</p>
          <p>{course.taskErrorMessage ?? "点击“生成笔记”创建真实 DeepSeek 任务；结果只会保存为待确认草稿"}</p>
        </section>
      ) : (
        <>
          <div className="split">
            <div className="note-main">
              <section className="card note-summary">
                <h2>摘要</h2>
                {editing && draft ? (
                  <textarea
                    value={draft.summary}
                    aria-label="笔记摘要"
                    onChange={(event) => updateDraft({ ...draft, summary: event.target.value })}
                  />
                ) : (
                  <p className="sub"><ReplacementText text={note.summary} scope="summary" annotations={replacementAnnotations} noteId={note.courseId} noteVersionId={note.noteVersionId ?? note.version} contentHash={note.contentHash ?? ""} /></p>
                )}
              </section>
              {(editing && draft ? draft.sections : note.sections).map((section, sectionIndex) => (
                <section className="note-section" key={section.id} data-level={section.level ?? 0}>
                  <div className="note-head">
                    {editing && draft ? (
                      <input
                        type="text"
                        value={section.heading}
                        aria-label={`第 ${sectionIndex + 1} 章标题`}
                        onChange={(event) => {
                          const sections = draft.sections.map((item, index) =>
                            index === sectionIndex ? { ...item, heading: event.target.value } : item,
                          );
                          updateDraft({ ...draft, sections });
                        }}
                      />
                    ) : (
                      <b><ReplacementText text={section.heading} scope="heading" sectionId={section.id} annotations={replacementAnnotations} noteId={note.courseId} noteVersionId={note.noteVersionId ?? note.version} contentHash={note.contentHash ?? ""} /></b>
                    )}
                    {section.uncertain === true && <span className="tag tag-warn">⟨证据不足⟩</span>}
                  </div>
                  <div className="note-body">
                    {editing && draft ? (
                      <textarea
                        value={section.body}
                        aria-label={`${section.heading} 正文`}
                        onChange={(event) => {
                          const sections = draft.sections.map((item, index) =>
                            index === sectionIndex ? { ...item, body: event.target.value } : item,
                          );
                          updateDraft({ ...draft, sections });
                        }}
                      />
                    ) : (
                      <ReplacementText text={section.body} scope="body" sectionId={section.id} annotations={replacementAnnotations} noteId={note.courseId} noteVersionId={note.noteVersionId ?? note.version} contentHash={note.contentHash ?? ""} />
                    )}
                    <div className="example-list">
                      {section.examples.map((example, exampleIndex) => (
                        <div className="example-item" key={`${section.id}-${exampleIndex}`}>
                          {editing && draft ? (
                            <textarea
                              value={example.text}
                              aria-label={`${section.heading} 例子 ${exampleIndex + 1}`}
                              onChange={(event) => {
                                const sections = draft.sections.map((item, index) =>
                                  index === sectionIndex
                                    ? {
                                        ...item,
                                        examples: item.examples.map((currentExample, currentIndex) =>
                                          currentIndex === exampleIndex
                                            ? { ...currentExample, text: event.target.value }
                                            : currentExample,
                                        ),
                                      }
                                    : item,
                                );
                                updateDraft({ ...draft, sections });
                              }}
                            />
                          ) : (
                            <span><ReplacementText text={example.text} scope="example" sectionId={section.id} exampleIndex={exampleIndex} annotations={replacementAnnotations} noteId={note.courseId} noteVersionId={note.noteVersionId ?? note.version} contentHash={note.contentHash ?? ""} /></span>
                          )}
                          <span className="timestamp-refs">
                            {example.refs.map((ref, refIndex) => (
                              <a
                                key={`${ref.t}-${refIndex}`}
                                href={`https://www.bilibili.com/video/${course.bvid}?t=${Math.floor(ref.t)}`}
                                target="_blank"
                                rel="noreferrer"
                              >
                                [{formatDuration(ref.t)}]
                              </a>
                            ))}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </section>
              ))}
              <section className="card term-workspace">
                <div className="term-card">
                  <h3 className="term-heading">术语</h3>
                  {note.terms.length === 0 && <p className="faint">还没有词条，可在下方添加</p>}
                  {editing && draft && (
                    <>
                      <div className="term-desktop-list term-list">
                        {displayedTerms.map((term, termIndex) => (
                          <div className="term-row term-edit-row" key={termIndex}>
                            <label className="term-field">
                              <span>英文</span>
                              <input
                                type="text"
                                name={`term-en-${termIndex}`}
                                autoComplete="off"
                                value={term.en}
                                onChange={(event) => {
                                  const terms = draft.terms.map((item, index) =>
                                    index === termIndex ? { ...item, en: event.target.value } : item,
                                  );
                                  updateDraft({ ...draft, terms });
                                }}
                              />
                            </label>
                            <label className="term-field">
                              <span>中文释义</span>
                              <input
                                type="text"
                                name={`term-zh-${termIndex}`}
                                autoComplete="off"
                                value={term.zh}
                                onChange={(event) => {
                                  const terms = draft.terms.map((item, index) =>
                                    index === termIndex ? { ...item, zh: event.target.value } : item,
                                  );
                                  updateDraft({ ...draft, terms });
                                }}
                              />
                            </label>
                          </div>
                        ))}
                      </div>
                      <details className="term-mobile">
                        <summary>术语（{note.terms.length} 条）</summary>
                        <div className="term-list">
                          {displayedTerms.map((term, termIndex) => (
                            <div className="term-row term-edit-row" key={termIndex}>
                              <label className="term-field">
                                <span>英文</span>
                                <input
                                  type="text"
                                  name={`term-mobile-en-${termIndex}`}
                                  autoComplete="off"
                                  value={term.en}
                                  onChange={(event) => {
                                    const terms = draft.terms.map((item, index) =>
                                      index === termIndex ? { ...item, en: event.target.value } : item,
                                    );
                                    updateDraft({ ...draft, terms });
                                  }}
                                />
                              </label>
                              <label className="term-field">
                                <span>中文释义</span>
                                <input
                                  type="text"
                                  name={`term-mobile-zh-${termIndex}`}
                                  autoComplete="off"
                                  value={term.zh}
                                  onChange={(event) => {
                                    const terms = draft.terms.map((item, index) =>
                                      index === termIndex ? { ...item, zh: event.target.value } : item,
                                    );
                                    updateDraft({ ...draft, terms });
                                  }}
                                />
                              </label>
                            </div>
                          ))}
                        </div>
                      </details>
                      {note.terms.length > 8 && <p className="faint term-count">共 {note.terms.length} 条，滚动查看</p>}
                    </>
                  )}
                </div>
                <CourseTermLibrary
                  course={course}
                  note={note}
                  disabled={termLibraryDisabled}
                  disabledReason={termLibraryDisabledReason}
                  onChanged={refresh}
                  onNotice={setNotice}
                />
                {/* batch11r：key 只跟 courseId——contentHash 变化（如撤销）不应重挂载，否则组件内就近提示被清空；派生态由组件内 prevTerms 逻辑处理 */}
                <TermReplacement key={note.courseId} note={note} disabled={busy || noteStale || generating} onNotice={setNotice} />
              </section>
            </div>
            <div className="note-side">
              <aside className="card note-info-card" aria-label="笔记信息">
                <h3>笔记信息</h3>
                <div className="kv"><span>来源课程</span><b>{course.title}</b></div>
                <div className="kv"><span>字幕来源</span><b>{course.source ? SOURCE_LABELS[course.source] : "未知"}</b></div>
                <div className="kv"><span>笔记</span><b>{noteStale ? "已过期只读" : noteConfirmed ? "已确认" : "草稿"}</b></div>
                <div className="kv"><span>保存状态</span><b>{dirty ? "未保存" : `版本 ${note.version}`}</b></div>
                <div className="kv"><span>当前分类</span><b>{category?.name ?? "未分类"}</b></div>
                <div className="kv note-tags-kv">
                  <span>当前标签</span>
                  <div className="note-info-tags">
                    {courseTags.length > 0
                      ? courseTags.map((tag) => <span className="tag tag-quiet" key={tag.id}>{tag.name}</span>)
                      : <span className="faint">暂无标签</span>}
                  </div>
                </div>
              </aside>
              <aside className="card note-extra-card" aria-label="Word/PDF 附加内容">
                <h3>Word / PDF 附加内容</h3>
                <label className="checkbox-row"><input type="checkbox" checked={includeTranscript} onChange={(event) => setIncludeTranscript(event.target.checked)} />附时间戳转写稿</label>
              </aside>
            </div>
          </div>
        </>
      )}
      {deleteConfirmOpen && (
        <ConfirmDialog
          title="删除笔记"
          confirmLabel="永久删除笔记"
          danger
          busy={deleteBusy}
          onClose={() => setDeleteConfirmOpen(false)}
          onConfirm={() => void confirmDeleteNote()}
        >
          <p>将同时删除该课替换记录，<strong>课程本身和转写稿保留</strong>。</p>
          <p>该课自定义术语也会一并删除。此操作<strong>不可恢复</strong>，共享分类、标签与历史任务不会删除。</p>
        </ConfirmDialog>
      )}
      {exportWarningAction && (
        <ConfirmDialog
          title="基于已确认旧稿导出"
          confirmLabel="基于已确认旧稿导出"
          onClose={() => setExportWarningAction(null)}
          onConfirm={() => {
            const action = exportWarningAction;
            setExportWarningAction(null);
            if (action === "docx") void performDocx();
            else performPrint();
          }}
        >
          <p>转写稿修订尚未再次确认，本次导出基于已确认旧稿。旧笔记不会被修改。</p>
        </ConfirmDialog>
      )}
      {overwriteAction && (
        <ConfirmDialog
          title={overwriteAction === "ai" ? "重新生成 AI 笔记" : "使用本地规则整理"}
          confirmLabel="继续"
          onClose={() => setOverwriteAction(null)}
          onConfirm={() => {
            const action = overwriteAction;
            setOverwriteAction(null);
            if (action === "ai") void generateNote();
            else void organizeLocally();
          }}
        >
          <p>将覆盖已确认的笔记，继续？</p>
        </ConfirmDialog>
      )}
    </>
  );
}

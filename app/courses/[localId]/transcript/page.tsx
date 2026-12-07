"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useAppData } from "@/components/AppDataProvider";
import ConfirmDialog from "@/components/ConfirmDialog";
import InlineMessage from "@/components/InlineMessage";
import PageLoading from "@/components/PageLoading";
import { ApiClientError, getHealth, getTask, getTaskPayload } from "@/lib/api/client";
import { getCourseRecord, reconfirmTranscriptAndDerivatives, saveTranscriptPayload, syncServerTasks } from "@/lib/api/sync";
import { ensureClientId } from "@/lib/client-id";
import { CourseDeletedError, discardTranscriptDraftAndCourse, putRecord, saveTranscriptAndCourse, saveTranscriptDraftAndCourse } from "@/lib/db/indexeddb";
import { transcriptContentHash } from "@/lib/db/state-base";
import type { Transcript } from "@/lib/db/schema";
import { ERROR_MESSAGES } from "@/lib/errors";
import { formatDuration, SOURCE_LABELS } from "@/lib/format";
import { mergeTranscriptSegments } from "@/lib/transcript";

type Notice = { tone: "success" | "error"; text: string } | null;
type Granularity = 5 | 10 | 15 | 30;
type TranscriptLayout = "side" | "stack";

function subscribeToNarrow(callback: () => void): () => void {
  const query = window.matchMedia("(max-width: 1024px)");
  query.addEventListener("change", callback);
  return () => query.removeEventListener("change", callback);
}

function getNarrowSnapshot(): boolean {
  return window.matchMedia("(max-width: 1024px)").matches;
}

function getNarrowServerSnapshot(): boolean {
  return false;
}

export default function TranscriptPage() {
  const params = useParams<{ localId: string }>();
  const localId = params.localId;
  const { loading, error, courses, transcripts, transcriptDrafts, notes, refresh } = useAppData();
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editingText, setEditingText] = useState("");
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const [missing, setMissing] = useState<string[]>([]);
  const [payloadExpired, setPayloadExpired] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [reeditOpen, setReeditOpen] = useState(false);
  const [embedFailed, setEmbedFailed] = useState(false);
  const [layoutPreference, setLayoutPreference] = useState<TranscriptLayout>("side");
  const editorRef = useRef<HTMLElement>(null);
  const narrow = useSyncExternalStore(subscribeToNarrow, getNarrowSnapshot, getNarrowServerSnapshot);
  const layout: TranscriptLayout = narrow ? "stack" : layoutPreference;
  const polling = useRef(false);
  const course = courses.find((item) => item.id === localId);
  const transcript = transcripts.find((item) => item.courseId === localId);
  const courseId = course?.id;
  const taskId = course?.taskId;
  const hasTranscript = Boolean(transcript);
  const showVideo = Boolean(course && course.origin === "real" && !embedFailed);

  useEffect(() => {
    const timer = setTimeout(() => {
      const stored = localStorage.getItem("shiye-transcript-layout");
      if (stored === "side" || stored === "stack") setLayoutPreference(stored);
      else if (stored !== null) {
        localStorage.removeItem("shiye-transcript-layout");
        setLayoutPreference("side");
      }
    }, 0);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (loading || !courseId || !taskId || hasTranscript || payloadExpired) return;
    let active = true;
    async function markPayloadExpired() {
      const current = await getCourseRecord(courseId as string);
      if (!current) return;
      try {
        await putRecord("courses", {
          ...current,
          status: "transcript_ready",
          taskStage: "结果已过期",
          taskErrorCode: "PAYLOAD_EXPIRED",
          taskErrorMessage: "任务结果已过期，请重新提交该课程",
          updatedAt: new Date().toISOString(),
        });
      } catch (reason) {
        if (reason instanceof CourseDeletedError) {
          console.warn(reason.message);
          await refresh();
          return;
        }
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
        const task = await getTask(taskId as string, clientId);
        if (task.kind !== "transcribe") return;
        if (task.status === "done") {
          const payload = await getTaskPayload(task.id, clientId);
          if (payload.kind !== "transcribe") throw new Error("任务结果类型与转写稿不匹配");
          await saveTranscriptPayload(current, payload);
          await refresh();
          if (active) setNotice({ tone: "success", text: "真实转写稿已保存到当前浏览器" });
        } else if (task.status === "failed" && task.errorCode === "PAYLOAD_EXPIRED") {
          await markPayloadExpired();
        } else {
          const changed = await syncServerTasks([task]);
          if (changed) await refresh();
          if (task.status === "failed" && task.errorCode === "WHISPER_UNAVAILABLE") {
            const health = await getHealth();
            if (active) setMissing(health.whisper.missing);
          }
        }
      } catch (reason) {
        if (reason instanceof CourseDeletedError) {
          console.warn(reason.message);
          await refresh();
          return;
        }
        if (reason instanceof ApiClientError && reason.code === "PAYLOAD_EXPIRED") {
          await markPayloadExpired();
        } else if (active) {
          setNotice({ tone: "error", text: reason instanceof Error ? reason.message : "转写任务同步失败" });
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
  }, [loading, courseId, taskId, hasTranscript, payloadExpired, refresh]);

  useEffect(() => {
    if (loading || !transcript) return;
    const timer = setTimeout(() => {
      const time = Number(new URLSearchParams(window.location.search).get("t"));
      if (!Number.isFinite(time) || time < 0) return;
      const segment = transcript.segments.find((item) => item.start === time)
        ?? transcript.segments.find((item) => item.start <= time && item.end >= time);
      if (!segment) return;
      const element = document.getElementById(`transcript-segment-${segment.i}`);
      element?.scrollIntoView({ block: "center", behavior: "smooth" });
      element?.focus({ preventScroll: true });
    }, 0);
    return () => clearTimeout(timer);
  }, [loading, localId, transcript]);

  function changeLayout(next: TranscriptLayout) {
    if (narrow || next === layout) return;
    const editor = editorRef.current;
    let anchor: string | undefined;
    if (editor) {
      const center = editor.getBoundingClientRect().top + editor.clientHeight / 2;
      const lines = [...editor.querySelectorAll<HTMLElement>(".line")].sort((left, right) => {
        const a = left.getBoundingClientRect();
        const b = right.getBoundingClientRect();
        return Math.abs(a.top + a.height / 2 - center) - Math.abs(b.top + b.height / 2 - center);
      });
      anchor = lines[0]?.id;
    }
    localStorage.setItem("shiye-transcript-layout", next);
    setLayoutPreference(next);
    if (anchor) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => document.getElementById(anchor)?.scrollIntoView({ block: "center" }));
      });
    }
  }

  if (loading) {
    return (
      <>
        <PageLoading label="正在读取本地转写稿…" />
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

  const legacyConfirmed = Boolean(transcript?.confirmedAt)
    || ["transcript_confirmed", "notes_generating", "notes_draft", "notes_confirmed"].includes(course.status);
  const transcriptStatus = transcript?.status ?? (legacyConfirmed ? "confirmed" : "draft");
  const confirmed = transcriptStatus === "confirmed";
  const editingRevision = transcriptStatus === "editing";
  const draft = transcriptDrafts.find((item) => item.courseId === localId);
  const workingTranscript: Transcript | undefined = editingRevision && draft && transcript
    ? { ...transcript, ...draft, status: "editing" }
    : transcript;
  const draftMissing = editingRevision && !draft;
  const affectedNoteCount = notes.filter((note) => note.courseId === localId && note.status !== "stale").length;
  const confirmedAtText = transcript?.confirmedAt
    ? new Date(transcript.confirmedAt).toLocaleString("zh-CN", { hour12: false })
    : null;
  const lowConfidenceCount = workingTranscript?.segments.filter((segment) => segment.lowConfidence).length ?? 0;
  const granularity = workingTranscript?.granularitySec ?? 5;
  const pageFeedback: Notice = draftMissing
    ? { tone: "error", text: "找不到修订草稿；已确认正文未改动，请放弃后重新编辑" }
    : error
    ? { tone: "error", text: error }
    : notice?.tone === "error"
      ? notice
      : course.taskErrorMessage && !transcript
        ? {
            tone: "error",
            text: `${course.taskErrorCode}：${course.taskErrorMessage}${missing.length > 0 ? `；缺失项：${missing.join("、")}` : ""}`,
          }
        : notice;

  async function enterRevisionEditing() {
    if (!course || !transcript) return;
    setBusy(true);
    try {
      const now = new Date().toISOString();
      await saveTranscriptDraftAndCourse({
        courseId: transcript.courseId,
        baseRevision: transcript.revision ?? 1,
        baseContentHash: transcript.contentHash ?? await transcriptContentHash(transcript),
        segments: structuredClone(transcript.segments),
        progress: { ...transcript.progress },
        granularitySec: transcript.granularitySec,
        editedAt: now,
      }, { ...course, updatedAt: now });
      await refresh();
      setNotice({ tone: "success", text: "已进入修订；保存草稿不会使笔记过期" });
      setReeditOpen(false);
    } catch (reason) {
      setNotice({ tone: "error", text: reason instanceof Error ? reason.message : "进入修订失败" });
    } finally {
      setBusy(false);
    }
  }

  async function discardRevision() {
    if (!course || !transcript) return;
    setBusy(true);
    try {
      const now = new Date().toISOString();
      await discardTranscriptDraftAndCourse(course.id, { ...course, updatedAt: now });
      setEditingIndex(null);
      await refresh();
      setNotice({ tone: "success", text: "已放弃修订并恢复上次确认内容" });
    } catch (reason) {
      setNotice({ tone: "error", text: reason instanceof Error ? reason.message : "放弃修订失败" });
    } finally {
      setBusy(false);
    }
  }

  async function confirmTranscript() {
    if (!course || !transcript) return;
    setBusy(true);
    try {
      if (editingRevision) {
        if (!workingTranscript) throw new Error("修订草稿不存在，无法再次确认");
        const result = await reconfirmTranscriptAndDerivatives(course, workingTranscript);
        await refresh();
        setNotice({
          tone: "success",
          text: result.hashChanged
            ? `转写稿已再次确认为 revision ${result.revision}；已使 ${result.noteCount} 篇笔记过期`
            : "正文与上次确认一致：revision 未增加，派生笔记未变化",
        });
      } else {
        const now = new Date().toISOString();
        const segments = transcript.segments.map((segment) => ({ ...segment, lowConfidence: false }));
        await saveTranscriptAndCourse(
          {
            ...transcript,
            segments,
            progress: { done: segments.length, total: segments.length },
            confirmedAt: now,
            status: "confirmed",
            revision: transcript.revision ?? 1,
            contentHash: await transcriptContentHash({ ...transcript, segments }),
          },
          { ...course, status: "transcript_confirmed", updatedAt: now },
        );
        await refresh();
        setNotice({ tone: "success", text: "转写稿已确认，可查看结构化笔记" });
      }
    } catch (reason) {
      if (reason instanceof CourseDeletedError) {
        console.warn(reason.message);
        await refresh();
        return;
      }
      setNotice({ tone: "error", text: reason instanceof Error ? reason.message : "确认失败" });
    } finally {
      setBusy(false);
      setConfirmOpen(false);
    }
  }

  async function changeGranularity(nextGranularity: Granularity) {
    if (!course || !workingTranscript || busy) return;
    setBusy(true);
    setEditingIndex(null);
    try {
      const before = workingTranscript.segments.length;
      const segments = mergeTranscriptSegments(workingTranscript.segments, nextGranularity);
      const now = new Date().toISOString();
      const nextTranscript = {
        ...workingTranscript,
        segments,
        granularitySec: nextGranularity,
        progress: {
          done: workingTranscript.confirmedAt
            ? segments.length
            : segments.filter((segment) => !segment.lowConfidence).length,
          total: segments.length,
        },
        editedAt: now,
        status: editingRevision ? "editing" as const : workingTranscript.status ?? "draft" as const,
      };
      if (editingRevision) {
        if (!draft) throw new Error("修订草稿不存在");
        await saveTranscriptDraftAndCourse({
          ...nextTranscript,
          baseRevision: draft.baseRevision,
          baseContentHash: draft.baseContentHash,
        }, { ...course, updatedAt: now });
      }
      else await saveTranscriptAndCourse(nextTranscript, { ...course, updatedAt: now });
      await refresh();
      setNotice({
        tone: "success",
        text: `已按最短 ${nextGranularity} 秒合并：${before} 段 → ${segments.length} 段`,
      });
    } catch (reason) {
      setNotice({ tone: "error", text: reason instanceof Error ? reason.message : "时间轴合并失败" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="page-head">
        <div className="between transcript-page-title">
          <div>
            <Link className="btn btn-quiet btn-sm back-link" href="/">← 返回课程库</Link>
            <h1>转写校对</h1>
            <p className="sub">{course.title}</p>
          </div>
          <div className="row">
            {course.origin === "dev_seed" && <span className="tag tag-danger">自检数据</span>}
            <span className="tag tag-quiet">{transcript?.source || course.source ? SOURCE_LABELS[(transcript?.source ?? course.source) as "bilibili_subtitle" | "whisper"] : "来源待读取"}</span>
          </div>
        </div>
        <div className="transcript-head-actions">
          <div className="transcript-layout-settings">
            <div className="transcript-layout-control" role="group" aria-label="转写布局">
              <button className="btn btn-quiet" type="button" aria-pressed={layout === "side"} disabled={narrow} onClick={() => changeLayout("side")}>并排</button>
              <button className="btn btn-quiet" type="button" aria-pressed={layout === "stack"} disabled={narrow} onClick={() => changeLayout("stack")}>上下</button>
            </div>
            {narrow && <p className="transcript-layout-hint">窄屏固定为上下布局</p>}
          </div>
          <div className="transcript-actions-right">
            {editingRevision ? (
              <div className="transcript-secondary-actions">
                <button className="btn btn-primary" type="button" disabled={!transcript || busy || editingIndex !== null} onClick={() => setConfirmOpen(true)}>
                  再次确认
                </button>
                <button className="btn btn-quiet" type="button" disabled={busy} onClick={() => void discardRevision()}>
                  取消并放弃
                </button>
              </div>
            ) : confirmed ? (
              <div className="transcript-secondary-actions">
                <span className="faint">已确认{confirmedAtText ? ` · ${confirmedAtText}` : ""}</span>
                <button className="btn btn-quiet" type="button" disabled={!transcript || busy} onClick={() => setReeditOpen(true)}>
                  重新编辑
                </button>
                <Link className="btn btn-ghost" href={`/courses/${course.id}/notes`}>查看结构化笔记 →</Link>
              </div>
            ) : (
              <>
                <button
                  className="btn btn-primary"
                  type="button"
                  disabled={!transcript || busy || editingIndex !== null}
                  onClick={() => setConfirmOpen(true)}
                >
                  一键确认全部
                </button>
                <div className="transcript-secondary-actions">
                  <label className="timeline-granularity" htmlFor="timeline-granularity">
                    <span>时间轴粒度（最短片段）</span>
                    <select
                      id="timeline-granularity"
                      value={granularity}
                      disabled={!transcript || busy}
                      onChange={(event) => void changeGranularity(Number(event.target.value) as Granularity)}
                    >
                      {[5, 10, 15, 30].map((seconds) => <option value={seconds} key={seconds}>{seconds} 秒</option>)}
                    </select>
                  </label>
                  {!showVideo && (
                    <a
                      className="btn btn-ghost"
                      href={`https://www.bilibili.com/video/${course.bvid}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      打开原视频 ↗
                    </a>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
      {pageFeedback && <InlineMessage tone={pageFeedback.tone}>{pageFeedback.text}</InlineMessage>}
      {payloadExpired && <Link className="btn btn-ghost" href="/">回到课程库重新提交</Link>}
      {!showVideo && <InlineMessage tone="info">该来源不允许嵌入，画面已隐藏</InlineMessage>}
      <div className={`transcript-workspace ${layout}${showVideo ? "" : " no-video"}`}>
        {showVideo && (
          <div className="transcript-video-column">
            <section className="card transcript-video-card">
              <h2>视频画面</h2>
              <iframe
                className="transcript-video"
                src={`https://player.bilibili.com/player.html?bvid=${encodeURIComponent(course.bvid)}&autoplay=0`}
                title={`${course.title} 视频播放器`}
                loading="lazy"
                allow="autoplay; fullscreen; picture-in-picture"
                allowFullScreen
                onError={() => setEmbedFailed(true)}
              />
            </section>
          </div>
        )}
        <section className="card transcript-editor-card" ref={editorRef}>
          <div className="transcript-toolbar">
            <div className="between">
              <h2>{course.status === "failed" && !transcript ? "转写失败" : editingRevision ? "转写稿 · 修订中" : confirmed ? "转写稿 · 只读" : "转写稿 · 可编辑"}</h2>
              {editingRevision
                ? <span className="tag tag-warn">修订未确认 · r{transcript?.revision ?? 1}</span>
                : confirmed && <span className="tag tag-success">已确认</span>}
            </div>
            {workingTranscript && (
              <>
                <div className="between faint">
                  <span>共 {workingTranscript.progress.total} 段 · 校对进度 {workingTranscript.progress.done} / {workingTranscript.progress.total}</span>
                  <span>{
                    editingRevision
                      ? `低置信 ${lowConfidenceCount} 段（修订未确认）`
                      : confirmed
                        ? lowConfidenceCount > 0
                          ? `低置信 ${lowConfidenceCount} 段（只读，重新编辑可处理）`
                          : `低置信 ${lowConfidenceCount} 段`
                        : `待处理 ${lowConfidenceCount} 段`
                  }</span>
                </div>
                <div className="progress">
                  <i style={{ width: `${workingTranscript.progress.total ? Math.min(100, (workingTranscript.progress.done / workingTranscript.progress.total) * 100) : 0}%` }} />
                </div>
              </>
            )}
          </div>
          {!workingTranscript ? (
            <div className="empty">
              <p className="empty-title">{course.status === "failed" ? "任务未产生转写稿" : "还没有转写稿"}</p>
              <p>{course.status === "failed" ? "请根据真实错误原因处理，或在队列页重试" : course.taskStage ?? "任务正在等待 worker 处理"}</p>
            </div>
          ) : (
            <div className="transcript-lines">
              {workingTranscript.segments.map((segment, index) => {
                const highlighted = segment.lowConfidence;
                const editing = !confirmed && editingIndex === index;
                return (
                  <div className={`line${highlighted ? " low" : ""}`} id={`transcript-segment-${segment.i}`} tabIndex={-1} key={segment.i}>
                    <div className="time">[{formatDuration(segment.start)}]</div>
                    <div className="text">
                      {editing ? (
                        <textarea
                          value={editingText}
                          aria-label={`编辑第 ${index + 1} 段转写`}
                          onChange={(event) => setEditingText(event.target.value)}
                        />
                      ) : (
                        segment.text
                      )}
                    </div>
                    <div className="ops">
                      {highlighted && <span className="tag tag-warn">低置信度</span>}
                      {!confirmed && (editing ? (
                        <>
                          <button
                            className="btn btn-primary btn-sm"
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setBusy(true);
                              const now = new Date().toISOString();
                              const nextSegments = workingTranscript.segments.map((item, itemIndex) =>
                                itemIndex === index
                                  ? { ...item, text: editingText, lowConfidence: false }
                                  : item,
                              );
                              const nextTranscript = {
                                ...workingTranscript,
                                segments: nextSegments,
                                progress: {
                                  ...workingTranscript.progress,
                                  done: segment.lowConfidence
                                    ? Math.min(workingTranscript.progress.total, workingTranscript.progress.done + 1)
                                    : workingTranscript.progress.done,
                                },
                                editedAt: now,
                                status: editingRevision ? "editing" : workingTranscript.status ?? "draft",
                              };
                              void (editingRevision
                                ? saveTranscriptDraftAndCourse({
                                    ...nextTranscript,
                                    baseRevision: draft?.baseRevision ?? transcript?.revision ?? 1,
                                    baseContentHash: draft?.baseContentHash ?? transcript?.contentHash ?? "",
                                  }, { ...course, updatedAt: now })
                                : saveTranscriptAndCourse(nextTranscript, { ...course, updatedAt: now }))
                                .then(refresh)
                                .then(() => {
                                  setEditingIndex(null);
                                  setNotice({ tone: "success", text: `第 ${index + 1} 段已保存` });
                                })
                                .catch((reason: unknown) => {
                                  setNotice({
                                    tone: "error",
                                    text: reason instanceof Error ? reason.message : "保存失败",
                                  });
                                })
                                .finally(() => setBusy(false));
                            }}
                          >
                            保存修改
                          </button>
                          <button
                            className="btn btn-quiet btn-sm"
                            type="button"
                            onClick={() => setEditingIndex(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          className="btn btn-quiet btn-sm line-edit-button"
                          type="button"
                          onClick={() => {
                            setEditingIndex(index);
                            setEditingText(segment.text);
                            setNotice(null);
                          }}
                        >
                          编辑
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
      {reeditOpen && transcript && confirmed && (
        <ConfirmDialog
          title="重新编辑已确认转写稿"
          confirmLabel="进入修订"
          busy={busy}
          onClose={() => setReeditOpen(false)}
          onConfirm={() => void enterRevisionEditing()}
        >
          <p>若修改并再次确认，将使 {affectedNoteCount} 篇笔记过期；旧版本保留只读，不会自动覆盖或删除。</p>
          <p>仅保存修订草稿不会产生过期；再次确认且正文 hash 变化时才传播。</p>
        </ConfirmDialog>
      )}
      {confirmOpen && transcript && !confirmed && (
        <ConfirmDialog
          title={editingRevision ? "再次确认修订内容" : "确认全部转写片段"}
          busy={busy}
          onClose={() => setConfirmOpen(false)}
          onConfirm={() => void confirmTranscript()}
        >
          {editingRevision ? (
            <p>将计算正文 hash；若与上次确认不同，revision+1，并使 {affectedNoteCount} 篇笔记过期。若相同则不变更派生件。</p>
          ) : (
            <p>共 {workingTranscript?.segments.length ?? 0} 段，其中低置信度 {lowConfidenceCount} 段；确认后全部标记为已校对</p>
          )}
        </ConfirmDialog>
      )}
    </>
  );
}

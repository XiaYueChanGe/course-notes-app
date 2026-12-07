"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useAppData } from "@/components/AppDataProvider";
import InlineMessage from "@/components/InlineMessage";
import PageLoading from "@/components/PageLoading";
import { cancelTask, getHealth, listTasks, retryTask, type ApiClientError } from "@/lib/api/client";
import type { Health, TaskDto } from "@/lib/api/contracts";
import { syncServerTasks } from "@/lib/api/sync";
import { ensureClientId } from "@/lib/client-id";
import type { Course, CourseStatus } from "@/lib/db/schema";
import { STATUS_META } from "@/lib/format";
import { chunkProgressFromStage, isMergeStage } from "@/lib/progress";

type QueueGroup = "all" | "queued" | "processing" | "failed" | "done" | "cancelled";
type Notice = { tone: "success" | "error" | "info"; text: string } | null;

const groupLabels: Record<Exclude<QueueGroup, "all">, string> = {
  queued: "排队中",
  processing: "处理中",
  failed: "失败",
  done: "已完成",
  cancelled: "已取消",
};

function statusGroup(status: CourseStatus): Exclude<QueueGroup, "all"> {
  if (status === "queued") return "queued";
  if (status === "failed") return "failed";
  if (status === "cancelled") return "cancelled";
  if (status === "processing" || status === "notes_generating") return "processing";
  return "done";
}

export default function QueuePage() {
  const { loading, error, courses, transcripts, refresh } = useAppData();
  const [filter, setFilter] = useState<QueueGroup>("all");
  const [notice, setNotice] = useState<Notice>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [serverTasks, setServerTasks] = useState<TaskDto[]>([]);
  const [lastSyncedAt, setLastSyncedAt] = useState<Date | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (loading) return;
    let active = true;
    let polling = false;
    async function poll() {
      if (polling) return;
      polling = true;
      try {
        const clientId = await ensureClientId();
        const [tasks, currentHealth] = await Promise.all([listTasks(clientId), getHealth()]);
        const changed = await syncServerTasks(tasks);
        if (changed) await refresh();
        if (active) {
          setHealth(currentHealth);
          setServerTasks(tasks);
          setLastSyncedAt(new Date());
        }
      } catch (reason) {
        if (active) {
          const text = reason instanceof Error ? reason.message : "任务状态同步失败";
          setNotice((current) => current?.tone === "error" && current.text === text
            ? current
            : { tone: "error", text });
        }
      } finally {
        polling = false;
      }
    }
    void poll();
    const timer = setInterval(() => void poll(), 2000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [loading, refresh]);

  if (loading) {
    return (
      <>
        <PageLoading label="正在读取本地任务状态…" />
      </>
    );
  }

  const visibleCourses = courses.filter(
    (course) => filter === "all" || statusGroup(course.status) === filter,
  );
  const expiredNotesBvids = new Set(
    serverTasks
      .filter((task) => task.kind === "notes" && task.operation !== "mindmap" && task.errorCode === "PAYLOAD_EXPIRED")
      .map((task) => task.bvid),
  );

  async function runCommand(course: Course, action: "cancel" | "retry") {
    if (!course.taskId) {
      setNotice({ tone: "error", text: "该记录没有服务端转写任务；自检数据不会进入真实队列" });
      return;
    }
    setBusyId(course.id);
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
      const task = action === "cancel"
        ? await cancelTask(course.taskId, clientId)
        : await retryTask(course.taskId, clientId, modelConfig);
      await syncServerTasks([task]);
      await refresh();
      setNotice({
        tone: "success",
        text: action === "cancel"
          ? task.status === "cancelled" ? "任务已取消" : "已请求取消，worker 将在下一次检查时终止任务"
          : "任务已重新排队",
      });
    } catch (reason) {
      const error = reason as ApiClientError;
      setNotice({ tone: "error", text: error instanceof Error ? error.message : "任务操作失败" });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1>转写队列</h1>
          <p className="sub queue-subtitle">
            <span>
              {health
                ? `每 2 秒从本地 SQLite 队列同步真实状态；最多同时处理 ${health.concurrency} 条任务，超出的排队`
                : "每 2 秒从本地 SQLite 队列同步真实状态；按配置的并发上限，超出的排队"}
            </span>
            <span>running {serverTasks.filter((task) => task.status === "processing").length} / queued {serverTasks.filter((task) => task.status === "queued").length}</span>
            <span className={`tag ${health?.worker.alive ? "tag-success" : "tag-danger"}`}>
              {health?.worker.alive ? "worker 运行中" : "worker 未运行"}
            </span>
            <span className="faint">
              {lastSyncedAt ? `上次同步 ${lastSyncedAt.toLocaleTimeString("zh-CN", { hour12: false })}` : "等待首次同步"}
            </span>
          </p>
        </div>
      </div>
      {error ? <InlineMessage tone="error">{error}</InlineMessage> : notice ? <InlineMessage tone={notice.tone}>{notice.text}</InlineMessage> : null}
      {courses.length > 0 && (
        <div className="queue-tabs">
          <button className={`chip${filter === "all" ? " active" : ""}`} type="button" onClick={() => setFilter("all")}>
            全部 <span className="faint">{courses.length}</span>
          </button>
          {(Object.keys(groupLabels) as Exclude<QueueGroup, "all">[]).map((group) => {
            const count = courses.filter((course) => statusGroup(course.status) === group).length;
            return (
              <button className={`chip${filter === group ? " active" : ""}`} type="button" key={group} onClick={() => setFilter(group)}>
                {groupLabels[group]} <span className="faint">{count}</span>
              </button>
            );
          })}
        </div>
      )}
      {courses.length === 0 || visibleCourses.length === 0 ? (
        <section className="card empty" aria-label="转写队列空状态">
          <div className="empty-mark" aria-hidden="true" />
          <p className="empty-title">暂无任务。</p>
          <p>从课程库提交公开视频后，真实任务会显示在这里</p>
          <Link className="btn btn-primary empty-action" href="/">去课程库提交</Link>
        </section>
      ) : (
        <div className="queue-list">
          {visibleCourses.map((course) => {
            const status = STATUS_META[course.status];
            const transcript = transcripts.find((item) => item.courseId === course.id);
            const active = ["queued", "processing", "notes_generating"].includes(course.status);
            const notesPayloadExpired = course.taskErrorCode === "PAYLOAD_EXPIRED" && expiredNotesBvids.has(course.bvid);
            const notesActive = course.status === "notes_generating";
            const chunk = notesActive ? chunkProgressFromStage(course.taskStage) : null;
            const mergeActive = notesActive && isMergeStage(course.taskStage);
            const progress = active
              ? notesActive
                ? chunk ? chunk.percent : course.taskProgress ?? 0
                : course.taskProgress ?? 0
              : transcript && transcript.progress.total > 0
                ? Math.min(100, Math.round((transcript.progress.done / transcript.progress.total) * 100))
                : statusGroup(course.status) === "done" ? 100 : 0;
            const progressLabel = notesActive && !chunk
              ? mergeActive ? "汇总中…" : "生成中…"
              : `${progress}%`;
            return (
              <div className="q-row" key={course.id}>
                <div className="q-main">
                  <div className="course-tags">
                    {course.origin === "dev_seed" && <span className="tag tag-danger">自检数据</span>}
                    <span className={`tag ${status.tag}`}>{status.label}</span>
                  </div>
                  <div className="q-title">{course.title}</div>
                  <div className="q-sub">{course.taskStage ?? groupLabels[statusGroup(course.status)]} · {course.taskId ? "SQLite 服务端任务" : "本地记录"}</div>
                  {course.taskErrorMessage && <div className="q-sub">{course.taskErrorCode}：{course.taskErrorMessage}</div>}
                </div>
                <div className="q-bar">
                  <div
                    className={`progress${notesActive && !chunk ? " is-indeterminate" : ""}`}
                    aria-label={`进度 ${progressLabel}`}
                  >
                    <i style={notesActive && !chunk ? undefined : { width: `${progress}%` }} />
                  </div>
                  <span className="faint">{progressLabel}</span>
                </div>
                <div className="q-ops">
                  {notesPayloadExpired ? (
                    <span className="feedback-bar feedback-bar-compact info">结果已过期，请回笔记页重新生成</span>
                  ) : course.status === "queued" || course.status === "processing" ? (
                    <button className="btn btn-quiet btn-sm" type="button" disabled={busyId === course.id} onClick={() => void runCommand(course, "cancel")}>
                      {busyId === course.id ? "提交中…" : "取消"}
                    </button>
                  ) : course.status === "failed" || course.status === "cancelled" ? (
                    <button className="btn btn-ghost btn-sm" type="button" disabled={busyId === course.id} onClick={() => void runCommand(course, "retry")}>
                      重试
                    </button>
                  ) : course.status === "notes_generating" ? (
                    <Link className="btn btn-ghost btn-sm" href={`/courses/${course.id}/notes`}>进入笔记</Link>
                  ) : statusGroup(course.status) === "done" ? (
                    <Link className="btn btn-ghost btn-sm" href={transcript?.confirmedAt ? `/courses/${course.id}/notes` : `/courses/${course.id}/transcript`}>
                      {transcript?.confirmedAt ? "进入笔记" : "进入校对"}
                    </Link>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useAppData } from "@/components/AppDataProvider";
import CategoryDrawer from "@/components/CategoryDrawer";
import ConfirmDialog from "@/components/ConfirmDialog";
import CourseMetaEditor from "@/components/CourseMetaEditor";
import InlineMessage from "@/components/InlineMessage";
import PageLoading from "@/components/PageLoading";
import { ApiClientError, createTask, getTask } from "@/lib/api/client";
import { ensureClientId } from "@/lib/client-id";
import { deleteCourseEverywhere, DeleteStageError, getCourseDeleteSummary, retryPendingTaskCleanup, type DeleteSummary } from "@/lib/db/delete";
import { getCourseByBvid, saveNewCourse } from "@/lib/db/indexeddb";
import type { Course } from "@/lib/db/schema";
import { ERROR_MESSAGES } from "@/lib/errors";
import { formatDuration, SOURCE_LABELS, STATUS_META } from "@/lib/format";
import { validateBilibiliLink } from "@/lib/validation";

const UNCATEGORIZED_ID = "__uncategorized__";

type ParseNotice = {
  tone: "success" | "error" | "info";
  text: string;
  extra?: string;
  duplicateId?: string;
} | null;

export default function LibraryPage() {
  const router = useRouter();
  const { loading, error, courses, categories, tags, transcripts, refresh } = useAppData();
  const [parseNotice, setParseNotice] = useState<ParseNotice>(null);
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [metaCourse, setMetaCourse] = useState<Course | null>(null);
  const [checking, setChecking] = useState(false);
  const [courseUrl, setCourseUrl] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<Course | null>(null);
  const [deleteSummary, setDeleteSummary] = useState<DeleteSummary | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const courseUrlRef = useRef<HTMLInputElement>(null);
  const residualCleanupStarted = useRef(false);

  useEffect(() => {
    if (loading || residualCleanupStarted.current) return;
    residualCleanupStarted.current = true;
    void ensureClientId()
      .then((clientId) => retryPendingTaskCleanup(clientId))
      .catch((reason) => console.warn("[shiye] 残留任务清理失败", reason));
  }, [loading]);

  if (loading) {
    return (
      <>
        <PageLoading label="正在读取本地课程库…" />
      </>
    );
  }

  const usedCategories = categories.filter((category) =>
    courses.some((course) => course.categoryId === category.id),
  );
  const uncategorizedCourses = courses.filter(
    (course) => !categories.some((category) => category.id === course.categoryId),
  );
  const activeFilter = usedCategories.some((category) => category.id === categoryFilter)
    || (categoryFilter === UNCATEGORIZED_ID && uncategorizedCourses.length > 0)
    ? categoryFilter
    : "all";
  const visibleCourses = courses.filter((course) =>
    activeFilter === "all"
    || (activeFilter === UNCATEGORIZED_ID
      ? uncategorizedCourses.some((item) => item.id === course.id)
      : course.categoryId === activeFilter),
  );
  const visibleGroups = [
    ...usedCategories.map((category) => ({
      category,
      items: visibleCourses.filter((course) => course.categoryId === category.id),
    })),
    {
      category: { id: UNCATEGORIZED_ID, name: "未分类" },
      items: visibleCourses.filter((course) => uncategorizedCourses.some((item) => item.id === course.id)),
    },
  ].filter((group) => group.items.length > 0);
  const duplicateCourse = parseNotice?.duplicateId
    ? courses.find((course) => course.id === parseNotice.duplicateId)
    : undefined;

  function courseHref(course: Course): string {
    const transcript = transcripts.find((item) => item.courseId === course.id);
    if (transcript && !transcript.confirmedAt) return `/courses/${course.id}/transcript`;
    if (!transcript && !["notes_draft", "notes_confirmed"].includes(course.status)) {
      return `/courses/${course.id}/transcript`;
    }
    return `/courses/${course.id}/notes`;
  }

  async function parseCourse(url: string): Promise<void> {
    const result = validateBilibiliLink(url, ERROR_MESSAGES);
    if (!result.ok) {
      setParseNotice({ tone: "error", text: result.message });
      return;
    }
    setChecking(true);
    setParseNotice(null);
    try {
      if (result.bvid) {
        const existing = await getCourseByBvid(result.bvid);
        if (existing) {
          setParseNotice({ tone: "error", text: ERROR_MESSAGES.COURSE_EXISTS, duplicateId: existing.id });
          return;
        }
      }
      const clientId = await ensureClientId();
      const created = await createTask({ kind: "transcribe", clientId, url: result.normalizedUrl });
      const task = await getTask(created.taskId, clientId);
      if (!task.bvid || !task.title) throw new Error("任务已创建，但课程标识或标题缺失");
      const now = new Date().toISOString();
      await saveNewCourse({
        id: created.taskId,
        taskId: created.taskId,
        bvid: task.bvid,
        title: task.title,
        ownerName: "",
        durationSec: 0,
        tagIds: [],
        source: null,
        status: "queued",
        origin: "real",
        taskStage: task.stage ?? "等待 worker",
        taskProgress: task.progress,
        createdAt: now,
        updatedAt: now,
      });
      await refresh();
      setParseNotice({
        tone: "success",
        text: "已加入队列，课程记录已保存到当前浏览器",
        extra: `任务编号 ${created.taskId} · 队列位置 ${created.queuePosition}`,
      });
    } catch (reason) {
      if (reason instanceof ApiClientError && reason.code === "DUPLICATE") {
        const bvid = typeof reason.extra?.bvid === "string" ? reason.extra.bvid : result.bvid;
        const existing = bvid ? await getCourseByBvid(bvid) : undefined;
        setParseNotice({
          tone: "error",
          text: ERROR_MESSAGES.COURSE_EXISTS,
          duplicateId: existing?.id,
          extra: existing ? undefined : reason.message,
        });
      } else {
        setParseNotice({
          tone: "error",
          text: reason instanceof Error ? reason.message : "课程解析或入队失败",
        });
      }
    } finally {
      setChecking(false);
    }
  }

  async function openDeleteCourse(course: Course): Promise<void> {
    if (deleteBusy) return;
    setDeleteTarget(course);
    setDeleteSummary(null);
    setDeleteBusy(true);
    try {
      const clientId = await ensureClientId();
      setDeleteSummary(await getCourseDeleteSummary(course, clientId));
    } catch (reason) {
      setDeleteTarget(null);
      setParseNotice({ tone: "error", text: reason instanceof Error ? reason.message : "无法读取删除清单" });
    } finally {
      setDeleteBusy(false);
    }
  }

  async function confirmDeleteCourse(): Promise<void> {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    try {
      const clientId = await ensureClientId();
      const result = await deleteCourseEverywhere(deleteTarget, clientId);
      if (result.deleted) {
        setParseNotice({
          tone: result.stage === "cleanup_pending" ? "info" : "success",
          text: result.stage === "cleanup_pending"
            ? "本地已删除；服务端任务行将自动重试清理；术语核查记录仅在该课程已删除时清理"
            : "课程及其本地笔记和转写稿已删除",
        });
        setDeleteTarget(null);
        await refresh();
        router.replace("/");
        router.refresh();
      } else {
        setDeleteTarget(null);
        setParseNotice({
          tone: "info",
          text: result.stage === "cleanup_pending"
            ? "该课程已不存在；服务端任务行将自动重试清理；术语核查记录仅在该课程已删除时清理"
            : "该课程已不存在，已刷新课程库",
        });
        await refresh();
      }
    } catch (reason) {
      const text = reason instanceof DeleteStageError && reason.stage === "sqlite"
        ? reason.unregisteredTaskIds.length > 0
          ? `有 ${reason.unregisteredTaskIds.length} 个任务未能登记清理，可稍后重试或到 /queue 排查任务状态`
          : "本地索引数据已删除，但 SQLite 清理未完成，请检查任务接口"
        : reason instanceof DeleteStageError && reason.stage === "cancel"
          ? "删除失败，本地数据未变更；任务取消未完成"
          : "删除失败，数据未变更";
      setDeleteTarget(null);
      setParseNotice({ tone: "error", text });
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <>
      <div className="page-head">
        <div className="between">
          <div>
            <h1>课程库</h1>
            <p className="sub">粘贴公开 B 站课程链接，读取字幕、转写校对、生成结构化笔记</p>
          </div>
        </div>
      </div>
      <section className="link-card" aria-labelledby="parse-title">
        <h3 id="parse-title">解析新课程</h3>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void parseCourse(courseUrl);
          }}
        >
          <div className="link-input">
            <div className="link-input-control">
              <input
                ref={courseUrlRef}
                type="url"
                name="courseUrl"
                aria-label="B 站课程链接"
                placeholder="粘贴 B 站课程链接（https://www.bilibili.com/video/BV...）"
                value={courseUrl}
                disabled={checking}
                onChange={(event) => setCourseUrl(event.target.value)}
              />
              {courseUrl && (
                <button
                  className="input-clear-button"
                  type="button"
                  aria-label="清除链接"
                  disabled={checking}
                  onClick={() => {
                    setCourseUrl("");
                    setParseNotice(null);
                    courseUrlRef.current?.focus();
                  }}
                >
                  <span aria-hidden="true">×</span>
                </button>
              )}
            </div>
            <button className="btn btn-primary" type="submit" disabled={checking}>
              {checking ? "解析并入队…" : "解析课程"}
            </button>
          </div>
          {parseNotice && (
            <div className="parse-feedback">
              <InlineMessage tone={parseNotice.tone}>{parseNotice.text}</InlineMessage>
              {parseNotice.extra && <p className="faint">{parseNotice.extra}</p>}
              {duplicateCourse && (
                <Link className="btn btn-ghost btn-sm" href={courseHref(duplicateCourse)}>
                  打开已有课程
                </Link>
              )}
            </div>
          )}
        </form>
      </section>
      {error && <InlineMessage tone="error">{error}</InlineMessage>}
      {courses.length > 0 && (
        <div className="filter-row">
          <button className={`chip${activeFilter === "all" ? " active" : ""}`} type="button" onClick={() => setCategoryFilter("all")}>
            全部
          </button>
          {usedCategories.map((category) => (
            <button className={`chip${activeFilter === category.id ? " active" : ""}`} type="button" key={category.id} onClick={() => setCategoryFilter(category.id)}>
              {category.name}
            </button>
          ))}
          {uncategorizedCourses.length > 0 && (
            <button className={`chip${activeFilter === UNCATEGORIZED_ID ? " active" : ""}`} type="button" onClick={() => setCategoryFilter(UNCATEGORIZED_ID)}>
              未分类
            </button>
          )}
          <button className="btn btn-quiet filter-manage-button" type="button" onClick={() => setDrawerOpen(true)}>
            管理分类
          </button>
        </div>
      )}
      {courses.length === 0 ? (
        <section className="card empty" aria-label="课程库空状态">
          <div className="empty-mark" aria-hidden="true" />
          <p className="empty-title">还没有课程</p>
          <p>粘贴公开视频链接后，服务端会校验时长并创建真实转写任务</p>
          <button className="btn btn-primary empty-action" type="button" onClick={() => courseUrlRef.current?.focus()}>
            解析第一门课程
          </button>
        </section>
      ) : (
        visibleGroups.map(({ category, items }) => (
          <section className="group" key={category.id}>
            <div className="group-title"><b>{category.name}</b><span className="faint">{items.length} 门课程</span></div>
            {items.map((course) => {
              const status = STATUS_META[course.status];
              const courseTags = course.tagIds.flatMap((tagId) => {
                const tag = tags.find((item) => item.id === tagId);
                return tag ? [tag] : [];
              });
              return (
                <div className="course-card" key={course.id}>
                  <Link className="course-info course-card-link" href={courseHref(course)}>
                    <div className="course-title">{course.title}</div>
                    <div className="course-meta">
                      {course.ownerName ? `UP 主：${course.ownerName}` : "UP 主与时长将在转写完成后读取"}
                      {course.ownerName ? ` · ${formatDuration(course.durationSec)}` : ""}
                      {course.source ? ` · ${SOURCE_LABELS[course.source]}` : ""}
                    </div>
                    <div className="course-tags">
                      {course.origin === "dev_seed" && <span className="tag tag-danger">自检数据</span>}
                      <span className={`tag ${status.tag}`}>{status.label}</span>
                      {courseTags.slice(0, 2).map((tag) => <span className="chip" key={tag.id}>{tag.name}</span>)}
                      {courseTags.length > 2 && <span className="faint">+{courseTags.length - 2}</span>}
                    </div>
                  </Link>
                  <div className="course-actions">
                    <button className="btn btn-danger btn-sm" type="button" onClick={(event) => { event.stopPropagation(); void openDeleteCourse(course); }}>
                      删除课程
                    </button>
                    <button className="btn btn-quiet btn-sm" type="button" onClick={(event) => { event.stopPropagation(); setMetaCourse(course); }}>
                      标签
                    </button>
                    <Link className="btn btn-ghost btn-sm" href={courseHref(course)}>打开 →</Link>
                  </div>
                </div>
              );
            })}
          </section>
        ))
      )}
      {deleteTarget && (
        <ConfirmDialog
          title={`删除课程「${deleteTarget.title}」`}
          confirmLabel="永久删除课程"
          danger
          busy={deleteBusy}
          onClose={() => setDeleteTarget(null)}
          onConfirm={() => void confirmDeleteCourse()}
        >
          <p>将删除以下本地数据，且<strong>不可恢复</strong>：</p>
          <ul>
            <li>笔记 {deleteSummary?.notes ?? "…"} 篇</li>
            <li>转写稿 {deleteSummary?.transcripts ?? "…"} 份</li>
            <li>进行中任务 {deleteSummary?.activeTasks ?? "…"} 个（先取消）</li>
          </ul>
          <p>共享分类与标签、历史任务及模型租约不会删除。该课历史导图数据也会一并删除。</p>
        </ConfirmDialog>
      )}
      <CategoryDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} />
      {metaCourse && (
        <CourseMetaEditor
          key={metaCourse.id}
          course={metaCourse}
          onClose={() => setMetaCourse(null)}
          onSaved={(message) => setParseNotice({ tone: "success", text: message })}
        />
      )}
    </>
  );
}

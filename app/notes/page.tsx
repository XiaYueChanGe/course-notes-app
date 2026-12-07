"use client";

import Link from "next/link";
import { useAppData } from "@/components/AppDataProvider";
import InlineMessage from "@/components/InlineMessage";
import PageLoading from "@/components/PageLoading";
import { SOURCE_LABELS } from "@/lib/format";

export default function NotesPage() {
  const { loading, error, courses, notes, transcripts } = useAppData();

  if (loading) {
    return (
      <>
        <PageLoading label="正在读取本地笔记列表…" />
      </>
    );
  }

  const items = notes.flatMap((note) => {
    const course = courses.find((item) => item.id === note.courseId);
    return course ? [{ course, note }] : [];
  });

  return (
    <>
      <div className="page-head">
        <h1>我的笔记</h1>
        <p className="sub">查看本地保存的结构化笔记</p>
      </div>
      {error && <InlineMessage tone="error">{error}</InlineMessage>}
      {items.length === 0 ? (
        <section className="card empty" aria-label="我的笔记空状态">
          <div className="empty-mark" aria-hidden="true" />
          <p className="empty-title">还没有笔记。</p>
          <p>确认转写稿后，可在课程笔记页创建真实 DeepSeek 生成任务</p>
          <Link className="btn btn-primary empty-action" href="/">去课程库解析</Link>
        </section>
      ) : (
        <div className="grid g2">
          {items.map(({ course, note }) => {
            const transcript = transcripts.find((item) => item.courseId === course.id);
            const noteConfirmed = Boolean(note.confirmedAt);
            const progress = transcript?.progress.total
              ? Math.min(100, Math.round((transcript.progress.done / transcript.progress.total) * 100))
              : 0;
            return (
              <Link className="card note-card" href={`/courses/${course.id}/notes`} key={course.id}>
                <div className="nc-head">
                  <h2>{course.title}</h2>
                  <span className={`tag ${noteConfirmed ? "tag-success" : "tag-warn"}`}>
                    {noteConfirmed ? "已确认" : "草稿"}
                  </span>
                </div>
                <p className="sub nc-course">{course.ownerName} · {course.title}</p>
                <div className="course-tags">
                  {course.origin === "dev_seed" && <span className="tag tag-danger">自检数据</span>}
                  {course.source && <span className="tag tag-quiet">{SOURCE_LABELS[course.source]}</span>}
                </div>
                <div className="kv"><span>章节</span><b>{note.sections.length} 个</b></div>
                <div className="kv"><span>来源</span><b>{transcript?.confirmedAt ? "转写稿已确认" : "转写稿未确认"}</b></div>
                <div className="kv"><span>状态</span><b>版本 {note.version} · {noteConfirmed ? "已确认" : "草稿预览"}</b></div>
                <div className="progress" aria-label={`转写校对进度 ${progress}%`}><i style={{ width: `${progress}%` }} /></div>
              </Link>
            );
          })}
        </div>
      )}
    </>
  );
}

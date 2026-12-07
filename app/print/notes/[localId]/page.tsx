"use client";

import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { useAppData } from "@/components/AppDataProvider";
import PageLoading from "@/components/PageLoading";
import { ERROR_MESSAGES } from "@/lib/errors";
import { formatDuration } from "@/lib/format";
import { getExportEligibility } from "@/lib/export/eligibility";

export default function PrintNotesPage() {
  return (
    <Suspense fallback={<PageLoading label="正在读取打印选项…" />}>
      <PrintNotesContent />
    </Suspense>
  );
}

function PrintNotesContent() {
  const params = useParams<{ localId: string }>();
  const searchParams = useSearchParams();
  const localId = params.localId;
  const includeTranscript = searchParams.get("transcript") === "1";
  const { loading, courses, transcripts, notes, replacementEvents } = useAppData();
  const course = courses.find((item) => item.id === localId);
  const transcript = transcripts.find((item) => item.courseId === localId);
  const note = notes.find((item) => item.courseId === localId);
  const eligibility = note ? getExportEligibility({
    note,
    transcript,
    dirty: false,
    hasPendingReplacement: replacementEvents.some((event) => event.noteId === note.courseId && event.state === "pending"),
  }) : null;
  const exportBlocked = !course || !note || !eligibility?.allowed;
  const warning = eligibility?.warning;
  const [warningAccepted, setWarningAccepted] = useState(false);
  const printTriggered = useRef(false);

  useEffect(() => {
    if (loading || !course || exportBlocked || (warning && !warningAccepted) || printTriggered.current) return;
    printTriggered.current = true;
    const timer = setTimeout(() => window.print(), 400);
    return () => clearTimeout(timer);
  }, [loading, course, exportBlocked, warning, warningAccepted]);

  if (loading) return <PageLoading label="正在准备打印笔记…" />;

  if (exportBlocked) {
    return (
      <main className="print-page">
        <p>{eligibility?.reason ? `${eligibility.reason.code}：${eligibility.reason.message}` : `${ERROR_MESSAGES.COURSE_NOT_FOUND}，或该课程尚无笔记。`}</p>
        <Link className="btn btn-primary" href={course ? `/courses/${course.id}/notes` : "/"}>返回笔记</Link>
      </main>
    );
  }
  if (warning && !warningAccepted) {
    return (
      <main className="print-page">
        <p>{warning.code}：{warning.message}</p>
        <div className="row">
          <button className="btn btn-primary" type="button" onClick={() => setWarningAccepted(true)}>基于已确认旧稿打印</button>
          <Link className="btn btn-quiet" href={`/courses/${localId}/notes`}>返回笔记</Link>
        </div>
      </main>
    );
  }

  return (
    <main className="print-page">
      <div className="print-actions">
        <span className="tag tag-quiet">使用浏览器打印 → 另存为 PDF</span>
        <button className="btn btn-primary" type="button" onClick={() => window.print()}>打印 / 另存为 PDF</button>
        <Link className="btn btn-quiet" href={`/courses/${course.id}/notes`}>返回笔记</Link>
      </div>
      <article className="print-document">
        <header>
          <p className="faint">拾页（测试版）· 网络课程笔记助手</p>
          <h1>{course.title}</h1>
          <p>UP 主：{course.ownerName}</p>
          {course.origin === "dev_seed" && <p className="print-seed">开发自检数据 · 非真实课程</p>}
        </header>
        <section>
          <h2>摘要</h2>
          <p>{note.summary}</p>
        </section>
        {note.sections.map((section) => (
          <section key={section.id} style={{ marginInlineStart: (section.level ?? 0) * 16 }}>
            <h2>{section.heading}{section.uncertain === true && <> <span className="tag tag-warn">⟨证据不足⟩</span></>}</h2>
            <p>{section.body}</p>
            {section.examples.map((example, index) => (
              <p className="print-example" key={`${section.id}-${index}`}>
                例子：{example.text} {example.refs.map((ref) => `[${formatDuration(ref.t)}]`).join(" ")}
              </p>
            ))}
          </section>
        ))}
        {note.terms.length > 0 && (
          <section>
            <h2>术语</h2>
            {note.terms.map((term) => <p key={`${term.en}-${term.zh}`}>{term.en}（{term.zh}）</p>)}
          </section>
        )}
        {includeTranscript && (
          <section className="print-transcript">
            <h2>时间戳转写稿</h2>
            {transcript ? (
              transcript.segments.map((segment) => (
                <p key={segment.i}>[{formatDuration(segment.start)}] {segment.text}</p>
              ))
            ) : (
              <p>没有可附加的时间戳转写稿。</p>
            )}
          </section>
        )}
        <footer>笔记版本 {note.version} · 使用浏览器打印 → 另存为 PDF</footer>
      </article>
    </main>
  );
}

import { openShiyeDb } from "@/lib/db/indexeddb";
import type { Course, Note, Transcript } from "@/lib/db/schema";
import { ERROR_MESSAGES } from "@/lib/errors";
import { withStateBaseDefaults } from "@/lib/db/state-base";

export const DEV_CATEGORY_ID = "00000000-0000-4000-8000-000000000001";
export const DEV_TAG_ID = "00000000-0000-4000-8000-000000000002";

export async function writeDevSeed(): Promise<string> {
  const db = await openShiyeDb();
  const existing = await db.getFromIndex("courses", "by_bvid", "BV1xx411c7mD");
  if (existing) throw new Error(ERROR_MESSAGES.COURSE_EXISTS);

  const now = new Date().toISOString();
  const courseId = crypto.randomUUID();
  const course: Course = {
    id: courseId,
    bvid: "BV1xx411c7mD",
    title: "开发自检课程 · 非真实课程内容",
    ownerName: "拾页自检（非真实 UP 主）",
    durationSec: 1518,
    categoryId: DEV_CATEGORY_ID,
    tagIds: [DEV_TAG_ID],
    source: "bilibili_subtitle",
    status: "transcript_ready",
    origin: "dev_seed",
    createdAt: now,
    updatedAt: now,
  };
  const transcript: Transcript = {
    courseId,
    source: "bilibili_subtitle",
    segments: [
      { i: 0, start: 0, end: 12, text: "自检字幕片段 1：本条内容仅用于验证本地编辑。", lowConfidence: false },
      { i: 1, start: 12, end: 30, text: "自检字幕片段 2：B 站字幕不设置低置信度。", lowConfidence: false },
      { i: 2, start: 30, end: 58, text: "自检字幕片段 3：保存后会写入 IndexedDB。", lowConfidence: false },
      { i: 3, start: 58, end: 92, text: "自检字幕片段 4：确认后可进入笔记页面。", lowConfidence: false },
      { i: 4, start: 92, end: 130, text: "自检字幕片段 5：引用链接使用本地时间戳。", lowConfidence: false },
      { i: 5, start: 130, end: 168, text: "自检字幕片段 6：全部数据可一键清除。", lowConfidence: false },
    ],
    progress: { done: 6, total: 6 },
  };
  const note: Note = {
    courseId,
    summary: "这是明确标注的开发自检摘要，用于验收本地笔记编辑与导出，不是真实课程笔记。",
    sections: [
      {
        id: "dev-section-local",
        heading: "自检章节：本地数据流程",
        body: "验证摘要、章节、例子编辑以及版本保存。",
        examples: [{ text: "自检例子：编辑后保存，导图回到草稿态。", refs: [{ t: 30, segmentIndex: 2 }] }],
      },
      {
        id: "dev-section-export",
        heading: "自检章节：导图与导出",
        body: "验证导图折叠、同步状态和 DOCX / JSON / PDF 导出。",
        examples: [{ text: "自检例子：确认笔记后，导图显示已同步。", refs: [{ t: 92, segmentIndex: 4 }] }],
      },
    ],
    terms: [{ en: "IndexedDB", zh: "浏览器本地数据库（自检术语）" }],
    version: 1,
    updatedAt: now,
  };

  const mindmap = {
    courseId,
    tree: {
      id: "dev-root",
      label: course.title,
      children: note.sections.map((section) => ({
        id: `dev-${section.id}`,
        label: section.heading,
        t: section.examples[0]?.refs[0]?.t,
        children: section.examples.map((example, index) => ({
          id: `dev-${section.id}-example-${index}`,
          label: example.text,
          t: example.refs[0]?.t,
          children: [],
        })),
      })),
    },
    builtFromNoteVersion: note.version,
    syncedAt: null,
  };
  const state = await withStateBaseDefaults({ transcript, note, mindmap, courseStatus: course.status });
  const tx = db.transaction(
    ["courses", "categories", "tags", "transcripts", "notes", "mindmaps"],
    "readwrite",
  );
  await tx.objectStore("categories").put({ id: DEV_CATEGORY_ID, name: "开发自检分类" });
  await tx.objectStore("tags").put({ id: DEV_TAG_ID, name: "开发自检标签" });
  await tx.objectStore("courses").put(course);
  await tx.objectStore("transcripts").put(state.transcript);
  await tx.objectStore("notes").put(state.note);
  if (state.mindmap) await tx.objectStore("mindmaps").put(state.mindmap);
  await tx.done;
  return courseId;
}

export async function clearDevSeed(): Promise<number> {
  const db = await openShiyeDb();
  const tx = db.transaction(
    ["courses", "categories", "tags", "transcripts", "notes", "mindmaps"],
    "readwrite",
  );
  const courses = await tx.objectStore("courses").getAll();
  const devCourses = courses.filter((course) => course.origin === "dev_seed");
  for (const course of devCourses) {
    await tx.objectStore("courses").delete(course.id);
    await tx.objectStore("transcripts").delete(course.id);
    await tx.objectStore("notes").delete(course.id);
    await tx.objectStore("mindmaps").delete(course.id);
  }
  const remaining = courses.filter((course) => course.origin !== "dev_seed");
  if (!remaining.some((course) => course.categoryId === DEV_CATEGORY_ID)) {
    await tx.objectStore("categories").delete(DEV_CATEGORY_ID);
  }
  if (!remaining.some((course) => course.tagIds.includes(DEV_TAG_ID))) {
    await tx.objectStore("tags").delete(DEV_TAG_ID);
  }
  await tx.done;
  return devCourses.length;
}

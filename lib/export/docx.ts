import {
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  TextRun,
} from "docx";
import type { Course, Note, Transcript } from "@/lib/db/schema";
import { downloadBlob, safeFilename } from "@/lib/export/download";
import { formatDuration } from "@/lib/format";

interface DocxExportOptions {
  course: Course;
  note: Note;
  transcript?: Transcript;
  includeTranscript: boolean;
}

export async function exportNoteDocx({
  course,
  note,
  transcript,
  includeTranscript,
}: DocxExportOptions): Promise<void> {
  const children: Paragraph[] = [
    new Paragraph({ text: course.title, heading: HeadingLevel.TITLE }),
    new Paragraph({ children: [new TextRun({ text: `UP 主：${course.ownerName}`, italics: true })] }),
    new Paragraph({ text: "摘要", heading: HeadingLevel.HEADING_1 }),
    new Paragraph({ text: note.summary }),
  ];

  for (const section of note.sections) {
    children.push(new Paragraph({ text: section.heading, heading: HeadingLevel.HEADING_1 }));
    if (section.body) children.push(new Paragraph({ text: section.body }));
    for (const example of section.examples) {
      const refs = example.refs.map((ref) => `[${formatDuration(ref.t)}]`).join(" ");
      children.push(
        new Paragraph({
          children: [new TextRun({ text: `例子：${example.text}${refs ? ` ${refs}` : ""}` })],
          bullet: { level: 0 },
        }),
      );
    }
  }

  if (note.terms.length > 0) {
    children.push(new Paragraph({ text: "术语", heading: HeadingLevel.HEADING_1 }));
    for (const term of note.terms) {
      children.push(new Paragraph({ text: `${term.en}（${term.zh}）`, bullet: { level: 0 } }));
    }
  }

  if (includeTranscript) {
    if (!transcript) throw new Error("没有可附加的时间戳转写稿");
    children.push(new Paragraph({ text: "时间戳转写稿", heading: HeadingLevel.HEADING_1 }));
    for (const segment of transcript.segments) {
      children.push(new Paragraph({ text: `[${formatDuration(segment.start)}] ${segment.text}` }));
    }
  }

  const document = new Document({
    creator: "拾页（测试版）",
    title: `${course.title} 笔记`,
    description: "由拾页（测试版）在浏览器本地生成",
    styles: { default: { document: { run: { font: "Microsoft YaHei", size: 24 } } } },
    sections: [{ children }],
  });
  const blob = await Packer.toBlob(document);
  downloadBlob(blob, `拾页（测试版）-${safeFilename(course.title)}-笔记.docx`);
}

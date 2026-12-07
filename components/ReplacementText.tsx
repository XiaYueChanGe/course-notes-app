import type { ReactNode } from "react";
import type { ReplacementAnnotation, ReplacementScope } from "@/lib/db/schema";

export default function ReplacementText({
  text,
  scope,
  sectionId,
  exampleIndex,
  annotations,
  noteId,
  noteVersionId,
  contentHash,
}: {
  text: string;
  scope: ReplacementScope;
  sectionId?: string;
  exampleIndex?: number;
  annotations: ReplacementAnnotation[];
  noteId: string;
  noteVersionId: number;
  contentHash: string;
}) {
  const pending = annotations
    .filter((annotation) =>
      annotation.state === "pending"
      && annotation.noteId === noteId
      && annotation.noteVersionId === noteVersionId
      && annotation.contentHash === contentHash
      && annotation.scope === scope
      && annotation.sectionId === sectionId
      && annotation.exampleIndex === exampleIndex
      && annotation.start !== undefined
      && annotation.end !== undefined)
    .sort((left, right) => (left.start ?? 0) - (right.start ?? 0));
  if (pending.length === 0) return text;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const annotation of pending) {
    const start = annotation.start ?? 0;
    const end = annotation.end ?? start;
    // 渲染校验（双保险）：负坐标/重叠标注一律跳过（不与已渲染区间重叠，避免字符重复渲染）。
    if (!(start >= 0 && start < end && end <= text.length)) continue;
    if (start < cursor) continue;
    if (text.slice(start, end) !== annotation.after) continue;
    if (start > cursor) nodes.push(text.slice(cursor, start));
    nodes.push(
      <mark className="replacement-pending" title="新词" key={annotation.id}>
        {text.slice(start, end)}
      </mark>,
    );
    cursor = end;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return <>{nodes}</>;
}

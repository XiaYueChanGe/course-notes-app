import type { CourseSource, CourseStatus } from "@/lib/db/schema";

export function formatDuration(seconds: number): string {
  const wholeSeconds = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(wholeSeconds / 60);
  const remainder = wholeSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
}

export const SOURCE_LABELS: Record<CourseSource, string> = {
  bilibili_subtitle: "B 站字幕",
  whisper: "Whisper 转写",
};

export const STATUS_META: Record<CourseStatus, { label: string; tag: string }> = {
  queued: { label: "排队中", tag: "tag-quiet" },
  processing: { label: "处理中", tag: "tag-gold" },
  failed: { label: "失败", tag: "tag-danger" },
  transcript_ready: { label: "待校对", tag: "tag-warn" },
  transcript_confirmed: { label: "转写已确认", tag: "tag-success" },
  notes_generating: { label: "笔记生成中", tag: "tag-gold" },
  notes_draft: { label: "笔记草稿", tag: "tag-warn" },
  notes_confirmed: { label: "笔记已确认", tag: "tag-success" },
  cancelled: { label: "已取消", tag: "tag-quiet" },
};

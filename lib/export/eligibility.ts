import type { Note, Transcript } from "@/lib/db/schema";

export type ExportReasonCode = "STALE" | "UNCONFIRMED" | "DRAFT_AFTER_REPLACE" | "UNSAVED";
export type ExportWarningCode = "EDITING_OLD_CONFIRMED";
export type ExportCta = "regenerate-note" | "confirm-note" | "save-note" | "export-old-confirmed";

export type ExportEligibility = {
  allowed: boolean;
  reason?: { code: ExportReasonCode; message: string; cta: Exclude<ExportCta, "export-old-confirmed"> };
  warning?: { code: ExportWarningCode; message: string; cta: "export-old-confirmed" };
};

export function getExportEligibility(input: {
  note: Note;
  transcript?: Transcript;
  dirty: boolean;
  hasPendingReplacement?: boolean;
}): ExportEligibility {
  if (input.dirty) {
    return {
      allowed: false,
      reason: { code: "UNSAVED", message: "有未保存修改，请先保存后再导出", cta: "save-note" },
    };
  }
  const noteStatus = input.note.status ?? (input.note.confirmedAt ? "confirmed" : "draft");
  // 阻断优先级固定（2026-11-27 冻结顺序，batch7r2 裁决确认）：UNSAVED → STALE（终态）→ DRAFT_AFTER_REPLACE → UNCONFIRMED。
  // STALE 是终态，必须优先于一切草稿类原因，不能归为 UNCONFIRMED（与 README、回归断言一致）。
  if (noteStatus === "stale") {
    return {
      allowed: false,
      reason: { code: "STALE", message: "笔记已过期，请先重新生成笔记", cta: "regenerate-note" },
    };
  }
  if (noteStatus !== "confirmed") {
    if (input.hasPendingReplacement) {
      return {
        allowed: false,
        reason: { code: "DRAFT_AFTER_REPLACE", message: "替换后的笔记仍为草稿，请先确认笔记后再导出", cta: "confirm-note" },
      };
    }
    return {
      allowed: false,
      reason: { code: "UNCONFIRMED", message: "笔记仍是草稿，请先确认笔记后再导出", cta: "confirm-note" },
    };
  }
  if (input.transcript?.status === "editing") {
    return {
      allowed: true,
      warning: {
        code: "EDITING_OLD_CONFIRMED",
        message: "转写稿修订尚未再次确认，本次导出基于已确认旧稿",
        cta: "export-old-confirmed",
      },
    };
  }
  return { allowed: true };
}

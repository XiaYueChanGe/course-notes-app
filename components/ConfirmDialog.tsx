"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";

export default function ConfirmDialog({
  title,
  children,
  confirmLabel = "确认",
  danger = false,
  busy = false,
  onConfirm,
  onClose,
}: {
  title: string;
  children: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="modal confirm-modal"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="modal-head"><h2 id={titleId}>{title}</h2></div>
      <div className="modal-body">{children}</div>
      <div className="modal-foot">
        <button className="btn btn-quiet" type="button" autoFocus disabled={busy} onClick={onClose}>
          取消
        </button>
        <button
          className={`btn ${danger ? "btn-danger" : "btn-primary"}`}
          type="button"
          disabled={busy}
          onClick={onConfirm}
        >
          {busy ? "处理中…" : confirmLabel}
        </button>
      </div>
    </dialog>
  );
}

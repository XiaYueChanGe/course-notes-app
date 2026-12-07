"use client";

import { useState } from "react";
import { useAppData } from "@/components/AppDataProvider";
import ConfirmDialog from "@/components/ConfirmDialog";
import InlineMessage from "@/components/InlineMessage";
import type { Note, ReplacementScope } from "@/lib/db/schema";
import { applyReplacementToCourse, previewReplacement, undoLatestReplacement } from "@/lib/notes/replace";

type Notice = { tone: "success" | "error" | "info"; text: string } | null;
const scopeLabels: Record<ReplacementScope, string> = {
  summary: "摘要",
  heading: "标题",
  body: "正文",
  example: "例子",
};

export default function TermReplacement({ note, disabled, onNotice }: {
  note: Note;
  disabled: boolean;
  onNotice: (notice: Notice) => void;
}) {
  const { replacementAnnotations, replacementEvents, refresh } = useAppData();
  const [selectedEn, setSelectedEn] = useState(note.terms[0]?.en ?? "");
  const [replacement, setReplacement] = useState(note.terms[0]?.zh ?? "");
  const [userEditingValue, setUserEditingValue] = useState(false);
  const [prevTerms, setPrevTerms] = useState(note.terms);
  const [scopes, setScopes] = useState<ReplacementScope[]>(["summary", "heading", "body", "example"]);
  const [preview, setPreview] = useState<ReturnType<typeof previewReplacement> | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // batch11r：组件内就近提示（0 命中/撤销成功/撤销失败），不再走页顶 onNotice。
  const [localNotice, setLocalNotice] = useState<Notice>(null);

  // 派生态重置（React 推荐模式）：外部 terms 变化时在渲染期同步选择状态，
  // 选中词不存在则重置为第一条；存在且用户未在输入时跟随 zh。
  if (prevTerms !== note.terms) {
    setPrevTerms(note.terms);
    const match = note.terms.find((item) => item.en === selectedEn);
    if (!match) {
      const first = note.terms[0];
      setSelectedEn(first?.en ?? "");
      setReplacement(first?.zh ?? "");
      setUserEditingValue(false);
      setPreview(null);
      // batch11r2：外部术语被删、选中词消失后，旧提示不得残留。
      setLocalNotice(null);
    } else if (!userEditingValue) {
      setReplacement(match.zh);
    }
  }
  const term = { en: selectedEn, zh: replacement };
  const pendingEvent = replacementEvents
    .filter((event) => event.noteId === note.courseId && event.state === "pending")
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
  const hasClearedEvent = replacementEvents.some((event) => event.noteId === note.courseId && event.state === "cleared");

  function selectTerm(en: string) {
    setSelectedEn(en);
    setReplacement(note.terms.find((item) => item.en === en)?.zh ?? "");
    setUserEditingValue(false);
    setPreview(null);
    setLocalNotice(null);
  }

  function toggleScope(scope: ReplacementScope) {
    setScopes((current) => current.includes(scope)
      ? current.filter((item) => item !== scope)
      : [...current, scope]);
    setPreview(null);
    setLocalNotice(null);
  }

  function validateSelection(): boolean {
    if (selectedEn && scopes.length > 0) return true;
    onNotice({ tone: "error", text: "请选择术语和至少一个核查范围" });
    return false;
  }

  // D-问题4：确认替换内部算命中；一律先弹确认框；0 命中只提示、不弹框、不写库。
  function openConfirm() {
    // batch11r2：进入先清组件内提示，旧 0 命中不得残留。
    setLocalNotice(null);
    if (!validateSelection()) return;
    const next = previewReplacement(note, term, scopes, replacementAnnotations);
    setPreview(next);
    if (next.total === 0) {
      // batch11r：0 命中就近提示在按钮附近，不走页顶。
      setLocalNotice({ tone: "info", text: "没有可替换命中" });
      return;
    }
    setConfirmOpen(true);
  }

  async function execute() {
    setBusy(true);
    try {
      const result = await applyReplacementToCourse(note.courseId, scopes, term);
      await refresh();
      setPreview(null);
      onNotice(result.total > 0
        ? { tone: "success", text: `已替换 ${result.total} 处并写入 1 条替换事件；笔记已回 draft` }
        : { tone: "info", text: result.alreadyApplied ? "同一事件已执行，未重复替换" : "没有可替换命中" });
      // batch11r2：成功/失败后组件内旧提示清空（页顶成功条不受 localNotice 干扰）。
      setLocalNotice(null);
    } catch (reason) {
      onNotice({ tone: "error", text: reason instanceof Error ? reason.message : "替换失败" });
      setLocalNotice(null);
    } finally {
      setBusy(false);
      setConfirmOpen(false);
    }
  }

  async function undo() {
    setBusy(true);
    try {
      await undoLatestReplacement(note.courseId);
      await refresh();
      setPreview(null);
      setLocalNotice({ tone: "success", text: "已撤销最近一次替换，正文已恢复；该事件不可再次撤销" });
    } catch (reason) {
      setLocalNotice({ tone: "error", text: `撤销失败：${reason instanceof Error && reason.message === "NO_PENDING_REPLACEMENT" ? "没有可撤销的替换" : reason instanceof Error ? reason.message : String(reason)}` });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="term-replacement">
      <h3>术语核查与全文替换</h3>
      <div className="field">
        <label htmlFor={`replacement-term-${note.courseId}`}>本地术语</label>
        <select id={`replacement-term-${note.courseId}`} value={selectedEn} disabled={disabled || busy} onChange={(event) => selectTerm(event.target.value)}>
          {note.terms.map((item) => <option value={item.en} key={item.en}>{item.en}</option>)}
        </select>
      </div>
      <div className="field">
        <label htmlFor={`replacement-value-${note.courseId}`}>替换为</label>
        <input
          id={`replacement-value-${note.courseId}`}
          value={replacement}
          disabled={disabled || busy}
          onFocus={() => setUserEditingValue(true)}
          onChange={(event) => {
            setUserEditingValue(true);
            setReplacement(event.target.value);
          }}
        />
      </div>
      <fieldset className="field">
        <legend>核查与替换范围</legend>
        <div className="row">
          {(["summary", "heading", "body", "example"] as ReplacementScope[]).map((scope) => (
            <label className="checkbox-row" key={scope}>
              <input type="checkbox" checked={scopes.includes(scope)} disabled={disabled || busy} onChange={() => toggleScope(scope)} />
              {scopeLabels[scope]}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="row replacement-actions">
        <button
          className="btn btn-primary btn-sm replacement-confirm"
          type="button"
          disabled={disabled || busy || !selectedEn}
          onClick={openConfirm}
        >
          确认替换
        </button>
        {pendingEvent && <button className="btn btn-ghost btn-sm" type="button" disabled={disabled || busy} onClick={() => void undo()}>撤销最近替换</button>}
      </div>
      {localNotice && <InlineMessage tone={localNotice.tone}>{localNotice.text}</InlineMessage>}
      {pendingEvent && <p className="faint">有 1 次替换待确认；新词已标红，可整批撤销</p>}
      {!pendingEvent && hasClearedEvent && <p className="faint">替换事件已清除，不能撤销</p>}
      {confirmOpen && preview && (
        <ConfirmDialog
          title="确认全文替换"
          confirmLabel="替换并回 draft"
          busy={busy}
          onClose={() => setConfirmOpen(false)}
          onConfirm={() => void execute()}
        >
          <p>
            将替换 {preview.total} 处：摘要 {preview.scopes.summary} / 标题 {preview.scopes.heading} / 正文 {preview.scopes.body} / 例子 {preview.scopes.example}。替换后笔记回 draft，pending 期可整批撤销。
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}

"use client";

import { useEffect, useRef, useState } from "react";
import type { Course, Note } from "@/lib/db/schema";
import { saveCourseTerms } from "@/lib/notes/terms";

const CUSTOM_TERMS_PREFIX = "shiye-custom-terms:";

type Notice = { tone: "success" | "error" | "info"; text: string } | null;

function customTermsKey(courseId: string): string {
  return `${CUSTOM_TERMS_PREFIX}${courseId}`;
}

function normalizeEn(value: string): string {
  return value.normalize("NFKC").toLowerCase();
}

export default function CourseTermLibrary({ course, note, disabled, disabledReason, onChanged, onNotice }: {
  course: Pick<Course, "id" | "title">;
  note: Note;
  disabled: boolean;
  disabledReason?: string;
  onChanged: () => Promise<void>;
  onNotice: (notice: Notice) => void;
}) {
  const [customEn, setCustomEn] = useState<string[]>([]);
  const [en, setEn] = useState("");
  const [zh, setZh] = useState("");
  const [busy, setBusy] = useState(false);
  const [editingEn, setEditingEn] = useState<string | null>(null);
  const [editEn, setEditEn] = useState("");
  const [editZh, setEditZh] = useState("");
  const [confirmDeleteEn, setConfirmDeleteEn] = useState<string | null>(null);
  // D59：校验/保存错误就近显示在编辑面板内（不走页面顶部 InlineMessage）。
  const [editorError, setEditorError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        const stored = JSON.parse(localStorage.getItem(customTermsKey(course.id)) ?? "[]") as unknown;
        setCustomEn(Array.isArray(stored) ? stored.filter((item): item is string => typeof item === "string") : []);
      } catch {
        setCustomEn([]);
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [course.id]);

  async function saveTerms(terms: Note["terms"], nextCustomEn: string[]) {
    setBusy(true);
    try {
      await saveCourseTerms(course.id, terms);
      localStorage.setItem(customTermsKey(course.id), JSON.stringify(nextCustomEn));
      setCustomEn(nextCustomEn);
      setEn("");
      setZh("");
      setEditingEn(null);
      setConfirmDeleteEn(null);
      await onChanged();
      // D62：成功清错放在 onChanged 之后，避免慢保存时错误先消失。
      setEditorError(null);
      onNotice({ tone: "success", text: "课程词库已保存；笔记状态、正文 hash 均未改变" });
    } catch (reason) {
      // D62：保存失败与校验失败同一通道——只显示面板内错误（failEditor 含 scroll/focus），不再叠加页顶 notice。
      failEditor(reason instanceof Error ? reason.message : "词库保存失败");
    } finally {
      setBusy(false);
    }
  }

  function failEditor(message: string) {
    setEditorError(message);
    // D59：提交失败时把编辑面板滚进视口（nearest），并聚焦第一个字段。
    requestAnimationFrame(() => {
      panelRef.current?.scrollIntoView({ block: "nearest" });
      const first = panelRef.current?.querySelector<HTMLInputElement>("#term-editor-en");
      if (first && !first.disabled) first.focus();
    });
  }

  function validate(nextEn: string, nextZh: string): string | null {
    if (!nextEn || !nextZh) return "英文术语与中文释义都不能为空";
    return null;
  }

  async function addTerm() {
    const nextEn = en.trim();
    const nextZh = zh.trim();
    const invalid = validate(nextEn, nextZh);
    if (invalid) {
      failEditor(invalid);
      return;
    }
    if (note.terms.some((term) => normalizeEn(term.en) === normalizeEn(nextEn))) {
      failEditor("该术语已在此课程词库中");
      return;
    }
    await saveTerms([...note.terms, { en: nextEn, zh: nextZh }], [...new Set([...customEn, nextEn])]);
  }

  async function removeTerm(termEn: string) {
    // 只改 terms；内置词本就不在自定义标记数组中，filter 为 no-op；status/hash/version 不受影响。
    await saveTerms(
      note.terms.filter((term) => term.en !== termEn),
      customEn.filter((item) => item !== termEn),
    );
  }

  function startEdit(term: Note["terms"][number]) {
    setEditingEn(term.en);
    setEditEn(term.en);
    setEditZh(term.zh);
    setConfirmDeleteEn(null);
    setEditorError(null);
  }

  function cancelEdit() {
    setEditingEn(null);
    setEditEn("");
    setEditZh("");
    setEditorError(null);
  }

  async function saveEdit(originalEn: string) {
    const nextEn = editEn.trim();
    const nextZh = editZh.trim();
    const invalid = validate(nextEn, nextZh);
    if (invalid) {
      failEditor(invalid);
      return;
    }
    if (note.terms.some((term) => term.en !== originalEn && normalizeEn(term.en) === normalizeEn(nextEn))) {
      failEditor("该术语已在此课程词库中");
      return;
    }
    const wasCustom = customEn.includes(originalEn);
    const nextCustomEn = wasCustom
      ? customEn.map((item) => (item === originalEn ? nextEn : item))
      : customEn;
    await saveTerms(
      note.terms.map((term) => (term.en === originalEn ? { en: nextEn, zh: nextZh } : term)),
      nextCustomEn,
    );
  }

  const blocked = disabled || busy;

  return (
    <div className="term-library">
      <h4 className="term-library-title">《{course.title}》课程词库 <small className="faint">{note.terms.length} 条</small></h4>
      {disabled && <p className="faint">词库暂不可用：{disabledReason ?? "当前状态不允许修改"}</p>}
      <p className="faint">现有术语为课程内置词库；全部词条均可增删。词库是独立元数据，保存不修改笔记状态或正文 hash。</p>
      <div className="term-library-list term-library-list-scroll">
        {note.terms.length === 0 && <p className="faint">还没有词条，可在下方添加</p>}
        {note.terms.map((term) => {
          const custom = customEn.includes(term.en);
          const confirming = confirmDeleteEn === term.en;
          return (
            <div className="row between term-library-row" key={term.en}>
              <span><b>{term.en}</b> · {term.zh} <small className="faint">{custom ? "自定义" : "内置"}</small></span>
              <span className="row term-library-ops">
                {confirming ? (
                  <>
                    <span className="faint">删除「{term.en}」？</span>
                    <button
                      className="btn btn-danger btn-sm"
                      type="button"
                      disabled={blocked}
                      onClick={() => void removeTerm(term.en)}
                    >
                      确认删除
                    </button>
                    <button className="btn btn-quiet btn-sm" type="button" disabled={blocked} onClick={() => setConfirmDeleteEn(null)}>
                      取消
                    </button>
                  </>
                ) : (
                  <>
                    <button className="btn btn-ghost btn-sm" type="button" disabled={blocked} onClick={() => startEdit(term)}>编辑</button>
                    <button
                      className="btn btn-ghost btn-sm"
                      type="button"
                      disabled={blocked}
                      onClick={() => {
                        setEditorError(null);
                        if (custom) {
                          void removeTerm(term.en);
                        } else {
                          setConfirmDeleteEn(term.en);
                          setEditingEn(null);
                        }
                      }}
                    >
                      删除
                    </button>
                  </>
                )}
              </span>
            </div>
          );
        })}
      </div>
      <div className="term-editor-panel" ref={panelRef}>
        <h4 className="term-editor-title">{editingEn ? "编辑术语" : "新增术语"}</h4>
        <p className="faint term-editor-desc">
          {editingEn ? `正在编辑：${editingEn}` : "自定义词条只写入课程词库，不影响笔记状态与正文 hash。"}
        </p>
        {editorError && (
          <p className="term-editor-error" role="alert">{editorError}</p>
        )}
        <div className="grid g2 term-editor-fields">
          <div className="field">
            <label htmlFor="term-editor-en">英文术语</label>
            <input
              id="term-editor-en"
              aria-label={editingEn ? `编辑术语 ${editingEn} 英文` : "新增英文术语"}
              value={editingEn ? editEn : en}
              disabled={blocked}
              onChange={(event) => {
                setEditorError(null);
                if (editingEn) setEditEn(event.target.value);
                else setEn(event.target.value);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="term-editor-zh">中文释义</label>
            <input
              id="term-editor-zh"
              aria-label={editingEn ? `编辑术语 ${editingEn} 中文` : "新增中文释义"}
              value={editingEn ? editZh : zh}
              disabled={blocked}
              onChange={(event) => {
                setEditorError(null);
                if (editingEn) setEditZh(event.target.value);
                else setZh(event.target.value);
              }}
            />
          </div>
        </div>
        <div className="row term-editor-actions">
          {editingEn ? (
            <>
              <button className="btn btn-primary btn-sm" type="button" disabled={blocked} onClick={() => void saveEdit(editingEn)}>
                {busy ? "保存中…" : "保存术语"}
              </button>
              <button className="btn btn-quiet btn-sm" type="button" disabled={blocked} onClick={cancelEdit}>取消编辑</button>
            </>
          ) : (
            <button className="btn btn-primary btn-sm" type="button" disabled={blocked} onClick={() => void addTerm()}>
              {busy ? "保存中…" : "添加到词库"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

"use client";

import { useEffect, useRef, useState } from "react";
import { useAppData } from "@/components/AppDataProvider";
import ConfirmDialog from "@/components/ConfirmDialog";
import InlineMessage from "@/components/InlineMessage";
import { CourseDeletedError, deleteTagAndDetach, putRecord } from "@/lib/db/indexeddb";
import type { Category, Course, Tag } from "@/lib/db/schema";

type Notice = { tone: "success" | "error"; text: string } | null;

export default function CourseMetaEditor({ course, onClose, onSaved }: {
  course: Course;
  onClose: () => void;
  onSaved?: (message: string) => void;
}) {
  const { categories, courses, tags, refresh } = useAppData();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [categoryId, setCategoryId] = useState(course.categoryId);
  const [tagIds, setTagIds] = useState<string[]>(course.tagIds);
  const [pendingCategories, setPendingCategories] = useState<Category[]>([]);
  const [pendingTags, setPendingTags] = useState<Tag[]>([]);
  const [newCategoryName, setNewCategoryName] = useState("");
  const [newTagName, setNewTagName] = useState("");
  const [notice, setNotice] = useState<Notice>(null);
  const [tagToDelete, setTagToDelete] = useState<Tag | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  const availableCategories = [...categories, ...pendingCategories];
  const availableTags = [...tags, ...pendingTags];

  function addCategory() {
    const name = newCategoryName.trim();
    if (!name) {
      setNotice({ tone: "error", text: "分类名称不能为空" });
      return;
    }
    const category = { id: crypto.randomUUID(), name };
    setPendingCategories((current) => [...current, category]);
    setCategoryId(category.id);
    setNewCategoryName("");
    setNotice(null);
  }

  function addTag() {
    const name = newTagName.trim();
    if (!name) {
      setNotice({ tone: "error", text: "标签名称不能为空" });
      return;
    }
    const tag = { id: crypto.randomUUID(), name };
    setPendingTags((current) => [...current, tag]);
    setTagIds((current) => [...new Set([...current, tag.id])]);
    setNewTagName("");
    setNotice(null);
  }

  function toggleTag(id: string) {
    setTagIds((current) =>
      current.includes(id) ? current.filter((tagId) => tagId !== id) : [...current, id],
    );
  }

  function removeTag(tag: Tag) {
    if (pendingTags.some((item) => item.id === tag.id)) {
      setPendingTags((current) => current.filter((item) => item.id !== tag.id));
    }
    setTagIds((current) => current.filter((id) => id !== tag.id));
  }

  async function deleteTag() {
    if (!tagToDelete) return;
    const tag = tagToDelete;
    setBusy(true);
    setNotice(null);
    try {
      await deleteTagAndDetach(tag.id);
      setTagIds((current) => current.filter((id) => id !== tag.id));
      setTagToDelete(null);
      await refresh();
      setNotice({ tone: "success", text: `标签「${tag.name}」已删除，并已解绑相关课程` });
    } catch (reason) {
      setTagToDelete(null);
      setNotice({
        tone: "error",
        text: reason instanceof Error ? reason.message : "标签删除失败",
      });
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!categoryId) {
      setNotice({ tone: "error", text: "主专业不能为空，请选择一个分类" });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      for (const category of pendingCategories) await putRecord("categories", category);
      for (const tag of pendingTags) await putRecord("tags", tag);
      await putRecord("courses", {
        ...course,
        categoryId,
        tagIds,
        updatedAt: new Date().toISOString(),
      });
      await refresh();
      onSaved?.("主专业与标签已保存");
      onClose();
      setPendingCategories([]);
      setPendingTags([]);
    } catch (reason) {
      if (reason instanceof CourseDeletedError) {
        console.warn(reason.message);
        await refresh();
        return;
      }
      setNotice({
        tone: "error",
        text: reason instanceof Error ? reason.message : "课程分类与标签保存失败",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <dialog
        ref={dialogRef}
        className="modal course-meta-modal"
        aria-labelledby="course-meta-title"
        onCancel={(event) => {
          event.preventDefault();
          if (!busy) onClose();
        }}
      >
        <div className="modal-head">
          <h2 id="course-meta-title">分类与标签</h2>
          <p className="sub">{course.title}</p>
        </div>
        <div className="modal-body">
          {notice && <InlineMessage tone={notice.tone}>{notice.text}</InlineMessage>}
          <fieldset className="field meta-fieldset">
            <legend>主专业（单选，必选）</legend>
            {availableCategories.map((category) => (
              <label className="meta-radio" key={category.id}>
                <input
                  type="radio"
                  name={`course-category-${course.id}`}
                  value={category.id}
                  checked={categoryId === category.id}
                  onChange={() => setCategoryId(category.id)}
                />
                {category.name}
              </label>
            ))}
          </fieldset>
          <div className="field">
            <label htmlFor={`new-category-${course.id}`}>新建主专业分类</label>
            <div className="row">
              <input
                id={`new-category-${course.id}`}
                type="text"
                value={newCategoryName}
                onChange={(event) => setNewCategoryName(event.target.value)}
              />
              <button className="btn btn-ghost btn-sm" type="button" disabled={busy} onClick={addCategory}>
                新建并选中
              </button>
            </div>
            <p className="faint">新建内容仅在点击保存后写入本地库；取消不会写入。</p>
          </div>
          <fieldset className="field meta-fieldset">
            <legend>标签（可多选）</legend>
            <div className="meta-tag-list">
              {availableTags.length === 0 && <p className="faint">还没有标签，可在下方新建</p>}
              {availableTags.map((tag) => {
                const selected = tagIds.includes(tag.id);
                const pending = pendingTags.some((item) => item.id === tag.id);
                return (
                  <div className="meta-tag-row" key={tag.id}>
                    <button
                      className={`chip${selected ? " active" : ""}`}
                      type="button"
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => toggleTag(tag.id)}
                    >
                      {tag.name}
                    </button>
                    <button
                      className="tag-remove"
                      type="button"
                      aria-label={`取消标签「${tag.name}」`}
                      disabled={busy}
                      onClick={(event) => {
                        event.stopPropagation();
                        removeTag(tag);
                      }}
                    >
                      ×
                    </button>
                    {pending ? (
                      <span className="tag tag-quiet">待保存</span>
                    ) : (
                      <button
                        className="btn btn-danger btn-sm"
                        type="button"
                        disabled={busy}
                        onClick={() => setTagToDelete(tag)}
                      >
                        删除
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </fieldset>
          <div className="field">
            <label htmlFor={`new-tag-${course.id}`}>新建标签</label>
            <div className="row">
              <input
                id={`new-tag-${course.id}`}
                type="text"
                value={newTagName}
                onChange={(event) => setNewTagName(event.target.value)}
              />
              <button className="btn btn-ghost btn-sm" type="button" disabled={busy} onClick={addTag}>
                新建并选中
              </button>
            </div>
          </div>
        </div>
        <div className="modal-foot">
          <button className="btn btn-quiet" type="button" autoFocus disabled={busy} onClick={onClose}>
            取消
          </button>
          <button className="btn btn-primary" type="button" disabled={busy} onClick={() => void save()}>
            {busy ? "保存中…" : "保存"}
          </button>
        </div>
      </dialog>
      {tagToDelete && (
        <ConfirmDialog
          title="删除标签"
          confirmLabel="删除"
          danger
          busy={busy}
          onClose={() => setTagToDelete(null)}
          onConfirm={() => void deleteTag()}
        >
          <p>
            删除标签「{tagToDelete.name}」？会从所有 {courses.filter((item) => item.tagIds.includes(tagToDelete.id)).length} 门课程解绑。
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}

"use client";

import { useState } from "react";
import InlineMessage from "@/components/InlineMessage";
import { useAppData } from "@/components/AppDataProvider";
import {
  deleteCategory,
  deleteTagAndDetach,
  mergeCategories,
  putRecord,
} from "@/lib/db/indexeddb";
import { ERROR_MESSAGES } from "@/lib/errors";

type Notice = { tone: "success" | "error"; text: string } | null;

export default function CategoryDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { courses, categories, tags, refresh } = useAppData();
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  async function run(action: () => Promise<string>) {
    setBusy(true);
    setNotice(null);
    try {
      const text = await action();
      await refresh();
      setNotice({ tone: "success", text });
    } catch (reason) {
      setNotice({
        tone: "error",
        text: reason instanceof Error ? reason.message : "本地数据操作失败",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button className="overlay open" type="button" aria-label="关闭分类管理" onClick={onClose} />
      <aside className="drawer open" aria-label="分类管理">
        <div className="drawer-head">
          <div className="between">
            <h2>分类管理</h2>
            <button className="btn btn-quiet btn-sm" type="button" onClick={onClose}>
              关闭
            </button>
          </div>
          <p className="sub">列出全部分类；合并会迁移该分类下的全部课程，未使用分类仍可重命名或删除</p>
        </div>
        <div className="drawer-body">
          {notice && <InlineMessage tone={notice.tone}>{notice.text}</InlineMessage>}
          <h3>专业分类</h3>
          {categories.length === 0 && <p className="sub">暂无分类</p>}
          {categories.map((category) => {
            const count = courses.filter((course) => course.categoryId === category.id).length;
            return (
              <div className="category-editor" key={category.id}>
                <div className="between">
                  <b>{category.name}</b>
                  {count === 0
                    ? <span className="tag tag-quiet">未使用</span>
                    : <span className="faint">{count} 门课程</span>}
                </div>
                <form
                  className="row"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const form = new FormData(event.currentTarget);
                    const name = String(form.get("name") ?? "").trim();
                    if (!name) {
                      setNotice({ tone: "error", text: "分类名称不能为空" });
                      return;
                    }
                    void run(async () => {
                      await putRecord("categories", { ...category, name });
                      return `已重命名为「${name}」`;
                    });
                  }}
                >
                  <input type="text" name="name" defaultValue={category.name} aria-label="分类名称" />
                  <button className="btn btn-ghost btn-sm" type="submit" disabled={busy}>
                    重命名
                  </button>
                </form>
                <div className="row">
                  <select aria-label={`合并 ${category.name} 到目标分类`} defaultValue="">
                    <option value="" disabled>
                      选择合并目标
                    </option>
                    {categories
                      .filter((target) => target.id !== category.id)
                      .map((target) => (
                        <option value={target.id} key={target.id}>
                          {target.name}
                        </option>
                      ))}
                  </select>
                  <button
                    className="btn btn-quiet btn-sm"
                    type="button"
                    disabled={busy}
                    onClick={(event) => {
                      const select = event.currentTarget.previousElementSibling;
                      if (!(select instanceof HTMLSelectElement) || !select.value) {
                        setNotice({ tone: "error", text: "请选择合并目标分类" });
                        return;
                      }
                      const targetId = select.value;
                      if (targetId === category.id) {
                        setNotice({ tone: "error", text: ERROR_MESSAGES.CATEGORY_SAME_MERGE });
                        return;
                      }
                      void run(async () => {
                        const merged = await mergeCategories(category.id, targetId);
                        return `已迁移 ${merged} 门课程，并删除源分类`;
                      });
                    }}
                  >
                    合并
                  </button>
                  <button
                    className="btn btn-danger btn-sm"
                    type="button"
                    disabled={busy || count > 0}
                    title={count > 0 ? `有 ${count} 门课程，先合并或迁移` : "删除未使用分类"}
                    onClick={() =>
                      void run(async () => {
                        await deleteCategory(category.id);
                        return "分类已删除";
                      })
                    }
                  >
                    删除
                  </button>
                </div>
                {count > 0 && <p className="faint">有 {count} 门课程，先合并或迁移</p>}
              </div>
            );
          })}
          <form
            className="row drawer-new-row"
            onSubmit={(event) => {
              event.preventDefault();
              const formElement = event.currentTarget;
              const name = String(new FormData(formElement).get("name") ?? "").trim();
              if (!name) {
                setNotice({ tone: "error", text: "分类名称不能为空" });
                return;
              }
              void run(async () => {
                await putRecord("categories", { id: crypto.randomUUID(), name });
                formElement.reset();
                return `分类「${name}」已新增，有课程使用后才会显示在筛选中`;
              });
            }}
          >
            <input type="text" name="name" placeholder="新增专业分类" aria-label="新增分类名称" />
            <button className="btn btn-ghost btn-sm" type="submit" disabled={busy}>
              新增分类
            </button>
          </form>
          <div className="drawer-tags">
            <h3>标签</h3>
            <div className="row tag-list">
              {tags.map((tag) => (
                <span className="tag tag-quiet" key={tag.id}>
                  {tag.name}
                  <button
                    type="button"
                    className="tag-remove"
                    aria-label={`删除标签 ${tag.name}`}
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await deleteTagAndDetach(tag.id);
                        return `标签「${tag.name}」已删除，并已解绑相关课程`;
                      })
                    }
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
            <form
              className="row"
              onSubmit={(event) => {
                event.preventDefault();
                const formElement = event.currentTarget;
                const name = String(new FormData(formElement).get("tagName") ?? "").trim();
                if (!name) {
                  setNotice({ tone: "error", text: "标签名称不能为空" });
                  return;
                }
                void run(async () => {
                  await putRecord("tags", { id: crypto.randomUUID(), name });
                  formElement.reset();
                  return `标签「${name}」已新增`;
                });
              }}
            >
              <input type="text" name="tagName" placeholder="新增标签" aria-label="新增标签名称" />
              <button className="btn btn-quiet btn-sm" type="submit" disabled={busy}>
                添加标签
              </button>
            </form>
          </div>
        </div>
        <div className="drawer-foot">
          <button className="btn btn-primary" type="button" onClick={onClose}>
            完成
          </button>
        </div>
      </aside>
    </>
  );
}

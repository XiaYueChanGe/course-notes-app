"use client";

import Link from "next/link";
import { useState } from "react";
import { useAppData } from "@/components/AppDataProvider";
import InlineMessage from "@/components/InlineMessage";
import PageLoading from "@/components/PageLoading";
import { clearDevSeed, writeDevSeed } from "@/lib/dev-seed";

type Notice = { tone: "success" | "error"; text: string } | null;

export default function DevSeedClient() {
  const { loading, courses, refresh } = useAppData();
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);

  async function run(action: "write" | "clear") {
    setBusy(true);
    try {
      if (action === "write") {
        const id = await writeDevSeed();
        await refresh();
        setNotice({ tone: "success", text: `已写入 1 门自检课程，localId：${id}` });
      } else {
        const count = await clearDevSeed();
        await refresh();
        setNotice({ tone: "success", text: `已清除 ${count} 门自检课程及其关联数据` });
      }
    } catch (reason) {
      setNotice({ tone: "error", text: reason instanceof Error ? reason.message : "自检数据操作失败" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="dev-banner">开发自检数据 · 非真实课程 · 仅用于本地验收，可一键清除</div>
      <div className="dev-seed-page">
        <div className="page-head">
          <h1>开发自检数据</h1>
          <p className="sub">当前自检课程：{courses.filter((course) => course.origin === "dev_seed").length} 门</p>
        </div>
        {loading ? <PageLoading label="正在读取自检数据状态…" /> : (
          <section className="card">
            <div className="row">
              <button className="btn btn-primary" type="button" disabled={busy} onClick={() => void run("write")}>
                写入一组自检数据
              </button>
              <button className="btn btn-danger" type="button" disabled={busy} onClick={() => void run("clear")}>
                清除全部自检数据
              </button>
              <Link className="btn btn-quiet" href="/">返回课程库</Link>
            </div>
            <p className="sub dev-seed-description">包含 1 门 B 站字幕课程、6 段转写、0 段低置信度，以及明确标注的草稿笔记。</p>
          </section>
        )}
        {notice && <InlineMessage tone={notice.tone}>{notice.text}</InlineMessage>}
      </div>
    </>
  );
}

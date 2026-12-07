// D-问题3（batch11）：一次性清理无效 pending 标注。
// 用法：node scripts/repair-replacement-annotations.mjs [--dry-run] [--cdp=http://127.0.0.1:9222] [--origin=http://127.0.0.1:3000]
// 逻辑：只读扫描 replacementAnnotations 中 state==="pending" 的记录，定位到对应笔记字段文本，
//       校验 text.slice(start,end) === after（pending 指向新词）；不匹配者置 state="invalidated"
//       （schema 枚举已含 invalidated，旧值可读；不改任何笔记正文）。幂等：重复运行置无效数为 0。

import assert from "node:assert/strict";

const cdpArg = process.argv.find((arg) => arg.startsWith("--cdp="));
const cdp = cdpArg ? cdpArg.slice("--cdp=".length) : "http://127.0.0.1:9222";
const originArg = process.argv.find((arg) => arg.startsWith("--origin="));
const origin = originArg ? originArg.slice("--origin=".length) : "http://127.0.0.1:3000";
const dryRun = process.argv.includes("--dry-run");

const pages = await fetch(`${cdp}/json/list`).then((response) => response.json());
const page = pages.find((item) => item.type === "page" && item.url.startsWith(origin));
if (!page) throw new Error(`找不到 ${origin} 页面（请在已授权测试 profile 打开应用后运行）`);
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
let nextId = 0;
const pending = new Map();
socket.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (!message.id || !pending.has(message.id)) return;
  const handlers = pending.get(message.id);
  pending.delete(message.id);
  if (message.error) handlers.reject(new Error(message.error.message));
  else handlers.resolve(message.result);
};
function call(method, params = {}) {
  return new Promise((resolve, reject) => {
    pending.set(++nextId, { resolve, reject });
    socket.send(JSON.stringify({ id: nextId, method, params }));
  });
}
async function evaluate(expression) {
  const result = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}

const script = `(() => {
  return (async () => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open("shiye-course-notes"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const getAll = (store) => new Promise((res, rej) => { const g = db.transaction(store, "readonly").objectStore(store).getAll(); g.onsuccess = () => res(g.result); g.onerror = () => rej(g.error); });
    const annotations = await getAll("replacementAnnotations");
    const notes = new Map((await getAll("notes")).map((note) => [note.courseId, note]));
    const pending = annotations.filter((annotation) => annotation.state === "pending");
    const invalid = [];
    for (const annotation of pending) {
      const note = notes.get(annotation.noteId);
      if (!note) { invalid.push({ annotation, reason: "笔记不存在" }); continue; }
      let text = null;
      if (annotation.scope === "summary") text = note.summary;
      else {
        const section = note.sections.find((item) => item.id === annotation.sectionId);
        if (annotation.scope === "heading") text = section?.heading;
        else if (annotation.scope === "body") text = section?.body;
        else if (annotation.scope === "example") text = section?.examples?.[annotation.exampleIndex]?.text;
      }
      const start = annotation.start;
      const end = annotation.end;
      if (typeof text !== "string" || typeof start !== "number" || typeof end !== "number" || !(start < end) || end > text.length) {
        invalid.push({ annotation, reason: "区间非法或字段不存在" });
        continue;
      }
      const sliced = text.slice(start, end);
      if (sliced !== annotation.after) {
        invalid.push({ annotation, reason: "slice 与 after 不符", sliced: sliced.slice(0, 40), after: annotation.after?.slice(0, 40), before: annotation.before?.slice(0, 40) });
      }
    }
    if (!${dryRun ? "true" : "false"} && invalid.length > 0) {
      const tx = db.transaction(["replacementAnnotations"], "readwrite");
      for (const { annotation } of invalid) {
        tx.objectStore("replacementAnnotations").put({ ...annotation, state: "invalidated" });
      }
      await tx.done;
    }
    return {
      scannedPending: pending.length,
      valid: pending.length - invalid.length,
      invalidated: invalid.length,
      dryRun: ${dryRun ? "true" : "false"},
      details: invalid.map((item) => ({
        id: item.annotation.id,
        noteId: item.annotation.noteId,
        scope: item.annotation.scope,
        sectionId: item.annotation.sectionId,
        exampleIndex: item.annotation.exampleIndex,
        start: item.annotation.start,
        end: item.annotation.end,
        reason: item.reason,
        sliced: item.sliced,
        after: item.after,
        before: item.before,
      })),
    };
  })();
})()`;

const result = await evaluate(script);
console.log(JSON.stringify(result, null, 2));
assert.ok(result, "无返回结果");
if (result.dryRun) console.log("（dry-run：未写库）");
socket.close();
process.exit(0);

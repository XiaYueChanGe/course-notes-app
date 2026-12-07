import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";

const DATABASE_NAME = "shiye-course-notes";
const args = Object.fromEntries(process.argv.slice(2).map((argument) => {
  const [key, value = "true"] = argument.replace(/^--/, "").split("=");
  return [key, value];
}));
const action = args.action ?? "inspect";
const target = args.target ?? "copy";
const origin = args.origin;
const cdp = args.cdp ?? "http://127.0.0.1:9222";
const stopAfter = args["stop-after"] ?? "complete";

if (!origin) throw new Error("必须显式提供 --origin，例如 http://127.0.0.1:3001");
if (!["copy", "production"].includes(target)) throw new Error("--target 只支持 copy 或 production");
if (!["backup", "migrate", "rollback", "inspect", "fingerprint", "fixture", "recover-editing"].includes(action)) throw new Error("未知 --action");
if (action === "fixture" && target !== "copy") throw new Error("fixture 只能用于 copy 库");
if (action === "recover-editing" && target === "production" && args.confirm !== "YES") {
  throw new Error("生产 legacy editing 记录必须人工确认后执行；确认后追加 --confirm=YES");
}
for (const value of [origin, cdp]) {
  const hostname = new URL(value).hostname;
  if (!["127.0.0.1", "localhost", "::1"].includes(hostname)) throw new Error("origin/cdp 仅允许本机地址");
}
if (["backup", "migrate", "rollback"].includes(action) && !args.backup) {
  throw new Error(`${action} 需要 --backup=<JSON 文件路径>`);
}

const pageUrl = new URL("/api/health", origin).toString();
const pages = await fetch(`${cdp}/json/list`).then((response) => response.json());
let page = pages.find((item) => item.type === "page" && item.url === pageUrl);
if (!page) {
  page = await fetch(`${cdp}/json/new?${encodeURIComponent(pageUrl)}`, { method: "PUT" }).then((response) => response.json());
}
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.onopen = resolve;
  socket.onerror = reject;
});
let nextId = 0;
const pending = new Map();
socket.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (!message.id) return;
  const handlers = pending.get(message.id);
  pending.delete(message.id);
  if (!handlers) return;
  if (message.error) handlers.reject(new Error(message.error.message));
  else handlers.resolve(message.result);
};
function cdpCall(method, params = {}) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

const entry = action === "fixture" ? "state-v2-fixture.mjs" : "state-v2.mjs";
const globalName = action === "fixture" ? "StateV2Fixture" : "StateV2";
const bundle = await build({
  entryPoints: [path.join("scripts", "migrations", entry)],
  bundle: true,
  format: "iife",
  globalName,
  platform: "browser",
  target: "es2022",
  write: false,
});
const source = bundle.outputFiles[0].text;
await cdpCall("Runtime.evaluate", { expression: source });
const backup = args.backup && action !== "backup"
  ? JSON.parse(await readFile(args.backup, "utf8"))
  : undefined;
const expressions = {
  backup: "createStateBackup()",
  migrate: `migrateStateBase({backup:${JSON.stringify(backup)},stopAfter:${JSON.stringify(stopAfter)}})`,
  rollback: `restoreStateBackup(${JSON.stringify(backup)})`,
  inspect: "inspectStateBase()",
  fingerprint: "stateFingerprint()",
  "recover-editing": "discardLegacyEditingWithoutDraft()",
  fixture: "installLegacyFixture()",
};
const evaluation = await cdpCall("Runtime.evaluate", {
  expression: `${globalName}.${expressions[action]}`,
  awaitPromise: true,
  returnByValue: true,
});
socket.close();
if (evaluation.exceptionDetails) {
  throw new Error(evaluation.exceptionDetails.exception?.description ?? evaluation.exceptionDetails.text);
}
const result = evaluation.result.value;
if (action === "backup") {
  await writeFile(args.backup, `${JSON.stringify(result, null, 2)}\n`, "utf8");
}
console.log(JSON.stringify({
  action,
  target,
  origin,
  database: DATABASE_NAME,
  backup: args.backup ?? null,
  result: action === "backup" ? { saved: true } : result,
}, null, 2));

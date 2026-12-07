// D52：只读定位 DB 中 +2 任务（failed 17→19、events 112→118 的新增），不修改、不清理。
// 复制 data/app.db(+wal+shm) 到临时目录后以 readonly 打开副本。
// 注意：若复制时服务仍在运行，db+wal+shm 的文件级副本可能是非事务快照
//（WAL 可能含未 checkpoint 的写；三文件同刻复制通常可读，但不保证与源库某一事务完全一致）。
// 本脚本仅用于定位排查，不作为权威计数依据；权威计数请对运行中库只读查询或停止服务后复制。
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const copyDir = mkdtempSync(path.join(tmpdir(), "shiye-batch9r-inspect-"));
for (const suffix of ["", "-wal", "-shm"]) {
  copyFileSync(path.join("data", `app.db${suffix}`), path.join(copyDir, `app.db${suffix}`));
}
const db = new Database(path.join(copyDir, "app.db"), { readonly: true });

const tasks = db.prepare("SELECT id, kind, status, error_code, error_message, created_at, finished_at, client_id, worker_instance FROM tasks ORDER BY created_at").all();
console.log(`tasks 总数=${tasks.length}`);
for (const task of tasks) {
  console.log(JSON.stringify({
    id: task.id, kind: task.kind, status: task.status, error_code: task.error_code,
    error_message: task.error_message ? String(task.error_message).slice(0, 120) : null,
    created_at: task.created_at, finished_at: task.finished_at,
    client_id: String(task.client_id).slice(0, 12) + "…",
    worker_instance: task.worker_instance ? String(task.worker_instance).slice(0, 8) + "…" : null,
  }));
}
const events = db.prepare("SELECT id, task_id, at, status, substr(message, 1, 80) AS message FROM task_events ORDER BY id").all();
console.log(`\ntask_events 总数=${events.length}`);
// 新增 2 任务 = created_at 在 2026-12-01T03:0x（batch9 验证窗口）的 failed notes 任务
const since = "2026-12-01T02:00";
const fresh = tasks.filter((task) => task.created_at >= since);
console.log(`\n=== 新增窗口（>=${since} UTC）任务 ${fresh.length} 个 ===`);
for (const task of fresh) {
  console.log(JSON.stringify(task, (key, value) => key === "error_message" && value ? String(value).slice(0, 120) : value));
  const related = events.filter((event) => event.task_id === task.id);
  for (const event of related) {
    console.log(`  event#${event.id} ${event.at} [${event.status}] ${event.message}`);
  }
}
db.close();
rmSync(copyDir, { recursive: true, force: true });
console.log("\n[done] 副本已删除；源库未改动。");

import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { ensureModelLeaseSchema } from "@/server/model-lease-schema";
import { ensureTermCheckSchema } from "@/server/term-check-schema";

export const DB_DRIVER = "better-sqlite3" as const;

function dataDirectory(): string {
  if (process.env.SHIYE_STARTUP_TEST !== "1") return path.join(process.cwd(), "data");
  const testRoot = process.env.SHIYE_STARTUP_TEST_ROOT;
  const configured = process.env.SHIYE_DATA_DIR;
  if (!testRoot || !path.isAbsolute(testRoot) || !configured || !path.isAbsolute(configured)) {
    throw new Error("隔离启动测试必须提供绝对路径 SHIYE_STARTUP_TEST_ROOT 与 SHIYE_DATA_DIR");
  }
  const root = path.resolve(testRoot);
  const data = path.resolve(configured);
  const projectRelative = path.relative(process.cwd(), root);
  if (!projectRelative || (!projectRelative.startsWith("..") && !path.isAbsolute(projectRelative))) {
    throw new Error("隔离测试根目录必须位于项目目录之外");
  }
  const dataRelative = path.relative(root, data);
  if (!dataRelative || dataRelative.startsWith("..") || path.isAbsolute(dataRelative)) {
    throw new Error("SHIYE_DATA_DIR 必须是隔离测试根目录的子目录");
  }
  return data;
}

export const DATA_DIR = dataDirectory();
export const TMP_DIR = path.join(DATA_DIR, "tmp");

export interface TaskRow {
  id: string;
  kind: "transcribe" | "notes";
  client_id: string;
  bvid: string | null;
  url: string | null;
  title: string | null;
  duration_sec: number | null;
  status: "queued" | "processing" | "done" | "failed" | "cancelled";
  stage: string | null;
  progress: number;
  source: "bilibili_subtitle" | "whisper" | null;
  error_code: string | null;
  error_message: string | null;
  payload_json: string | null;
  payload_expires_at: string | null;
  attempts: number;
  cancel_requested: number;
  worker_instance: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  heartbeat_at: string | null;
  finished_at: string | null;
}

const globalForDb = globalThis as unknown as { shiyeDatabase?: Database.Database };

function ensureTextColumn(db: Database.Database, table: "tasks" | "worker_state", column: "worker_instance" | "instance_id"): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((item) => item.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
  }
}

export function ensureTaskSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('transcribe', 'notes')),
      client_id TEXT NOT NULL,
      bvid TEXT,
      url TEXT,
      title TEXT,
      duration_sec INTEGER,
      status TEXT NOT NULL CHECK(status IN ('queued', 'processing', 'done', 'failed', 'cancelled')),
      stage TEXT,
      progress INTEGER DEFAULT 0,
      source TEXT,
      error_code TEXT,
      error_message TEXT,
      payload_json TEXT,
      payload_expires_at TEXT,
      attempts INTEGER DEFAULT 0,
      cancel_requested INTEGER DEFAULT 0,
      worker_instance TEXT,
      created_at TEXT,
      updated_at TEXT,
      started_at TEXT,
      heartbeat_at TEXT,
      finished_at TEXT
    );
    CREATE TABLE IF NOT EXISTS task_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT,
      at TEXT,
      status TEXT,
      message TEXT
    );
    CREATE TABLE IF NOT EXISTS client_usage (
      client_id TEXT,
      day TEXT,
      count INTEGER,
      PRIMARY KEY(client_id, day)
    );
    CREATE TABLE IF NOT EXISTS worker_state (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      heartbeat_at TEXT,
      current_task_id TEXT,
      instance_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_status_created
      ON tasks(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_tasks_client_created
      ON tasks(client_id, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_active_transcribe
      ON tasks(client_id, bvid)
      WHERE kind = 'transcribe' AND status IN ('queued', 'processing', 'done');
  `);
}

function initialize(): Database.Database {
  mkdirSync(DATA_DIR, { recursive: true });
  const db = new Database(path.join(DATA_DIR, "app.db"));
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 10000");
  db.pragma("foreign_keys = ON");
  ensureTaskSchema(db);
  ensureTextColumn(db, "tasks", "worker_instance");
  ensureTextColumn(db, "worker_state", "instance_id");
  ensureModelLeaseSchema(db);
  ensureTermCheckSchema(db);
  return db;
}

export function getDb(): Database.Database {
  globalForDb.shiyeDatabase ??= initialize();
  return globalForDb.shiyeDatabase;
}

export function insertTaskEvent(
  db: Database.Database,
  taskId: string,
  status: string,
  message: string,
): void {
  db.prepare(
    "INSERT INTO task_events(task_id, at, status, message) VALUES (?, ?, ?, ?)",
  ).run(taskId, new Date().toISOString(), status, message);
}

export function recordTaskEvent(taskId: string, status: string, message: string): void {
  const db = getDb();
  db.transaction(() => insertTaskEvent(db, taskId, status, message))();
}

export function getTaskRow(id: string): TaskRow | undefined {
  return getDb().prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
}

export function getWorkerState(): { heartbeat_at: string | null; current_task_id: string | null; instance_id: string | null } {
  const db = getDb();
  const row = db.prepare("SELECT heartbeat_at, current_task_id, instance_id FROM worker_state WHERE id = 1").get() as
    | { heartbeat_at: string | null; current_task_id: string | null; instance_id: string | null }
    | undefined;
  return row ?? { heartbeat_at: null, current_task_id: null, instance_id: null };
}

import type Database from "better-sqlite3";

export function ensureTermCheckSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS term_check_requests (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      note_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('waiting_consent', 'running', 'timeout', 'canceled', 'failed', 'done')),
      term_json TEXT NOT NULL,
      scope_json TEXT NOT NULL,
      hit_count INTEGER NOT NULL,
      char_count INTEGER NOT NULL,
      model TEXT,
      payload_json TEXT,
      result_json TEXT,
      error_code TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_term_check_note ON term_check_requests(note_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_term_check_active_client_note
      ON term_check_requests(client_id, note_id)
      WHERE status IN ('waiting_consent', 'running');
    CREATE UNIQUE INDEX IF NOT EXISTS idx_term_check_single_active
      ON term_check_requests((1))
      WHERE status IN ('waiting_consent', 'running');
    CREATE INDEX IF NOT EXISTS idx_term_check_expiry ON term_check_requests(expires_at);
  `);
}

import type Database from "better-sqlite3";

export function ensureModelLeaseSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_leases (
      id TEXT PRIMARY KEY,
      channel TEXT NOT NULL CHECK(channel IN ('queue', 'interactive')),
      owner_id TEXT NOT NULL,
      acquired_at TEXT NOT NULL,
      heartbeat_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_model_leases_expiry ON model_leases(expires_at);
  `);
}

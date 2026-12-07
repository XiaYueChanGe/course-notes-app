import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { getDb } from "@/server/db";
import { ensureModelLeaseSchema } from "@/server/model-lease-schema";
import { ApiError } from "@/server/errors";

type Channel = "queue" | "interactive";
type Lease = { id: string; heartbeatAt: string };

function acquireLease(db: Database.Database, channel: Channel, ownerId: string): Lease | null {
  return db.transaction(() => {
    const now = new Date();
    db.prepare("DELETE FROM model_leases WHERE expires_at <= ?").run(now.toISOString());
    const total = db.prepare("SELECT COUNT(*) AS count FROM model_leases").get() as { count: number };
    if (total.count >= 4) return null;
    if (channel === "interactive") {
      const interactive = db.prepare("SELECT COUNT(*) AS count FROM model_leases WHERE channel = 'interactive'").get() as { count: number };
      if (interactive.count >= 1) return null;
    }
    const id = randomUUID();
    const heartbeatAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + 30_000).toISOString();
    db.prepare(
      "INSERT INTO model_leases(id, channel, owner_id, acquired_at, heartbeat_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(id, channel, ownerId, heartbeatAt, heartbeatAt, expiresAt);
    return { id, heartbeatAt };
  })();
}

export async function withModelLease<T>(channel: Channel, ownerId: string, operation: () => Promise<T>): Promise<T> {
  const db = getDb();
  ensureModelLeaseSchema(db);
  const lease = acquireLease(db, channel, ownerId);
  if (!lease) throw new ApiError("MODEL_BUSY", 429);
  const heartbeat = setInterval(() => {
    const expiresAt = new Date(Date.now() + 30_000).toISOString();
    db.prepare("UPDATE model_leases SET heartbeat_at = ?, expires_at = ? WHERE id = ?")
      .run(new Date().toISOString(), expiresAt, lease.id);
  }, 10_000);
  heartbeat.unref();
  try {
    return await operation();
  } finally {
    clearInterval(heartbeat);
    db.prepare("DELETE FROM model_leases WHERE id = ?").run(lease.id);
  }
}

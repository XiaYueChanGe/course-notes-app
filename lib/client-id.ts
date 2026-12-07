import { openShiyeDb } from "@/lib/db/indexeddb";

export async function ensureClientId(): Promise<string> {
  const db = await openShiyeDb();
  const existing = await db.get("meta", "clientId");
  if (existing && typeof existing.value === "string") return existing.value;

  const clientId = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.put("meta", { key: "clientId", value: clientId, updatedAt: now });
  const schemaVersion = await db.get("meta", "schemaVersion");
  if (!schemaVersion) {
    await db.put("meta", { key: "schemaVersion", value: 1, updatedAt: now });
  }
  return clientId;
}

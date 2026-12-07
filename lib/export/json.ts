import { markLastExportAt, readSnapshot } from "@/lib/db/indexeddb";
import { backupSchema, type Backup } from "@/lib/db/schema";
import { ERROR_MESSAGES } from "@/lib/errors";
import { downloadBlob } from "@/lib/export/download";

export async function createJsonBackup(): Promise<Backup> {
  const exportedAt = await markLastExportAt();
  const snapshot = await readSnapshot();
  const stores = {
    ...snapshot,
    meta: snapshot.meta.filter((record) => record.key !== "clientId"),
  };
  return { schemaVersion: 1, app: "shiye-course-notes", exportedAt, stores };
}

export async function downloadJsonBackup(): Promise<Backup> {
  const backup = await createJsonBackup();
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
  downloadBlob(blob, `拾页（测试版）-本地备份-${backup.exportedAt.slice(0, 10)}.json`);
  return backup;
}

export function parseJsonBackup(text: string): Backup {
  try {
    const parsed = backupSchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new Error("schema");
    return parsed.data;
  } catch {
    throw new Error(ERROR_MESSAGES.IMPORT_INVALID);
  }
}

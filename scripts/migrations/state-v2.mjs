import { noteContentHash, transcriptContentHash } from "../../lib/db/content-hash.mjs";

const DB_NAME = "shiye-course-notes";
const DB_VERSION = 4;
export const BASELINE_FINGERPRINT = "sha256:2973ae1ba69393f1cf6752d322afbb8eae4267de921ed0ab9944c5d90c2003a2";
export const RETIRED_BASELINE_FINGERPRINTS = [
  "sha256:4796ecc3e63b4da79c75da4aff73822078aece8b0e25da407b3f1f670f1f0d65",
  "sha256:6c007b5016b8208835ddf841c267b46d9ad529b023ba4bd86f1e0c3e33023c91",
];
const LEGACY_STORES = ["courses", "transcripts", "notes", "categories", "tags", "mindmaps", "meta"];
const STATE_STORES = [...LEGACY_STORES, "replacementAnnotations", "transcriptDrafts", "replacementEvents"];
const connections = new Set();

function closeAllConnections() {
  for (const database of connections) database.close();
  connections.clear();
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error("TRANSACTION_ABORTED"));
  });
}

function openDatabase(version, upgrade) {
  return new Promise((resolve, reject) => {
    const request = version === undefined ? indexedDB.open(DB_NAME) : indexedDB.open(DB_NAME, version);
    request.onupgradeneeded = (event) => upgrade(request.result, event.oldVersion);
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      connections.add(database);
      resolve(database);
    };
    request.onerror = () => reject(request.error);
  });
}

function createLegacyStores(db) {
  const courses = db.createObjectStore("courses", { keyPath: "id" });
  courses.createIndex("by_bvid", "bvid", { unique: true });
  courses.createIndex("by_category", "categoryId");
  courses.createIndex("by_status", "status");
  db.createObjectStore("transcripts", { keyPath: "courseId" });
  db.createObjectStore("notes", { keyPath: "courseId" });
  db.createObjectStore("categories", { keyPath: "id" });
  db.createObjectStore("tags", { keyPath: "id" });
  db.createObjectStore("mindmaps", { keyPath: "courseId" });
  db.createObjectStore("meta", { keyPath: "key" });
}

function createReplacementStore(db) {
  const annotations = db.createObjectStore("replacementAnnotations", { keyPath: "id" });
  annotations.createIndex("by_noteId", "noteId");
  annotations.createIndex("by_noteVersionId", "noteVersionId");
  annotations.createIndex("by_contentHash", "contentHash");
  annotations.createIndex("by_eventId", "eventId");
  annotations.createIndex("by_state", "state");
}

function createTranscriptDraftStore(db) {
  const drafts = db.createObjectStore("transcriptDrafts", { keyPath: "courseId" });
  drafts.createIndex("by_baseRevision", "baseRevision");
  drafts.createIndex("by_baseContentHash", "baseContentHash");
}

function createReplacementEventStore(db) {
  const events = db.createObjectStore("replacementEvents", { keyPath: "id" });
  events.createIndex("by_noteId", "noteId");
  events.createIndex("by_noteVersionId", "noteVersionId");
  events.createIndex("by_contentHash", "contentHash");
  events.createIndex("by_eventKey", "eventKey");
  events.createIndex("by_state", "state");
  events.createIndex("by_createdAt", "createdAt");
}

async function openCurrentDatabase() {
  return openDatabase(undefined, () => undefined);
}

async function readStores(db) {
  const stores = {};
  for (const name of db.objectStoreNames) {
    stores[name] = await requestResult(db.transaction(name, "readonly").objectStore(name).getAll());
  }
  return stores;
}

async function readCurrentStores() {
  const db = await openCurrentDatabase();
  const stores = await readStores(db);
  const version = db.version;
  db.close();
  return { version, stores };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

function recordKey(store, record) {
  if (["courses", "categories", "tags"].includes(store)) return record.id;
  if (store === "meta") return record.key;
  return record.courseId;
}

function legacyRecord(store, source) {
  const record = structuredClone(source);
  if (store === "transcripts") {
    delete record.status;
    delete record.revision;
    delete record.contentHash;
  } else if (store === "notes") {
    delete record.status;
    delete record.contentHash;
    delete record.noteVersionId;
    delete record.sourceTranscriptRevision;
  } else if (store === "mindmaps") {
    delete record.status;
    delete record.source;
    delete record.contentHash;
  } else if (store === "meta" && record.key === "schemaVersion") {
    record.value = 1;
  }
  return record;
}

function legacyProjection(sourceStores) {
  const projected = {};
  for (const name of LEGACY_STORES) {
    const records = (sourceStores[name] ?? [])
      .filter((record) => name !== "meta" || record.key !== "stateBaseMigration")
      .map((record) => legacyRecord(name, record));
    records.sort((left, right) => recordKey(name, left).localeCompare(recordKey(name, right)));
    projected[name] = records;
  }
  return projected;
}

function legacyMatches(left, right) {
  const projected = (stores) => {
    const result = legacyProjection(stores);
    result.meta = result.meta.filter((record) => record.key !== "schemaVersion");
    return canonical(result);
  };
  return JSON.stringify(projected(left)) === JSON.stringify(projected(right));
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export async function discardLegacyEditingWithoutDraft() {
  const current = await readCurrentStores();
  const db = await openCurrentDatabase();
  const recovered = [];
  for (const transcript of current.stores.transcripts ?? []) {
    if (transcript.status !== "editing") continue;
    const hasDraft = (current.stores.transcriptDrafts ?? []).some((draft) => draft.courseId === transcript.courseId);
    if (hasDraft) continue;
    await putRecord(db, "transcripts", { ...transcript, status: "confirmed" });
    recovered.push(transcript.courseId);
  }
  db.close();
  return { recovered, message: recovered.length > 0 ? "已放弃旧修订并恢复 confirmed；正文与 contentHash 未修改" : "没有需要恢复的旧 editing 记录" };
}

function assertBackfillSafe(stores) {
  const courses = new Map((stores.courses ?? []).map((course) => [course.id, course]));
  const transcripts = new Map((stores.transcripts ?? []).map((transcript) => [transcript.courseId, transcript]));
  const notes = new Map((stores.notes ?? []).map((note) => [note.courseId, note]));
  const drafts = new Map((stores.transcriptDrafts ?? []).map((draft) => [draft.courseId, draft]));
  for (const transcript of transcripts.values()) {
    if (!courses.has(transcript.courseId)) throw new Error("LEGACY_SOURCE_MISSING: 转写稿缺少课程记录");
    if (transcript.status === "editing" && !drafts.has(transcript.courseId)) {
      throw new Error("LEGACY_EDITING_REQUIRES_CONFIRMED_SNAPSHOT: 原地修订缺少独立草稿；copy 库请执行 --action=recover-editing，生产库须人工确认后追加 --target=production --confirm=YES，不改正文或 hash");
    }
  }
  for (const note of notes.values()) {
    if (!transcripts.has(note.courseId)) throw new Error("LEGACY_SOURCE_MISSING: 笔记缺少来源转写稿");
  }
  for (const mindmap of stores.mindmaps ?? []) {
    const note = notes.get(mindmap.courseId);
    if (!note) throw new Error("LEGACY_SOURCE_MISSING: 导图缺少来源笔记");
    if (!mindmap.contentHash && mindmap.builtFromNoteVersion !== note.version) {
      throw new Error("LEGACY_DERIVED_STALE: 旧导图已与笔记版本失配，无法按零 stale 约束回填");
    }
  }
}

export async function createStateBackup() {
  const current = await readCurrentStores();
  return {
    schemaVersion: 1,
    app: "shiye-course-notes",
    exportedAt: new Date().toISOString(),
    stores: legacyProjection(current.stores),
  };
}

async function putRecord(db, store, record) {
  const transaction = db.transaction(store, "readwrite");
  transaction.objectStore(store).put(record);
  await transactionDone(transaction);
}

async function putMeta(db, key, value) {
  await putRecord(db, "meta", { key, value, updatedAt: new Date().toISOString() });
}

export async function inspectStateBase() {
  const current = await readCurrentStores();
  const stores = current.stores;
  const counts = {};
  for (const name of STATE_STORES) counts[name] = (stores[name] ?? []).length;
  const missing = {
    transcriptFields: (stores.transcripts ?? []).filter((record) => !record.status || !record.revision || !record.contentHash).length,
    noteFields: (stores.notes ?? []).filter((record) => !record.status || !record.contentHash || !record.noteVersionId || !record.sourceTranscriptRevision).length,
    mindmapFields: (stores.mindmaps ?? []).filter((record) => !record.status || !record.source || !record.contentHash).length,
  };
  const statuses = {
    transcripts: {},
    notes: {},
    mindmaps: {},
  };
  for (const [store, target] of [["transcripts", "transcripts"], ["notes", "notes"], ["mindmaps", "mindmaps"]]) {
    for (const record of stores[store] ?? []) {
      const status = record.status ?? "missing";
      statuses[target][status] = (statuses[target][status] ?? 0) + 1;
    }
  }
  const staleCount = (stores.notes ?? []).filter((record) => record.status === "stale").length
    + (stores.mindmaps ?? []).filter((record) => record.status === "stale").length;
  const migration = (stores.meta ?? []).find((record) => record.key === "stateBaseMigration")?.value ?? null;
  const indexes = {};
  if (current.stores.replacementAnnotations || current.stores.transcriptDrafts) {
    const db = await openCurrentDatabase();
    if (current.stores.replacementAnnotations) {
      indexes.replacementAnnotations = Array.from(db.transaction("replacementAnnotations").objectStore("replacementAnnotations").indexNames);
    }
    if (current.stores.transcriptDrafts) {
      indexes.transcriptDrafts = Array.from(db.transaction("transcriptDrafts").objectStore("transcriptDrafts").indexNames);
    }
    if (current.stores.replacementEvents) {
      indexes.replacementEvents = Array.from(db.transaction("replacementEvents").objectStore("replacementEvents").indexNames);
    }
    db.close();
  }
  return { version: current.version, counts, missing, statuses, staleCount, migration, indexes };
}

export async function stateFingerprint() {
  const current = await readCurrentStores();
  const projected = {};
  for (const name of STATE_STORES) {
    const records = (current.stores[name] ?? [])
      .filter((record) => name !== "meta" || record.key !== "stateBaseMigration")
      .map((record) => name === "meta" ? { ...record, updatedAt: undefined } : record);
    records.sort((left, right) => name === "replacementAnnotations"
      ? left.id.localeCompare(right.id)
      : recordKey(name, left).localeCompare(recordKey(name, right)));
    projected[name] = records;
  }
  return sha256(canonical(projected));
}

export async function migrateStateBase({ backup, stopAfter = "complete" } = {}) {
  closeAllConnections();
  if (!backup || backup.schemaVersion !== 1) throw new Error("BACKUP_REQUIRED: 需要迁移前 v1 完整备份");
  const before = await readCurrentStores();
  if (!legacyMatches(backup.stores, before.stores)) throw new Error("BACKUP_STALE: 当前旧数据与备份不一致");
  assertBackfillSafe(before.stores);
  const db = await openDatabase(DB_VERSION, (database, oldVersion) => {
    if (oldVersion < 1) createLegacyStores(database);
    if (oldVersion < 2) createReplacementStore(database);
    if (oldVersion < 3) createTranscriptDraftStore(database);
    if (oldVersion < DB_VERSION) createReplacementEventStore(database);
  });
  async function finish() {
    const result = await inspectStateBase();
    db.close();
    return result;
  }
  try {
  const existingMigration = (before.stores.meta ?? []).find((record) => record.key === "stateBaseMigration")?.value;
  if (!existingMigration) await putMeta(db, "stateBaseMigration", { phase: "backfilling", version: DB_VERSION });
  if (stopAfter === "upgrade") return finish();

  const current = await readCurrentStores();
  const courseById = new Map((current.stores.courses ?? []).map((course) => [course.id, course]));
  async function checkpoint() {
    return stopAfter === "partial";
  }
  for (const transcript of current.stores.transcripts ?? []) {
    if (transcript.status && transcript.revision && transcript.contentHash) continue;
    const course = courseById.get(transcript.courseId);
    const confirmed = Boolean(transcript.confirmedAt)
      || ["transcript_confirmed", "notes_generating", "notes_draft", "notes_confirmed"].includes(course.status);
    await putRecord(db, "transcripts", {
      ...transcript,
      status: confirmed ? "confirmed" : "draft",
      revision: 1,
      contentHash: await transcriptContentHash(transcript),
    });
    if (await checkpoint()) return finish();
  }
  const transcriptByCourse = new Map((await readCurrentStores()).stores.transcripts.map((record) => [record.courseId, record]));
  for (const note of current.stores.notes ?? []) {
    if (note.status && note.contentHash && note.noteVersionId && note.sourceTranscriptRevision) continue;
    const transcript = transcriptByCourse.get(note.courseId);
    await putRecord(db, "notes", {
      ...note,
      status: note.confirmedAt ? "confirmed" : "draft",
      contentHash: await noteContentHash(note),
      noteVersionId: note.version,
      sourceTranscriptRevision: transcript.revision,
    });
    if (await checkpoint()) return finish();
  }
  const noteByCourse = new Map((await readCurrentStores()).stores.notes.map((record) => [record.courseId, record]));
  for (const mindmap of current.stores.mindmaps ?? []) {
    if (mindmap.status && mindmap.source && mindmap.contentHash) continue;
    const note = noteByCourse.get(mindmap.courseId);
    await putRecord(db, "mindmaps", {
      ...mindmap,
      status: "ai",
      source: "ai",
      contentHash: note.contentHash,
    });
    if (await checkpoint()) return finish();
  }
  await putMeta(db, "schemaVersion", DB_VERSION);
  await putMeta(db, "stateBaseMigration", { phase: "complete", version: DB_VERSION, staleCount: 0 });
  return finish();
  } finally {
    db.close();
  }
}

export async function restoreStateBackup(backup) {
  closeAllConnections();
  if (!backup || backup.schemaVersion !== 1) throw new Error("ROLLBACK_BACKUP_REQUIRED");
  await new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
  const db = await openDatabase(1, (database) => createLegacyStores(database));
  const stores = legacyProjection(backup.stores);
  const transaction = db.transaction(LEGACY_STORES, "readwrite");
  for (const name of LEGACY_STORES) {
    for (const record of stores[name]) transaction.objectStore(name).put(record);
  }
  await transactionDone(transaction);
  db.close();
  const restored = await readCurrentStores();
  if (!legacyMatches(backup.stores, restored.stores)) throw new Error("ROLLBACK_VERIFY_FAILED");
  return inspectStateBase();
}

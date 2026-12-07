const DB_NAME = "shiye-course-notes";

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error("TRANSACTION_ABORTED"));
  });
}

function deleteDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("FIXTURE_DELETE_BLOCKED"));
  });
}

export async function installLegacyFixture() {
  await deleteDatabase();
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      const courses = database.createObjectStore("courses", { keyPath: "id" });
      courses.createIndex("by_bvid", "bvid", { unique: true });
      courses.createIndex("by_category", "categoryId");
      courses.createIndex("by_status", "status");
      database.createObjectStore("transcripts", { keyPath: "courseId" });
      database.createObjectStore("notes", { keyPath: "courseId" });
      database.createObjectStore("categories", { keyPath: "id" });
      database.createObjectStore("tags", { keyPath: "id" });
      database.createObjectStore("mindmaps", { keyPath: "courseId" });
      database.createObjectStore("meta", { keyPath: "key" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  const category = { id: "migration-fixture-category", name: "迁移自检分类" };
  const tag = { id: "migration-fixture-tag", name: "迁移自检标签" };
  const definitions = [
    { id: "migration-fixture-confirmed", suffix: "confirmed", confirmed: true, withMap: true, version: 1 },
    { id: "migration-fixture-draft", suffix: "draft", confirmed: false, withMap: true, version: 2 },
    { id: "migration-fixture-no-map", suffix: "no-map", confirmed: true, withMap: false, version: 4 },
  ];
  const courses = [];
  const transcripts = [];
  const notes = [];
  const mindmaps = [];
  for (const definition of definitions) {
    const confirmedAt = definition.confirmed ? "2026-01-02T00:00:00.000Z" : undefined;
    courses.push({
      id: definition.id,
      bvid: `BVfixture${definition.suffix}`,
      title: `迁移自检课程 ${definition.suffix}`,
      ownerName: "迁移自检",
      durationSec: 20,
      categoryId: category.id,
      tagIds: [tag.id],
      source: "bilibili_subtitle",
      status: definition.confirmed ? "notes_confirmed" : "notes_draft",
      origin: "dev_seed",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    transcripts.push({
      courseId: definition.id,
      source: "bilibili_subtitle",
      segments: [
        { i: 0, start: 0, end: 10, text: `迁移自检转写 ${definition.suffix}`, lowConfidence: !definition.confirmed },
        { i: 1, start: 10, end: 20, text: "第二段纯文本", lowConfidence: false },
      ],
      progress: { done: definition.confirmed ? 2 : 1, total: 2 },
      editedAt: "2026-01-01T12:00:00.000Z",
      confirmedAt,
    });
    notes.push({
      courseId: definition.id,
      summary: `迁移自检摘要 ${definition.suffix}`,
      sections: [{
        id: `section-${definition.suffix}`,
        heading: "迁移自检标题",
        body: "迁移自检正文",
        examples: [{ text: "迁移自检例子", refs: [{ t: 10, segmentIndex: 1 }] }],
      }],
      terms: [{ en: "Hash", zh: "哈希" }],
      version: definition.version,
      confirmedAt,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    if (definition.withMap) {
      mindmaps.push({
        courseId: definition.id,
        tree: {
          id: "root",
          label: `迁移自检课程 ${definition.suffix}`,
          children: [{ id: "section", label: "迁移自检标题", t: 10, children: [] }],
        },
        builtFromNoteVersion: definition.version,
        syncedAt: definition.confirmed ? confirmedAt : null,
      });
    }
  }
  const stores = {
    courses,
    transcripts,
    notes,
    categories: [category],
    tags: [tag],
    mindmaps,
    meta: [
      { key: "clientId", value: "migration-fixture-client", updatedAt: "2026-01-01T00:00:00.000Z" },
      { key: "schemaVersion", value: 1, updatedAt: "2026-01-01T00:00:00.000Z" },
    ],
  };
  const transaction = db.transaction(Object.keys(stores), "readwrite");
  for (const [name, records] of Object.entries(stores)) {
    for (const record of records) transaction.objectStore(name).put(record);
  }
  await transactionDone(transaction);
  db.close();
  return Object.fromEntries(Object.entries(stores).map(([name, records]) => [name, records.length]));
}

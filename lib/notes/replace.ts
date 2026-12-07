import { noteContentHash } from "@/lib/db/content-hash.mjs";
import { openShiyeDb } from "@/lib/db/indexeddb";
import type {
  Note,
  ReplacementAnnotation,
  ReplacementEvent,
  ReplacementScope,
} from "@/lib/db/schema";

export type ReplacementTerm = { en: string; zh: string };
type Offset = { start: number; end: number };
type ReplacementHit = Offset & {
  scope: ReplacementScope;
  sectionId?: string;
  exampleIndex?: number;
  before: string;
  after: string;
};

export const REPLACEMENT_SCOPES: ReplacementScope[] = ["summary", "heading", "body", "example"];

const TLD_WHITELIST = new Set(["com", "org", "net", "edu", "gov", "io", "ai", "app", "dev", "cn", "uk", "us", "jp", "de", "fr", "au", "ca", "in", "info", "biz", "me", "tv", "cc", "co"]);

function getProtectedRanges(text: string): Offset[] {
  const ranges: Offset[] = [];
  const patterns = [
    /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"'()]+/g,
    /www\.[^\s<>"'()]+/gi,
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      if (match.index !== undefined) ranges.push({ start: match.index, end: match.index + match[0].length });
    }
  }
  for (const match of text.matchAll(/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+(?:\/[^\s<>"'()]*)?[\u3400-\u9fff]*/g)) {
    if (match.index === undefined) continue;
    const domain = match[0].match(/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+/)?.[0] ?? match[0];
    const labels = domain.split(".");
    const tld = labels.at(-1)?.toLowerCase() ?? "";
    if (labels.length >= 2 && TLD_WHITELIST.has(tld) && labels.some((label) => /[A-Za-z]/.test(label))) {
      ranges.push({ start: match.index, end: match.index + match[0].length });
    }
  }
  return ranges;
}

function normalizedWithMap(text: string): { value: string; map: Offset[] } {
  const map: Offset[] = [];
  let value = "";
  for (const character of text) {
    const originalIndex = value.length;
    const normalized = character.normalize("NFKC").toLowerCase();
    for (const normalizedCharacter of normalized) {
      value += normalizedCharacter;
      map.push({ start: originalIndex, end: originalIndex + character.length });
    }
  }
  return { value, map };
}

function normalizeTerm(term: string): string {
  return term.normalize("NFKC").toLowerCase();
}

function replacementMappingKey(term: ReplacementTerm): string {
  return `${normalizeTerm(term.en)}\u0000${term.zh}`;
}

function isAsciiWordCharacter(character: string | undefined): boolean {
  return Boolean(character && /[A-Za-z0-9_]/.test(character));
}

function overlaps(left: Offset, right: Offset): boolean {
  return left.start < right.end && left.end > right.start;
}

function findHits(
  text: string,
  location: Omit<ReplacementHit, "before" | "after" | "start" | "end">,
  term: ReplacementTerm,
  pending: ReplacementAnnotation[],
): ReplacementHit[] {
  if (!term.en) return [];
  const normalized = normalizedWithMap(text);
  const normalizedTerm = normalizeTerm(term.en);
  if (!normalizedTerm) return [];
  const hits: ReplacementHit[] = [];
  const protectedRanges = getProtectedRanges(text);
  const english = /[A-Za-z]/.test(term.en);
  let fromIndex = 0;
  while (fromIndex < normalized.value.length) {
    const index = normalized.value.indexOf(normalizedTerm, fromIndex);
    if (index < 0) break;
    const startMap = normalized.map[index];
    const endMap = normalized.map[index + normalizedTerm.length - 1];
    const start = startMap.start;
    const end = endMap.end;
    const beforeCharacter = index > 0 ? normalized.value[index - 1] : undefined;
    const afterCharacter = normalized.value[index + normalizedTerm.length];
    const boundaryValid = !english || (
      !isAsciiWordCharacter(beforeCharacter)
      && !isAsciiWordCharacter(afterCharacter)
    );
    const covered = pending.some((annotation) =>
      annotation.scope === location.scope
      && annotation.sectionId === location.sectionId
      && annotation.exampleIndex === location.exampleIndex
      && annotation.start !== undefined
      && annotation.end !== undefined
      && overlaps({ start, end }, { start: annotation.start, end: annotation.end })
    );
    const protectedMatch = protectedRanges.some((range) => overlaps({ start, end }, range));
    if (boundaryValid && !covered && !protectedMatch) {
      hits.push({ ...location, start, end, before: text.slice(start, end), after: term.zh });
    }
    fromIndex = index + normalizedTerm.length;
  }
  return hits;
}

function collectHits(
  note: Note,
  term: ReplacementTerm,
  scopes: ReplacementScope[],
  annotations: ReplacementAnnotation[],
): ReplacementHit[] {
  const mappingKey = replacementMappingKey(term);
  const excluded = annotations.filter((annotation) => annotation.state === "pending" || annotation.mappingKey === mappingKey);
  const hits: ReplacementHit[] = [];
  if (scopes.includes("summary")) hits.push(...findHits(note.summary, { scope: "summary" }, term, excluded));
  for (const section of note.sections) {
    if (scopes.includes("heading")) hits.push(...findHits(section.heading, { scope: "heading", sectionId: section.id }, term, excluded));
    if (scopes.includes("body")) hits.push(...findHits(section.body, { scope: "body", sectionId: section.id }, term, excluded));
    if (scopes.includes("example")) {
      section.examples.forEach((example, exampleIndex) => {
        hits.push(...findHits(example.text, { scope: "example", sectionId: section.id, exampleIndex }, term, excluded));
      });
    }
  }
  return hits;
}

export function previewReplacement(
  note: Note,
  term: ReplacementTerm,
  scopes: ReplacementScope[],
  annotations: ReplacementAnnotation[],
): { total: number; scopes: Record<ReplacementScope, number>; hits: ReplacementHit[] } {
  const hits = collectHits(note, term, scopes, annotations);
  const counts = Object.fromEntries(REPLACEMENT_SCOPES.map((scope) => [
    scope,
    hits.filter((hit) => hit.scope === scope).length,
  ])) as Record<ReplacementScope, number>;
  return { total: hits.length, scopes: counts, hits };
}

function replaceHits(text: string, hits: ReplacementHit[]): { text: string; annotations: ReplacementAnnotation[]; skipped: number } {
  // 左→右替换，边拼接边记录新文本坐标（result.length 即新坐标），禁止倒序（旧实现会把右侧标注整体推移）。
  const ordered = [...hits].sort((left, right) => left.start - right.start);
  let result = "";
  let cursor = 0;
  const annotations: ReplacementAnnotation[] = [];
  let skipped = 0;
  for (const hit of ordered) {
    if (hit.start < cursor) {
      // 与已接受命中重叠：保留先出现者，跳过后者（批量合并不同词时可能出现）。
      skipped += 1;
      continue;
    }
    result += text.slice(cursor, hit.start);
    const start = result.length;
    result += hit.after;
    annotations.push({
      id: crypto.randomUUID(),
      noteId: "",
      noteVersionId: 0,
      contentHash: "",
      eventId: "",
      state: "pending",
      createdAt: "",
      scope: hit.scope,
      sectionId: hit.sectionId,
      exampleIndex: hit.exampleIndex,
      start,
      end: start + hit.after.length,
      before: hit.before,
      after: hit.after,
      mappingKey: replacementMappingKey({ en: hit.before, zh: hit.after }),
    });
    cursor = hit.end;
  }
  result += text.slice(cursor);
  return { text: result, annotations, skipped };
}

// 统一坐标系应用：对同一原文收集的 hits 一次性按字段 replaceHits（左→右），产出同一新文本坐标系的标注。
function applyHitsToNote(
  note: Note,
  hits: ReplacementHit[],
  scopes: ReplacementScope[],
): { note: Note; annotations: ReplacementAnnotation[]; skipped: number } {
  const afterNote = structuredClone(note);
  const nextAnnotations: ReplacementAnnotation[] = [];
  let skipped = 0;
  if (scopes.includes("summary")) {
    const result = replaceHits(afterNote.summary, hits.filter((hit) => hit.scope === "summary"));
    afterNote.summary = result.text;
    nextAnnotations.push(...result.annotations);
    skipped += result.skipped;
  }
  afterNote.sections = afterNote.sections.map((section) => {
    let nextSection = section;
    if (scopes.includes("heading")) {
      const result = replaceHits(nextSection.heading, hits.filter((hit) => hit.scope === "heading" && hit.sectionId === section.id));
      nextSection = { ...nextSection, heading: result.text };
      nextAnnotations.push(...result.annotations);
      skipped += result.skipped;
    }
    if (scopes.includes("body")) {
      const result = replaceHits(nextSection.body, hits.filter((hit) => hit.scope === "body" && hit.sectionId === section.id));
      nextSection = { ...nextSection, body: result.text };
      nextAnnotations.push(...result.annotations);
      skipped += result.skipped;
    }
    if (scopes.includes("example")) {
      nextSection = {
        ...nextSection,
        examples: nextSection.examples.map((example, exampleIndex) => {
          const result = replaceHits(example.text, hits.filter((hit) => hit.scope === "example" && hit.sectionId === section.id && hit.exampleIndex === exampleIndex));
          nextAnnotations.push(...result.annotations);
          skipped += result.skipped;
          return { ...example, text: result.text };
        }),
      };
    }
    return nextSection;
  });
  return { note: afterNote, annotations: nextAnnotations, skipped };
}

export async function applyReplacement(
  note: Note,
  term: ReplacementTerm,
  scopes: ReplacementScope[],
  annotations: ReplacementAnnotation[],
  createdAt = new Date().toISOString(),
): Promise<{ note: Note; event: ReplacementEvent; annotations: ReplacementAnnotation[]; total: number }> {
  const beforeNote = structuredClone(note);
  const hits = collectHits(note, term, scopes, annotations);
  const applied = applyHitsToNote(note, hits, scopes);
  const afterNote = applied.note;
  const eventId = crypto.randomUUID();
  const nextAnnotations: ReplacementAnnotation[] = applied.annotations;
  afterNote.version = note.version + 1;
  afterNote.status = "draft";
  afterNote.confirmedAt = undefined;
  afterNote.updatedAt = createdAt;
  const beforeContentHash = note.contentHash ?? "";
  const afterContentHash = await noteContentHash(afterNote);
  afterNote.contentHash = afterContentHash;
  afterNote.noteVersionId = note.noteVersionId ?? note.version;
  afterNote.sourceTranscriptRevision = note.sourceTranscriptRevision ?? 1;
  const eventKey = JSON.stringify({
    noteId: note.courseId,
    beforeContentHash,
    term: normalizeTerm(term.en),
    scopes: [...scopes].sort(),
  });
  const event: ReplacementEvent = {
    id: eventId,
    noteId: note.courseId,
    noteVersionId: afterNote.noteVersionId,
    contentHash: afterContentHash,
    beforeContentHash,
    beforeNote,
    afterNote: structuredClone(afterNote),
    scope: scopes,
    eventKey,
    mappingKey: replacementMappingKey(term),
    injectedSpans: nextAnnotations.map((annotation) => ({
      scope: annotation.scope ?? "summary",
      sectionId: annotation.sectionId,
      exampleIndex: annotation.exampleIndex,
      start: annotation.start ?? 0,
      end: annotation.end ?? 0,
    })),
    state: "pending",
    createdAt,
  };
  for (const annotation of nextAnnotations) {
    annotation.noteId = note.courseId;
    annotation.noteVersionId = afterNote.noteVersionId;
    annotation.contentHash = afterContentHash;
    annotation.eventId = eventId;
    annotation.createdAt = createdAt;
  }
  return { note: afterNote, event, annotations: nextAnnotations, total: hits.length };
}

export async function applyReplacementBatch(
  note: Note,
  terms: ReplacementTerm[],
  scopes: ReplacementScope[],
  annotations: ReplacementAnnotation[],
  createdAt = new Date().toISOString(),
): Promise<{ note: Note; event: ReplacementEvent; annotations: ReplacementAnnotation[]; total: number; skipped: number }> {
  const beforeNote = structuredClone(note);
  const beforeContentHash = note.contentHash ?? "";
  const eventId = crypto.randomUUID();
  // 统一坐标系：先对原文收集所有词的命中，再一次性按字段左→右替换；
  // 重叠命中由 replaceHits 保留先出现者并跳过（skipped 记录），不再跨词混用两套坐标。
  const hits = terms.flatMap((term) => collectHits(note, term, scopes, annotations));
  const applied = applyHitsToNote(note, hits, scopes);
  const current = applied.note;
  const nextAnnotations: ReplacementAnnotation[] = applied.annotations;
  current.version = note.version + 1;
  const afterContentHash = await noteContentHash(current);
  current.contentHash = afterContentHash;
  current.noteVersionId = note.noteVersionId ?? note.version;
  current.sourceTranscriptRevision = note.sourceTranscriptRevision ?? 1;
  current.status = "draft";
  current.confirmedAt = undefined;
  current.updatedAt = createdAt;
  const event: ReplacementEvent = {
    id: eventId,
    noteId: note.courseId,
    noteVersionId: current.noteVersionId,
    contentHash: afterContentHash,
    beforeContentHash,
    beforeNote,
    afterNote: structuredClone(current),
    scope: scopes,
    eventKey: JSON.stringify({
      noteId: note.courseId,
      beforeContentHash,
      terms: terms.map((term) => ({ en: normalizeTerm(term.en), zh: term.zh })),
      scopes: [...scopes].sort(),
    }),
    injectedSpans: nextAnnotations.map((annotation) => ({
      scope: annotation.scope ?? "summary",
      sectionId: annotation.sectionId,
      exampleIndex: annotation.exampleIndex,
      start: annotation.start ?? 0,
      end: annotation.end ?? 0,
    })),
    state: "pending",
    createdAt,
  };
  for (const annotation of nextAnnotations) {
    annotation.noteId = note.courseId;
    annotation.noteVersionId = event.noteVersionId;
    annotation.contentHash = afterContentHash;
    annotation.eventId = eventId;
    annotation.createdAt = createdAt;
  }
  return { note: current, event, annotations: nextAnnotations, total: nextAnnotations.length, skipped: applied.skipped };
}

export function restoreReplacementEvent(event: ReplacementEvent): Note {
  return structuredClone(event.beforeNote);
}

export async function applyReplacementToCourse(
  noteId: string,
  scopes: ReplacementScope[],
  term: ReplacementTerm,
): Promise<{ total: number; eventId: string | null; alreadyApplied: boolean }> {
  const db = await openShiyeDb();
  const note = await db.get("notes", noteId);
  if (!note) throw new Error("笔记不存在");
  const annotations = await db.getAll("replacementAnnotations");
  const events = await db.getAll("replacementEvents");
  const preview = await applyReplacement(note, term, scopes, annotations);
  if (preview.total === 0) return { total: 0, eventId: null, alreadyApplied: false };
  if (events.some((event) => event.eventKey === preview.event.eventKey && event.state === "pending")) {
    return { total: 0, eventId: preview.event.id, alreadyApplied: true };
  }
  const tx = db.transaction(["notes", "mindmaps", "courses", "replacementEvents", "replacementAnnotations"], "readwrite");
  await tx.objectStore("notes").put(preview.note);
  const mindmap = await tx.objectStore("mindmaps").get(noteId);
  if (mindmap) await tx.objectStore("mindmaps").put({ ...mindmap, status: "stale" });
  await tx.objectStore("replacementEvents").put(preview.event);
  for (const annotation of preview.annotations) await tx.objectStore("replacementAnnotations").put(annotation);
  const course = await tx.objectStore("courses").get(noteId);
  if (course) await tx.objectStore("courses").put({ ...course, status: "notes_draft", updatedAt: preview.note.updatedAt });
  await tx.done;
  return { total: preview.total, eventId: preview.event.id, alreadyApplied: false };
}

export async function applyReplacementBatchToCourse(
  noteId: string,
  scopes: ReplacementScope[],
  terms: ReplacementTerm[],
): Promise<{ total: number; eventId: string | null; alreadyApplied: boolean }> {
  const db = await openShiyeDb();
  const note = await db.get("notes", noteId);
  if (!note) throw new Error("笔记不存在");
  const annotations = await db.getAll("replacementAnnotations");
  const events = await db.getAll("replacementEvents");
  const preview = await applyReplacementBatch(note, terms, scopes, annotations);
  if (preview.total === 0) return { total: 0, eventId: null, alreadyApplied: false };
  if (events.some((event) => event.eventKey === preview.event.eventKey && event.state === "pending")) {
    return { total: 0, eventId: preview.event.id, alreadyApplied: true };
  }
  const tx = db.transaction(["notes", "mindmaps", "courses", "replacementEvents", "replacementAnnotations"], "readwrite");
  await tx.objectStore("notes").put(preview.note);
  const mindmap = await tx.objectStore("mindmaps").get(noteId);
  if (mindmap) await tx.objectStore("mindmaps").put({ ...mindmap, status: "stale" });
  await tx.objectStore("replacementEvents").put(preview.event);
  for (const annotation of preview.annotations) await tx.objectStore("replacementAnnotations").put(annotation);
  const course = await tx.objectStore("courses").get(noteId);
  if (course) await tx.objectStore("courses").put({ ...course, status: "notes_draft", updatedAt: preview.note.updatedAt });
  await tx.done;
  return { total: preview.total, eventId: preview.event.id, alreadyApplied: false };
}

export async function undoLatestReplacement(noteId: string): Promise<{ note: Note; eventId: string }> {
  const db = await openShiyeDb();
  const events = (await db.getAll("replacementEvents"))
    .filter((event) => event.noteId === noteId && event.state === "pending")
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const event = events[0];
  if (!event) throw new Error("NO_PENDING_REPLACEMENT");
  const note = restoreReplacementEvent(event);
  if (await noteContentHash(note) !== event.beforeContentHash) throw new Error("撤销快照 hash 校验失败");
  const tx = db.transaction(["notes", "mindmaps", "courses", "replacementEvents", "replacementAnnotations"], "readwrite");
  await tx.objectStore("notes").put(note);
  const mindmap = await tx.objectStore("mindmaps").get(noteId);
  if (mindmap) await tx.objectStore("mindmaps").put({ ...mindmap, status: "stale", contentHash: note.contentHash });
  await tx.objectStore("replacementEvents").put({ ...event, state: "cleared" });
  const annotations = await tx.objectStore("replacementAnnotations").getAll();
  for (const annotation of annotations) {
    if (annotation.eventId === event.id && annotation.state === "pending") {
      await tx.objectStore("replacementAnnotations").put({ ...annotation, state: "cleared" });
    }
  }
  const course = await tx.objectStore("courses").get(noteId);
  if (course) {
    await tx.objectStore("courses").put({
      ...course,
      status: note.status === "confirmed" ? "notes_confirmed" : "notes_draft",
      updatedAt: new Date().toISOString(),
    });
  }
  await tx.done;
  return { note, eventId: event.id };
}

export function pruneReplacementHistory(
  events: ReplacementEvent[],
  annotations: ReplacementAnnotation[],
  now: Date,
): { events: ReplacementEvent[]; annotations: ReplacementAnnotation[]; deletedEventIds: string[] } {
  const cutoff = now.getTime() - 30 * 24 * 60 * 60 * 1000;
  const ordered = [...events].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const keepIds = new Set(
    ordered
      .filter((event, index) => index < 20 && new Date(event.createdAt).getTime() >= cutoff)
      .map((event) => event.id),
  );
  const deletedEventIds = ordered.filter((event) => !keepIds.has(event.id)).map((event) => event.id);
  return {
    events: ordered.filter((event) => keepIds.has(event.id)),
    annotations: annotations.filter((annotation) => !deletedEventIds.includes(annotation.eventId)),
    deletedEventIds,
  };
}

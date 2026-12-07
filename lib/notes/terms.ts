import { openShiyeDb } from "@/lib/db/indexeddb";
import type { Note } from "@/lib/db/schema";

export async function withCourseTerms(note: Note, terms: Note["terms"]): Promise<Note> {
  return {
    ...structuredClone(note),
    terms: terms.map((term) => ({ en: term.en.trim(), zh: term.zh.trim() })),
  };
}

export async function saveCourseTerms(noteId: string, terms: Note["terms"]): Promise<Note> {
  const db = await openShiyeDb();
  const tx = db.transaction(["notes"], "readwrite");
  const note = await tx.objectStore("notes").get(noteId);
  if (!note) throw new Error("课程笔记不存在");
  const next = await withCourseTerms(note, terms);
  await tx.objectStore("notes").put(next);
  await tx.done;
  return next;
}

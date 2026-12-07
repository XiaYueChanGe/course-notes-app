import type { Mindmap, Note } from "@/lib/db/schema";

export function revisionAfterConfirmation(
  previousRevision: number,
  previousHash: string,
  currentHash: string,
): { hashChanged: boolean; revision: number } {
  const hashChanged = previousHash !== currentHash;
  return {
    hashChanged,
    revision: hashChanged ? previousRevision + 1 : previousRevision,
  };
}

export function planStalePropagation(input: {
  courseId: string;
  nextRevision: number;
  notes: Note[];
  mindmaps: Mindmap[];
}): { notes: Note[]; mindmaps: Mindmap[] } {
  const staleCourseIds = new Set(
    input.notes
      .filter((note) => note.courseId === input.courseId)
      .map((note) => note.courseId),
  );
  return {
    notes: input.notes
      .filter((note) => note.courseId === input.courseId
        && (note.sourceTranscriptRevision ?? 1) < input.nextRevision
        && note.status !== "stale")
      .map((note) => ({ ...note, status: "stale" as const })),
    mindmaps: input.mindmaps
      .filter((mindmap) => staleCourseIds.has(mindmap.courseId) && mindmap.status !== "stale")
      .map((mindmap) => ({ ...mindmap, status: "stale" as const })),
  };
}

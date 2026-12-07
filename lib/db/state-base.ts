import type { CourseStatus, Mindmap, Note, Transcript } from "@/lib/db/schema";
import { noteContentHash, transcriptContentHash } from "@/lib/db/content-hash.mjs";

export { noteContentHash, transcriptContentHash } from "@/lib/db/content-hash.mjs";

export type TranscriptState = "draft" | "confirmed" | "editing";
export type NoteState = "draft" | "confirmed" | "stale";
export type MindmapState = "none" | "base" | "ai" | "stale";
export type MindmapSource = "ai" | "local";

export type StateTranscript = Transcript & {
  status: TranscriptState;
  revision: number;
  contentHash: string;
};

export type StateNote = Note & {
  status: NoteState;
  contentHash: string;
  noteVersionId: number;
  sourceTranscriptRevision: number;
};

export type StateMindmap = Mindmap & {
  status: MindmapState;
  source: MindmapSource;
  contentHash: string;
};

async function buildTranscriptState(
  transcript: Transcript,
  courseStatus: CourseStatus,
): Promise<StateTranscript> {
  const confirmed = Boolean(transcript.confirmedAt)
    || ["transcript_confirmed", "notes_generating", "notes_draft", "notes_confirmed"].includes(courseStatus);
  return {
    ...transcript,
    status: confirmed ? "confirmed" : "draft",
    revision: 1,
    contentHash: await transcriptContentHash(transcript),
  };
}

export async function withStateBaseDefaults(input: {
  transcript: Transcript;
  note: Note;
  mindmap?: Mindmap;
  courseStatus: CourseStatus;
}): Promise<{
  transcript: StateTranscript;
  note: StateNote;
  mindmap?: StateMindmap;
  staleCount: number;
}> {
  if (input.mindmap && input.mindmap.builtFromNoteVersion !== input.note.version) {
    throw new Error("LEGACY_DERIVED_STALE: 旧导图已与笔记版本失配，无法按零 stale 约束回填");
  }
  const [transcriptWithState, noteHash] = await Promise.all([
    buildTranscriptState(input.transcript, input.courseStatus),
    noteContentHash(input.note),
  ]);
  const noteWithState: StateNote = {
    ...input.note,
    status: input.note.confirmedAt ? "confirmed" : "draft",
    contentHash: noteHash,
    noteVersionId: input.note.version,
    sourceTranscriptRevision: transcriptWithState.revision,
  };
  const mindmapWithState: StateMindmap | undefined = input.mindmap ? {
    ...input.mindmap,
    status: "ai",
    source: "ai",
    contentHash: noteHash,
  } : undefined;
  return {
    transcript: transcriptWithState,
    note: noteWithState,
    mindmap: mindmapWithState,
    staleCount: 0,
  };
}

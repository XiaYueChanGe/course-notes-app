import type { Note, Transcript } from "@/lib/db/schema";

export function transcriptContentHash(transcript: Transcript): Promise<string>;
export function noteContentHash(note: Note): Promise<string>;

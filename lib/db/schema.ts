import { z } from "zod";

export const courseStatusSchema = z.enum([
  "queued",
  "processing",
  "failed",
  "transcript_ready",
  "transcript_confirmed",
  "notes_generating",
  "notes_draft",
  "notes_confirmed",
  "cancelled",
]);

export const courseSourceSchema = z.enum(["bilibili_subtitle", "whisper"]);

export const courseSchema = z.object({
  id: z.string().min(1),
  bvid: z.string().min(1),
  title: z.string().min(1),
  ownerName: z.string(),
  durationSec: z.number().int().nonnegative(),
  categoryId: z.string().min(1),
  tagIds: z.array(z.string()),
  source: courseSourceSchema.nullable(),
  status: courseStatusSchema,
  origin: z.enum(["real", "dev_seed"]),
  taskId: z.string().min(1).optional(),
  notesTaskId: z.string().min(1).optional(),
  mindmapTaskId: z.string().min(1).optional(),
  mindmapTaskStage: z.string().optional(),
  taskStage: z.string().optional(),
  taskProgress: z.number().int().min(0).max(100).optional(),
  taskErrorCode: z.string().optional(),
  taskErrorMessage: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const transcriptSegmentSchema = z.object({
  i: z.number().int().nonnegative(),
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
  text: z.string(),
  confidence: z.number().min(0).max(1).optional(),
  lowConfidence: z.boolean(),
});

export const transcriptStateSchema = z.enum(["draft", "confirmed", "editing"]);

export const transcriptSchema = z.object({
  courseId: z.string().min(1),
  source: courseSourceSchema,
  segments: z.array(transcriptSegmentSchema),
  progress: z.object({
    done: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  editedAt: z.string().optional(),
  confirmedAt: z.string().optional(),
  granularitySec: z.union([z.literal(5), z.literal(10), z.literal(15), z.literal(30)]).optional(),
  status: transcriptStateSchema.optional(),
  revision: z.number().int().positive().optional(),
  contentHash: z.string().optional(),
});

export const transcriptDraftSchema = z.object({
  courseId: z.string().min(1),
  baseRevision: z.number().int().positive(),
  baseContentHash: z.string().min(1),
  segments: z.array(transcriptSegmentSchema),
  progress: z.object({
    done: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  granularitySec: z.union([z.literal(5), z.literal(10), z.literal(15), z.literal(30)]).optional(),
  editedAt: z.string(),
});

export const noteExampleSchema = z.object({
  text: z.string(),
  refs: z.array(
    z.object({
      t: z.number().nonnegative(),
      segmentIndex: z.number().int().nonnegative().optional(),
    }),
  ),
});

export const noteSectionSchema = z.object({
  id: z.string().min(1),
  heading: z.string(),
  body: z.string(),
  level: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
  uncertain: z.boolean().optional(),
  examples: z.array(noteExampleSchema),
});

export const noteStateSchema = z.enum(["draft", "confirmed", "stale"]);

export const noteSchema = z.object({
  courseId: z.string().min(1),
  summary: z.string(),
  sections: z.array(noteSectionSchema),
  terms: z.array(z.object({ en: z.string(), zh: z.string() })),
  version: z.number().int().positive(),
  confirmedAt: z.string().optional(),
  updatedAt: z.string(),
  status: noteStateSchema.optional(),
  contentHash: z.string().optional(),
  noteVersionId: z.number().int().positive().optional(),
  sourceTranscriptRevision: z.number().int().positive().optional(),
});

export const categorySchema = z.object({ id: z.string().min(1), name: z.string().min(1) });
export const tagSchema = z.object({ id: z.string().min(1), name: z.string().min(1) });

export interface MindmapNode {
  id: string;
  label: string;
  t?: number;
  children: MindmapNode[];
}

export const mindmapNodeSchema: z.ZodType<MindmapNode> = z.lazy(() =>
  z.object({
    id: z.string().min(1),
    label: z.string(),
    t: z.number().nonnegative().optional(),
    children: z.array(mindmapNodeSchema),
  }),
);

export const mindmapStateSchema = z.enum(["none", "base", "ai", "stale"]);
export const mindmapSourceSchema = z.enum(["ai", "local", "manual"]);

export const mindmapSchema = z.object({
  courseId: z.string().min(1),
  tree: mindmapNodeSchema,
  builtFromNoteVersion: z.number().int().nonnegative(),
  syncedAt: z.string().nullable(),
  collapsedIds: z.array(z.string()).optional(),
  status: mindmapStateSchema.optional(),
  source: mindmapSourceSchema.optional(),
  contentHash: z.string().optional(),
  mapRevision: z.number().int().nonnegative().optional(),
});

export const replacementScopeSchema = z.enum(["summary", "heading", "body", "example"]);

export const replacementAnnotationSchema = z.object({
  id: z.string().min(1),
  noteId: z.string().min(1),
  noteVersionId: z.number().int().positive(),
  contentHash: z.string().min(1),
  eventId: z.string().min(1),
  state: z.enum(["pending", "cleared", "invalidated"]).default("pending"),
  createdAt: z.string(),
  scope: replacementScopeSchema.optional(),
  sectionId: z.string().optional(),
  exampleIndex: z.number().int().nonnegative().optional(),
  start: z.number().int().nonnegative().optional(),
  end: z.number().int().nonnegative().optional(),
  before: z.string().optional(),
  after: z.string().optional(),
  mappingKey: z.string().optional(),
});

export const replacementEventSchema = z.object({
  id: z.string().min(1),
  noteId: z.string().min(1),
  noteVersionId: z.number().int().positive(),
  contentHash: z.string().min(1),
  beforeContentHash: z.string().min(1),
  beforeNote: noteSchema,
  afterNote: noteSchema,
  scope: z.array(replacementScopeSchema),
  eventKey: z.string().min(1),
  mappingKey: z.string().optional(),
  injectedSpans: z.array(z.object({
    scope: replacementScopeSchema,
    sectionId: z.string().optional(),
    exampleIndex: z.number().int().nonnegative().optional(),
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
  })).default([]),
  state: z.enum(["pending", "cleared", "invalidated"]).default("pending"),
  createdAt: z.string(),
});

export const metaRecordSchema = z.object({
  key: z.string().min(1),
  value: z.unknown(),
  updatedAt: z.string().optional(),
});

export const backupSchema = z.object({
  schemaVersion: z.literal(1),
  app: z.literal("shiye-course-notes"),
  exportedAt: z.string(),
  stores: z.object({
    courses: z.array(courseSchema),
    categories: z.array(categorySchema),
    tags: z.array(tagSchema),
    transcripts: z.array(transcriptSchema),
    notes: z.array(noteSchema),
    mindmaps: z.array(mindmapSchema).default([]),
    meta: z.array(metaRecordSchema),
    replacementAnnotations: z.array(replacementAnnotationSchema).default([]),
    replacementEvents: z.array(replacementEventSchema).default([]),
    transcriptDrafts: z.array(transcriptDraftSchema).default([]),
  }),
});

export type CourseStatus = z.infer<typeof courseStatusSchema>;
export type CourseSource = z.infer<typeof courseSourceSchema>;
export type Course = z.infer<typeof courseSchema>;
export type TranscriptSegment = z.infer<typeof transcriptSegmentSchema>;
export type Transcript = z.infer<typeof transcriptSchema>;
export type TranscriptDraft = z.infer<typeof transcriptDraftSchema>;
export type NoteExample = z.infer<typeof noteExampleSchema>;
export type NoteSection = z.infer<typeof noteSectionSchema>;
export type Note = z.infer<typeof noteSchema>;
export type Category = z.infer<typeof categorySchema>;
export type Tag = z.infer<typeof tagSchema>;
export type Mindmap = z.infer<typeof mindmapSchema>;
export type ReplacementAnnotation = z.infer<typeof replacementAnnotationSchema>;
export type ReplacementEvent = z.infer<typeof replacementEventSchema>;
export type ReplacementScope = z.infer<typeof replacementScopeSchema>;
export type MetaRecord = z.infer<typeof metaRecordSchema>;
export type Backup = z.infer<typeof backupSchema>;

export interface DataSnapshot {
  courses: Course[];
  categories: Category[];
  tags: Tag[];
  transcripts: Transcript[];
  notes: Note[];
  mindmaps: Mindmap[];
  meta: MetaRecord[];
  replacementAnnotations: ReplacementAnnotation[];
  replacementEvents: ReplacementEvent[];
  transcriptDrafts: TranscriptDraft[];
}

export type StoreName = keyof DataSnapshot;
export type StoreRecord = Course | Category | Tag | Transcript | Note | Mindmap | MetaRecord | ReplacementAnnotation | ReplacementEvent | TranscriptDraft;

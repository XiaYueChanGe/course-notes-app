import { z } from "zod";
import { courseSourceSchema, mindmapNodeSchema, noteSchema, noteSectionSchema, transcriptSegmentSchema } from "@/lib/db/schema";

export const clientIdSchema = z.string().trim().min(8).max(64);
export const taskIdSchema = z.string().uuid();
export const taskKindSchema = z.enum(["transcribe", "notes"]);
export const taskStatusSchema = z.enum(["queued", "processing", "done", "failed", "cancelled"]);

export const MAX_TRANSCRIPT_SEGMENTS = 20_000;
export const MAX_TRANSCRIPT_CHARACTERS = 120_000;
export const MAX_NOTE_SECTIONS = 100;
export const MAX_NOTE_CHARACTERS = 300_000;

export const transcriptInputSchema = z.object({
  source: courseSourceSchema,
  segments: z.array(transcriptSegmentSchema).max(MAX_TRANSCRIPT_SEGMENTS),
}).superRefine((transcript, context) => {
  const characters = transcript.segments.reduce((total, segment) => total + segment.text.length, 0);
  if (characters > MAX_TRANSCRIPT_CHARACTERS) {
    context.addIssue({ code: "custom", message: `转写总文本不得超过 ${MAX_TRANSCRIPT_CHARACTERS} 字` });
  }
});

export const processingNoteSchema = noteSchema.superRefine((note, context) => {
  if (note.sections.length > MAX_NOTE_SECTIONS) {
    context.addIssue({ code: "custom", message: `笔记不得超过 ${MAX_NOTE_SECTIONS} 节` });
  }
  if (note.terms.length > 500) {
    context.addIssue({ code: "custom", message: "笔记术语不得超过 500 条" });
  }
  const characters = note.summary.length + note.sections.reduce((total, section) => total
    + section.heading.length
    + section.body.length
    + section.examples.reduce((exampleTotal, example) => exampleTotal + example.text.length, 0), 0)
    + note.terms.reduce((total, term) => total + term.en.length + term.zh.length, 0);
  if (characters > MAX_NOTE_CHARACTERS) {
    context.addIssue({ code: "custom", message: `笔记处理总文本不得超过 ${MAX_NOTE_CHARACTERS} 字` });
  }
});

export const generatedNoteSchema = z.object({
  summary: z.string().refine((value) => value.trim().length > 0),
  sections: z.array(noteSectionSchema.omit({ id: true }).extend({
    heading: z.string().refine((value) => value.trim().length > 0),
    body: z.string(),
  }).superRefine((section, context) => {
    if (section.uncertain !== true && section.body.trim().length === 0) {
      context.addIssue({ code: "custom", message: "非 uncertain 章节正文不能为空" });
    }
  })).min(1),
  terms: z.array(z.object({ en: z.string(), zh: z.string() })),
  mindmap: mindmapNodeSchema.optional(),
});

export const modelConfigSchema = z.object({
  baseUrl: z.string().trim().min(1).max(2048),
  model: z.string().trim().min(1).max(200),
  apiKey: z.string().trim().min(1).max(4096),
  allowLocal: z.boolean().default(false),
});

export const createTaskSchema = z.union([
  z.object({
    kind: z.literal("transcribe"),
    clientId: clientIdSchema,
    url: z.string().trim().min(1).max(2048),
  }),
  z.object({
    kind: z.literal("notes"),
    clientId: clientIdSchema,
    bvid: z.string().trim().min(1).max(32),
    transcript: transcriptInputSchema,
    modelConfig: modelConfigSchema.optional(),
  }),
  z.object({
    kind: z.literal("notes"),
    operation: z.literal("mindmap"),
    clientId: clientIdSchema,
    bvid: z.string().trim().min(1).max(32),
    title: z.string().trim().min(1).max(300),
    note: processingNoteSchema,
    modelConfig: modelConfigSchema.optional(),
  }),
]);

export const clientCommandSchema = z.object({ clientId: clientIdSchema });
export const retryTaskSchema = clientCommandSchema.extend({ modelConfig: modelConfigSchema.optional() });

export const taskDtoSchema = z.object({
  id: z.string(),
  kind: taskKindSchema,
  operation: z.literal("mindmap").optional(),
  bvid: z.string().nullable(),
  title: z.string().nullable(),
  status: taskStatusSchema,
  stage: z.string().nullable(),
  progress: z.number().int(),
  source: courseSourceSchema.nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  queuePosition: z.number().int().nonnegative().optional(),
});

export const taskListSchema = z.object({ tasks: z.array(taskDtoSchema) });
export const createTaskResponseSchema = z.object({
  taskId: z.string(),
  status: taskStatusSchema,
  queuePosition: z.number().int().nonnegative(),
});

export const taskPayloadSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("transcribe"),
    bvid: z.string(),
    title: z.string(),
    ownerName: z.string(),
    durationSec: z.number().int().nonnegative(),
    source: courseSourceSchema,
    segments: z.array(transcriptSegmentSchema),
  }),
  z.object({
    kind: z.literal("notes"),
    notes: generatedNoteSchema,
  }),
  z.object({
    kind: z.literal("mindmap"),
    mindmap: mindmapNodeSchema,
    noteContentHash: z.string().min(1),
  }),
]);

export const healthSchema = z.object({
  deepseek: z.object({ configured: z.boolean(), model: z.string().nullable() }),
  whisper: z.object({
    available: z.boolean(),
    missing: z.array(z.string()),
    python: z.string().nullable(),
  }),
  worker: z.object({ alive: z.boolean(), lastHeartbeat: z.string().nullable() }),
  db: z.object({ ok: z.boolean(), driver: z.literal("better-sqlite3") }),
  concurrency: z.number().int().positive(),
  pendingModelConfigs: z.number().int().nonnegative(),
  localModel: z.object({ reachable: z.boolean(), model: z.string().nullable() }),
  instanceId: z.string().nullable().optional(),
  buildId: z.string().nullable().optional(),
});

export type CreateTaskInput = z.infer<typeof createTaskSchema>;
export type CreateTaskResponse = z.infer<typeof createTaskResponseSchema>;
export type GeneratedNote = z.infer<typeof generatedNoteSchema>;
export type Health = z.infer<typeof healthSchema>;
export type ModelConfig = z.infer<typeof modelConfigSchema>;
export type TaskDto = z.infer<typeof taskDtoSchema>;
export type TaskPayload = z.infer<typeof taskPayloadSchema>;
export type TranscriptInput = z.infer<typeof transcriptInputSchema>;

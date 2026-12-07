import { NextResponse } from "next/server";
import { z } from "zod";
import { replacementAnnotationSchema, replacementScopeSchema } from "@/lib/db/schema";
import { clientIdSchema, processingNoteSchema } from "@/lib/api/contracts";
import { apiResponse } from "@/server/api-response";
import { cancelActiveTermChecks, cancelTermCheck, consentTermCheck, createTermCheck, getTermCheck } from "@/server/term-check";
import { rejectCrossSiteWrite, withLocalOwner } from "@/server/local-api";
import { JSON_BODY_LIMITS, readJsonBody } from "@/server/json-body";

const modelConfigSchema = z.object({
  baseUrl: z.string().trim().min(1).max(2048),
  model: z.string().trim().min(1).max(200),
  apiKey: z.string().trim().min(1).max(4096),
  allowLocal: z.boolean().default(false),
});
const createSchema = z.object({
  action: z.literal("create"),
  id: z.string().uuid(),
  clientId: clientIdSchema,
  note: processingNoteSchema,
  term: z.object({ en: z.string().min(1).max(500), zh: z.string().min(1).max(2000) }),
  scopes: z.array(replacementScopeSchema).min(1).max(4),
  annotations: z.array(replacementAnnotationSchema).max(1000).default([]),
  modelConfig: modelConfigSchema.optional(),
});
const commandSchema = z.object({
  action: z.enum(["consent", "cancel", "get"]),
  id: z.string().uuid(),
  clientId: clientIdSchema,
  modelConfig: modelConfigSchema.optional(),
});
const cancelActiveSchema = z.object({
  action: z.literal("cancel_active"),
  clientId: clientIdSchema,
});
const inputSchema = z.discriminatedUnion("action", [createSchema, commandSchema, cancelActiveSchema]);

export async function POST(request: Request): Promise<Response> {
  const rejected = rejectCrossSiteWrite(request);
  if (rejected) return rejected;
  return apiResponse(async () => {
    const input = inputSchema.parse(await readJsonBody(request, JSON_BODY_LIMITS.termCheck));
    return withLocalOwner(request, input.clientId, async (clientId) => {
      if (input.action === "create") {
        return NextResponse.json(await createTermCheck({ ...input, clientId }));
      }
      if (input.action === "consent") {
        return NextResponse.json(await consentTermCheck(input.id, clientId, input.modelConfig));
      }
      if (input.action === "cancel") {
        return NextResponse.json(await cancelTermCheck(input.id, clientId));
      }
      if (input.action === "cancel_active") {
        return NextResponse.json({ canceled: await cancelActiveTermChecks(clientId) });
      }
      return NextResponse.json(getTermCheck(input.id, clientId));
    }, { migrateLegacy: true });
  });
}

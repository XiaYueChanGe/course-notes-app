import { NextResponse } from "next/server";
import { clientCommandSchema, taskIdSchema } from "@/lib/api/contracts";
import { apiResponse } from "@/server/api-response";
import { getTaskRow } from "@/server/db";
import { releaseModelConfigViaHttp } from "@/server/model-config-release";
import { cancelTask, readTaskInput } from "@/server/queue";
import { JSON_BODY_LIMITS, readJsonBody } from "@/server/json-body";
import { rejectCrossSiteWrite, withLocalOwner } from "@/server/local-api";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const rejected = rejectCrossSiteWrite(request);
  if (rejected) return rejected;
  const { id } = await params;
  return apiResponse(async () => {
    const input = clientCommandSchema.parse(await readJsonBody(request, JSON_BODY_LIMITS.command));
    return withLocalOwner(request, input.clientId, async (clientId) => {
      const taskId = taskIdSchema.parse(id);
      const existing = getTaskRow(taskId);
      const modelToken = existing?.client_id === clientId && existing.kind === "notes" && existing.status === "queued"
        ? readTaskInput<{ modelToken?: string }>(existing).modelToken
        : undefined;
      const result = cancelTask(taskId, clientId);
      if (modelToken && result.status === "cancelled") await releaseModelConfigViaHttp(modelToken);
      return NextResponse.json(result);
    }, { migrateLegacy: true });
  });
}

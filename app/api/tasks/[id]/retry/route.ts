import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { retryTaskSchema, taskIdSchema } from "@/lib/api/contracts";
import { apiResponse } from "@/server/api-response";
import { getTaskRow } from "@/server/db";
import { ApiError } from "@/server/errors";
import { putModelConfig } from "@/server/model-config-store";
import { releaseModelConfigViaHttp } from "@/server/model-config-release";
import { publicBaseUrl } from "@/server/model-endpoint";
import { rejectCrossSiteWrite, withLocalOwner } from "@/server/local-api";
import { readTaskInput, retryTask } from "@/server/queue";
import { JSON_BODY_LIMITS, readJsonBody } from "@/server/json-body";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const rejected = rejectCrossSiteWrite(request);
  if (rejected) return rejected;
  const { id } = await params;
  return apiResponse(async () => {
    const input = retryTaskSchema.parse(await readJsonBody(request, JSON_BODY_LIMITS.command));
    return withLocalOwner(request, input.clientId, async (clientId) => {
    const taskId = taskIdSchema.parse(id);
    const existing = getTaskRow(taskId);
    const ownedNotesTask = existing?.client_id === clientId && existing.kind === "notes";
    const modelConfig = ownedNotesTask ? input.modelConfig : undefined;
    const previousModelToken = ownedNotesTask && existing
      ? readTaskInput<{ modelToken?: string }>(existing).modelToken
      : undefined;
    let modelToken: string | undefined;
    if (modelConfig) {
      let baseUrl: string;
      try {
        baseUrl = await publicBaseUrl(modelConfig.baseUrl, modelConfig.allowLocal);
      } catch (reason) {
        throw new ApiError(
          "INVALID_REQUEST",
          400,
          reason instanceof Error ? reason.message : "API 地址不合法",
        );
      }
      modelToken = randomBytes(32).toString("hex");
      try {
        putModelConfig(modelToken, {
          baseUrl,
          model: modelConfig.model,
          apiKey: modelConfig.apiKey,
          allowLocal: modelConfig.allowLocal,
        });
      } catch (reason) {
        await releaseModelConfigViaHttp(modelToken);
        throw reason;
      }
    }
    try {
      if (previousModelToken) await releaseModelConfigViaHttp(previousModelToken);
      const result = retryTask(taskId, clientId, modelToken);
      return NextResponse.json(result);
    } catch (reason) {
      if (modelToken) await releaseModelConfigViaHttp(modelToken);
      throw reason;
    }
    }, { migrateLegacy: true });
  });
}

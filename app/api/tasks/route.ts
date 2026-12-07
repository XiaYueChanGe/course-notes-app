import { randomBytes } from "node:crypto";
import { connection, NextResponse } from "next/server";
import { clientIdSchema, createTaskSchema } from "@/lib/api/contracts";
import { apiResponse } from "@/server/api-response";
import { ApiError } from "@/server/errors";
import { putModelConfig } from "@/server/model-config-store";
import { releaseModelConfigViaHttp } from "@/server/model-config-release";
import { publicBaseUrl } from "@/server/model-endpoint";
import { rejectCrossSiteRead, rejectCrossSiteWrite, withLocalOwner } from "@/server/local-api";
import { createMindmapTask, createNotesTask, createTranscribeTask, discardTask, failTask, listTasks } from "@/server/queue";
import { JSON_BODY_LIMITS, readJsonBody } from "@/server/json-body";

export async function POST(request: Request): Promise<Response> {
  const rejected = rejectCrossSiteWrite(request);
  if (rejected) return rejected;
  return apiResponse(async () => {
    const input = createTaskSchema.parse(await readJsonBody(request, JSON_BODY_LIMITS.task));
    return withLocalOwner(request, input.clientId, async (clientId) => {
    if (input.kind === "transcribe") {
      return NextResponse.json(await createTranscribeTask({ ...input, clientId }), { status: 201 });
    }
    let modelToken: string | undefined;
    let baseUrl: string | undefined;
    if (input.modelConfig) {
      try {
        baseUrl = await publicBaseUrl(input.modelConfig.baseUrl, input.modelConfig.allowLocal);
      } catch (reason) {
        return NextResponse.json({
          error: {
            code: "INVALID_REQUEST",
            message: reason instanceof Error ? reason.message : "API 地址不合法",
          },
        }, { status: 400 });
      }
      modelToken = randomBytes(32).toString("hex");
    }
    const result = "transcript" in input
      ? createNotesTask({ ...input, clientId, modelToken })
      : createMindmapTask({ ...input, clientId, modelToken });
    if (input.modelConfig && modelToken && baseUrl) {
      try {
        putModelConfig(modelToken, {
          baseUrl,
          model: input.modelConfig.model,
          apiKey: input.modelConfig.apiKey,
          allowLocal: input.modelConfig.allowLocal,
        });
        return NextResponse.json(result, { status: 201 });
      } catch (reason) {
        console.error(reason instanceof Error ? reason.name : "UnknownError");
        await releaseModelConfigViaHttp(modelToken);
        const discarded = discardTask(result.taskId);
        if (discarded === 0) {
          failTask(result.taskId, "CONFIG_SAVE_FAILED", "模型配置未写入，任务已中止", undefined, true);
        }
        throw new ApiError(
          "CONFIG_SAVE_FAILED",
          503,
          discarded === 1 ? "配置保存失败，请重试（已回滚）" : "配置保存失败，请重试",
        );
      }
    }
    return NextResponse.json(result, { status: 201 });
    }, { migrateLegacy: true });
  });
}

export async function GET(request: Request): Promise<Response> {
  const rejected = rejectCrossSiteRead(request);
  if (rejected) return rejected;
  await connection();
  return apiResponse(() => {
    const clientId = clientIdSchema.parse(new URL(request.url).searchParams.get("clientId"));
    return withLocalOwner(request, clientId, (owner, legacy) => NextResponse.json({ tasks: listTasks(owner, legacy) }));
  });
}

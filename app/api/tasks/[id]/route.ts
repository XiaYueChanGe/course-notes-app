import { connection, NextResponse } from "next/server";
import { z } from "zod";
import { clientCommandSchema, clientIdSchema, taskIdSchema } from "@/lib/api/contracts";
import { apiResponse } from "@/server/api-response";
import { ApiError } from "@/server/errors";
import { deleteTask, getTask } from "@/server/queue";
import { rejectCrossSiteRead, rejectCrossSiteWrite, withLocalOwner } from "@/server/local-api";
import { JSON_BODY_LIMITS, readJsonBody } from "@/server/json-body";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const rejected = rejectCrossSiteRead(request);
  if (rejected) return rejected;
  await connection();
  const { id } = await params;
  return apiResponse(() => {
    const clientId = clientIdSchema.safeParse(new URL(request.url).searchParams.get("clientId"));
    if (!clientId.success) throw new ApiError("TASK_NOT_FOUND", 404);
    return withLocalOwner(request, clientId.data, (owner, legacy) => NextResponse.json(getTask(taskIdSchema.parse(id), owner, legacy)));
  });
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const rejected = rejectCrossSiteWrite(request);
  if (rejected) return rejected;
  const { id } = await params;
  return apiResponse(async () => {
    const body = await readJsonBody(request, JSON_BODY_LIMITS.command);
    const courseId = (body as { courseId?: unknown } | null)?.courseId;
    const hasCourseId = typeof courseId === "string" && Boolean(courseId.trim());
    const requestedSkipTermCheck = (body as { skipTermCheck?: unknown } | null)?.skipTermCheck === true;
    const pendingRetry = (body as { pendingRetry?: unknown } | null)?.pendingRetry === true;
    if (hasCourseId && requestedSkipTermCheck && !pendingRetry) {
      console.warn("[shiye] courseId 非空，忽略 skipTermCheck 并清理术语核查记录");
    }
    const skipTermCheck = requestedSkipTermCheck && (!hasCourseId || pendingRetry);
    if (!hasCourseId && !skipTermCheck) {
      throw new ApiError("INVALID_REQUEST", 400, "缺少 courseId，无法清理术语核查记录");
    }
    const input = clientCommandSchema.extend({
      courseId: z.string().max(200),
      skipTermCheck: z.boolean().optional(),
      pendingRetry: z.boolean().optional(),
    }).parse(body);
    return withLocalOwner(request, input.clientId, (owner) => {
      const deleted = deleteTask(taskIdSchema.parse(id), owner, input.courseId, skipTermCheck);
      return NextResponse.json({ deleted });
    }, { migrateLegacy: true });
  });
}

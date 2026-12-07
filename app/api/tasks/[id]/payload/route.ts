import { connection, NextResponse } from "next/server";
import { clientIdSchema, taskIdSchema, taskPayloadSchema } from "@/lib/api/contracts";
import { apiResponse } from "@/server/api-response";
import { ApiError } from "@/server/errors";
import { getTaskPayload } from "@/server/queue";
import { rejectCrossSiteRead, withLocalOwner } from "@/server/local-api";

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
    return withLocalOwner(request, clientId.data, (owner, legacy) => {
      const payload = getTaskPayload(taskIdSchema.parse(id), owner, legacy);
      return NextResponse.json(taskPayloadSchema.parse(payload));
    });
  });
}

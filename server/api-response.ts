import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { ApiError } from "@/server/errors";

export async function apiResponse(
  handler: () => Promise<Response> | Response,
): Promise<Response> {
  try {
    return await handler();
  } catch (reason) {
    if (reason instanceof ApiError) {
      return NextResponse.json({
        error: {
          code: reason.code,
          message: reason.message,
          ...(reason.extra ? { extra: reason.extra } : {}),
        },
      }, { status: reason.status });
    }
    if (reason instanceof ZodError) {
      return NextResponse.json({
        error: { code: "INVALID_REQUEST", message: "请求参数未通过校验" },
      }, { status: 400 });
    }
    console.error(JSON.stringify({
      at: new Date().toISOString(),
      scope: "api",
      error: reason instanceof Error ? reason.name : "UnknownError",
    }));
    return NextResponse.json({
      error: { code: "INTERNAL_ERROR", message: "服务端处理失败" },
    }, { status: 500 });
  }
}

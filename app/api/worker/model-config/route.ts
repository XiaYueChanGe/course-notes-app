import { NextResponse } from "next/server";
import { readModelConfig } from "@/server/model-config-store";
import { rejectCrossSiteWrite } from "@/server/local-api";

const responseHeaders = { "Cache-Control": "no-store" };

function isLoopbackRequest(request: Request): boolean {
  const host = request.headers.get("host")?.toLowerCase() ?? "";
  const hostname = host.startsWith("[")
    ? host.slice(1, host.indexOf("]"))
    : host.split(":", 1)[0];
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
}

export async function POST(request: Request): Promise<Response> {
  const rejected = rejectCrossSiteWrite(request);
  if (rejected) return rejected;
  const secret = process.env.SHIYE_WORKER_SECRET;
  if (!secret || request.headers.get("x-worker-secret") !== secret) {
    return NextResponse.json({ code: "WORKER_UNAUTHORIZED" }, { status: 401, headers: responseHeaders });
  }
  const token = request.headers.get("x-worker-token") ?? "";
  if (!isLoopbackRequest(request) || !/^[a-f0-9]{64}$/.test(token)) {
    return NextResponse.json({ code: "MODEL_CONFIG_EXPIRED" }, { status: 404, headers: responseHeaders });
  }
  const config = readModelConfig(token);
  if (!config) {
    return NextResponse.json({ code: "MODEL_CONFIG_EXPIRED" }, { status: 404, headers: responseHeaders });
  }
  return NextResponse.json(config, { headers: responseHeaders });
}

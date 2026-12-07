import { createHash, randomBytes } from "node:crypto";
import { getDb } from "@/server/db";
import { apiResponse } from "@/server/api-response";

const SESSION_COOKIE = "shiye_local_session";
const SESSION_PATTERN = /^[a-f0-9]{64}$/;

type LocalSession = { id: string; setCookie: boolean };

function loopbackHost(value: string | null): { host: string; hostname: string } | null {
  if (!value) return null;
  try {
    const url = new URL(`http://${value}`);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (hostname !== "127.0.0.1" && hostname !== "::1" && hostname !== "localhost") return null;
    return { host: url.host.toLowerCase(), hostname };
  } catch {
    return null;
  }
}

export function rejectCrossSiteWrite(request: Request): Response | null {
  const host = loopbackHost(request.headers.get("host"));
  const fetchSite = request.headers.get("sec-fetch-site")?.toLowerCase();
  if (!host || fetchSite === "cross-site") {
    return Response.json({
      error: { code: "CROSS_SITE_REQUEST", message: "仅接受同源本机请求" },
    }, { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      const parsed = new URL(origin);
      const originHost = loopbackHost(parsed.host);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:")
        || !originHost
        || originHost.host !== host.host) {
        throw new Error("cross-site");
      }
    } catch {
      return Response.json({
        error: { code: "CROSS_SITE_REQUEST", message: "仅接受同源本机请求" },
      }, { status: 403, headers: { "Cache-Control": "no-store" } });
    }
  }
  return null;
}

function sessionFromRequest(request: Request): LocalSession | null {
  const cookies = request.headers.get("cookie") ?? "";
  for (const part of cookies.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === SESSION_COOKIE && SESSION_PATTERN.test(rest.join("="))) {
      return { id: rest.join("="), setCookie: false };
    }
  }
  const browserRequest = request.headers.has("origin")
    || request.headers.has("sec-fetch-site")
    || request.headers.has("sec-fetch-mode");
  return browserRequest ? { id: randomBytes(32).toString("hex"), setCookie: true } : null;
}

function ownerKey(clientId: string, session: LocalSession | null): string {
  if (!session) return clientId;
  return createHash("sha256").update(`shiye-task-owner-v1\0${session.id}\0${clientId}`).digest("hex");
}

function claimLegacyRows(clientId: string, owner: string): void {
  if (clientId === owner) return;
  const db = getDb();
  db.transaction(() => {
    db.prepare("UPDATE tasks SET client_id = ? WHERE client_id = ?").run(owner, clientId);
    db.prepare("UPDATE term_check_requests SET client_id = ? WHERE client_id = ?").run(owner, clientId);
  })();
}

export const rejectCrossSiteRead = rejectCrossSiteWrite;

export async function withLocalOwner(
  request: Request,
  clientId: string,
  handler: (owner: string, legacyClientId?: string) => Response | Promise<Response>,
  options?: { migrateLegacy?: boolean },
): Promise<Response> {
  const session = sessionFromRequest(request);
  const owner = ownerKey(clientId, session);
  let response: Response;
  try {
    if (options?.migrateLegacy) claimLegacyRows(clientId, owner);
    response = await handler(owner, session ? clientId : undefined);
  } catch (reason) {
    response = await apiResponse(() => {
      throw reason;
    });
  }
  if (session?.setCookie) {
    response.headers.append(
      "Set-Cookie",
      `${SESSION_COOKIE}=${session.id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`,
    );
  }
  return response;
}

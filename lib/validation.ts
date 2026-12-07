import { ERROR_CODES, type ErrorCode } from "@/lib/errors";

export const MAX_DURATION_SEC = 1800;

export type LinkValidation =
  | {
      ok: true;
      kind: "bvid" | "av" | "short";
      bvid: string | null;
      normalizedUrl: string;
    }
  | { ok: false; code: typeof ERROR_CODES.INVALID_URL; message: string };

export function validateBilibiliLink(input: string, messages: Record<ErrorCode, string>): LinkValidation {
  const value = input.trim();
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") throw new Error("protocol");
    url.search = "";
    url.hash = "";

    if (["bilibili.com", "m.bilibili.com", "www.bilibili.com"].includes(url.hostname.toLowerCase())) {
      const bvMatch = url.pathname.match(/^\/video\/(BV[0-9A-Za-z]{10})\/?$/i);
      if (bvMatch) {
        return {
          ok: true,
          kind: "bvid",
          bvid: `BV${bvMatch[1].slice(2)}`,
          normalizedUrl: `https://www.bilibili.com/video/BV${bvMatch[1].slice(2)}`,
        };
      }
      const avMatch = url.pathname.match(/^\/video\/av(\d+)\/?$/i);
      if (avMatch) {
        return {
          ok: true,
          kind: "av",
          bvid: `av${avMatch[1]}`,
          normalizedUrl: `https://www.bilibili.com/video/av${avMatch[1]}`,
        };
      }
    }

    if (url.hostname.toLowerCase() === "b23.tv" && /^\/[0-9A-Za-z]+\/?$/.test(url.pathname)) {
      return { ok: true, kind: "short", bvid: null, normalizedUrl: url.toString() };
    }
  } catch {
  }

  return { ok: false, code: ERROR_CODES.INVALID_URL, message: messages.INVALID_URL };
}

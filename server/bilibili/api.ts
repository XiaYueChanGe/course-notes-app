import { z } from "zod";
import { ERROR_MESSAGES } from "@/lib/errors";
import { validateBilibiliLink } from "@/lib/validation";
import { ApiError } from "@/server/errors";
import { BILIBILI_HEADERS, fetchWithTimeout } from "@/server/http";
import { simplifyTranscriptSegments, SimplifiedChineseConversionError } from "@/server/simplified-chinese";
import type { TranscriptSegment } from "@/lib/db/schema";

const viewResponseSchema = z.object({
  code: z.number(),
  message: z.string().optional(),
  data: z.object({
    bvid: z.string(),
    title: z.string(),
    owner: z.object({ name: z.string() }),
    duration: z.number().optional(),
    cid: z.number().optional(),
    pages: z.array(z.object({ cid: z.number() })),
  }).optional(),
});

const playerResponseSchema = z.object({
  code: z.number(),
  message: z.string().optional(),
  data: z.object({
    subtitle: z.object({
      subtitles: z.array(z.object({
        lan: z.string(),
        subtitle_url: z.string(),
      })).optional(),
    }).optional(),
  }).optional(),
});

const subtitleSchema = z.object({
  body: z.array(z.object({
    from: z.number().nonnegative(),
    to: z.number().nonnegative(),
    content: z.string(),
  })).optional(),
});

export interface VideoInfo {
  bvid: string;
  title: string;
  ownerName: string;
  durationSec: number;
  cid: number;
}

function isAllowedRedirectHost(hostname: string): boolean {
  return ["b23.tv", "bilibili.com", "www.bilibili.com", "m.bilibili.com"].includes(hostname.toLowerCase());
}

export async function resolveBilibiliUrl(input: string): Promise<ReturnType<typeof validateBilibiliLink>> {
  const initial = validateBilibiliLink(input, ERROR_MESSAGES);
  if (!initial.ok || initial.kind !== "short") return initial;

  let current = initial.normalizedUrl;
  for (let hop = 0; hop < 3; hop += 1) {
    let response = await fetchWithTimeout(current, {
      method: "HEAD",
      headers: BILIBILI_HEADERS,
      redirect: "manual",
    }, 5000);
    let location = response.headers.get("location");
    if (!location) {
      response = await fetchWithTimeout(current, {
        method: "GET",
        headers: BILIBILI_HEADERS,
        redirect: "manual",
      }, 5000);
      location = response.headers.get("location");
    }
    if (!location) {
      throw new ApiError("INVALID_URL", 400, "短链未返回可识别的 B 站跳转地址");
    }
    const target = new URL(location, current);
    if (target.protocol !== "https:" || !isAllowedRedirectHost(target.hostname)) {
      throw new ApiError("INVALID_URL", 400, "短链跳转目标不在 B 站域名白名单内");
    }
    const validated = validateBilibiliLink(target.toString(), ERROR_MESSAGES);
    if (validated.ok && validated.kind !== "short") return validated;
    if (!validated.ok || validated.kind !== "short") {
      throw new ApiError("INVALID_URL", 400);
    }
    current = validated.normalizedUrl;
  }
  throw new ApiError("INVALID_URL", 400, "短链跳转超过 3 跳，已停止解析");
}

export async function fetchVideoInfo(input: string): Promise<VideoInfo> {
  const validated = await resolveBilibiliUrl(input);
  if (!validated.ok || !validated.bvid) throw new ApiError("INVALID_URL", 400);

  const identifier = validated.kind === "av"
    ? `aid=${encodeURIComponent(validated.bvid.slice(2))}`
    : `bvid=${encodeURIComponent(validated.bvid)}`;
  let response: Response;
  try {
    response = await fetchWithTimeout(
      `https://api.bilibili.com/x/web-interface/view?${identifier}`,
      { headers: BILIBILI_HEADERS, cache: "no-store" },
    );
  } catch (reason) {
    throw new ApiError("BILIBILI_UNAVAILABLE", 503, undefined, undefined,
      reason instanceof Error ? reason.message : String(reason));
  }
  if (!response.ok) {
    throw new ApiError("BILIBILI_UNAVAILABLE", 503, undefined, undefined,
      `B 站 view HTTP ${response.status}`);
  }
  const parsed = viewResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new ApiError("BILIBILI_UNAVAILABLE", 503, "B 站返回了无法识别的视频信息");
  }
  if (parsed.data.code !== 0 || !parsed.data.data) {
    const raw = `B 站 view code=${parsed.data.code} message=${parsed.data.message ?? "无"}`;
    throw new ApiError("VIDEO_NOT_FOUND", 404, undefined, undefined, raw);
  }
  const data = parsed.data.data;
  if (data.pages.length > 1) {
    throw new ApiError("UNSUPPORTED_MULTI_PART", 422, undefined, { parts: data.pages.length });
  }
  if (typeof data.duration !== "number" || !Number.isFinite(data.duration)) {
    throw new ApiError("DURATION_UNKNOWN", 422);
  }
  if (data.duration > 1800) {
    const minutes = Math.floor(data.duration / 60);
    const seconds = Math.floor(data.duration % 60);
    throw new ApiError(
      "VIDEO_TOO_LONG",
      422,
      `视频实际时长 ${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}，超过 30 分钟上限`,
      { durationSec: data.duration },
    );
  }
  const cid = data.pages[0]?.cid ?? data.cid;
  if (!cid) throw new ApiError("VIDEO_NOT_FOUND", 404, "视频缺少可用的 CID");
  return {
    bvid: data.bvid,
    title: data.title,
    ownerName: data.owner.name,
    durationSec: data.duration,
    cid,
  };
}

export async function fetchPublicSubtitles(info: VideoInfo): Promise<TranscriptSegment[]> {
  const response = await fetchWithTimeout(
    `https://api.bilibili.com/x/player/v2?bvid=${encodeURIComponent(info.bvid)}&cid=${info.cid}`,
    { headers: BILIBILI_HEADERS, cache: "no-store" },
  );
  if (response.status === 403) {
    throw new ApiError("SUBTITLE_FORBIDDEN", 503, undefined, undefined, "B 站 player/v2 HTTP 403");
  }
  if (!response.ok) {
    throw new ApiError("BILIBILI_UNAVAILABLE", 503, undefined, undefined,
      `B 站 player/v2 HTTP ${response.status}`);
  }
  const parsed = playerResponseSchema.safeParse(await response.json());
  if (!parsed.success) throw new ApiError("BILIBILI_UNAVAILABLE", 503, "字幕接口返回结构无法识别");
  if (parsed.data.code !== 0) {
    if (parsed.data.code === -403) {
      throw new ApiError("SUBTITLE_FORBIDDEN", 503, undefined, undefined,
        `B 站 player/v2 code=${parsed.data.code} message=${parsed.data.message ?? "无"}`);
    }
    throw new ApiError("BILIBILI_UNAVAILABLE", 503, undefined, undefined,
      `B 站 player/v2 code=${parsed.data.code} message=${parsed.data.message ?? "无"}`);
  }
  const subtitles = parsed.data.data?.subtitle?.subtitles ?? [];
  const selected = subtitles.find((item) => item.lan === "zh-CN")
    ?? subtitles.find((item) => item.lan === "zh-Hans")
    ?? subtitles.find((item) => item.lan.startsWith("zh"));
  if (!selected) {
    throw new ApiError("NO_SUBTITLE", 422, undefined, undefined,
      `B 站公开字幕列表为空；player/v2 code=${parsed.data.code}`);
  }

  const subtitleUrl = new URL(selected.subtitle_url, "https://aisubtitle.hdslb.com");
  if (subtitleUrl.protocol !== "https:" || subtitleUrl.hostname !== "aisubtitle.hdslb.com") {
    throw new ApiError("NO_SUBTITLE", 422, "字幕地址不在允许的公开字幕域名内");
  }
  const subtitleResponse = await fetchWithTimeout(subtitleUrl, {
    headers: BILIBILI_HEADERS,
    cache: "no-store",
  });
  if (subtitleResponse.status === 403) {
    throw new ApiError("SUBTITLE_FORBIDDEN", 503, undefined, undefined, "公开字幕文件 HTTP 403");
  }
  if (!subtitleResponse.ok) {
    throw new ApiError("BILIBILI_UNAVAILABLE", 503, undefined, undefined,
      `公开字幕文件 HTTP ${subtitleResponse.status}`);
  }
  const subtitle = subtitleSchema.safeParse(await subtitleResponse.json());
  if (!subtitle.success || !subtitle.data.body || subtitle.data.body.length === 0) {
    throw new ApiError("NO_SUBTITLE", 422, undefined, undefined, "公开字幕 body 为空或结构无效");
  }
  const segments = subtitle.data.body
    .filter((item) => item.content.trim().length > 0)
    .map((item, index) => ({
      i: index,
      start: item.from,
      end: item.to,
      text: item.content.trim(),
      lowConfidence: false,
    }));
  if (segments.length === 0) throw new ApiError("NO_SUBTITLE", 422, "公开字幕没有有效文本");
  try {
    return simplifyTranscriptSegments(segments);
  } catch (reason) {
    if (reason instanceof SimplifiedChineseConversionError) {
      throw new ApiError("SIMPLIFIED_CHINESE_FAILED", 503, undefined, undefined, reason.message);
    }
    throw reason;
  }
}

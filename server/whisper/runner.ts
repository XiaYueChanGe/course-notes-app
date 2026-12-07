import { spawn } from "node:child_process";
import path from "node:path";
import { z } from "zod";
import type { TranscriptSegment } from "@/lib/db/schema";
import { TMP_DIR } from "@/server/db";
import { ApiError } from "@/server/errors";
import { SimplifiedChineseConversionError, toSimplifiedChinese } from "@/server/simplified-chinese";
import { OperationCancelledError } from "@/server/task-control";

const AVG_LOGPROB_LOW_CONFIDENCE = -0.6; // 平均对数概率低于此值时，要求人工校对。
const NO_SPEECH_PROB_LOW_CONFIDENCE = 0.5; // 无语音概率高于此值时，要求人工校对。

const segmentMessageSchema = z.object({
  type: z.literal("segment"),
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
  text: z.string(),
  avg_logprob: z.number(),
  no_speech_prob: z.number(),
});

export function finalizeWhisperSegment(message: unknown): Omit<TranscriptSegment, "i"> {
  const segment = segmentMessageSchema.parse(message);
  return {
    start: segment.start,
    end: segment.end,
    text: toSimplifiedChinese(segment.text),
    lowConfidence: segment.avg_logprob < AVG_LOGPROB_LOW_CONFIDENCE
      || segment.no_speech_prob > NO_SPEECH_PROB_LOW_CONFIDENCE,
  };
}

export async function runWhisper({
  python,
  url,
  model,
  onProgress,
  shouldCancel,
}: {
  python: string;
  url: string;
  model: string;
  onProgress: (percent: number) => void;
  shouldCancel: () => boolean;
}): Promise<{ segments: TranscriptSegment[]; elapsedSec?: number; audioSec?: number }> {
  return new Promise((resolve, reject) => {
    const script = path.join(process.cwd(), "worker", "whisper_worker.py");
    const env = { SHIYE_TMP_DIR: TMP_DIR } as unknown as NodeJS.ProcessEnv;
    for (const key of [
      "PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "LANG", "LC_ALL", "WHISPER_BEAM",
      "USERPROFILE", "HOME", "HOMEDRIVE", "HOMEPATH", "HF_HOME", "HF_HUB_CACHE",
      "HF_HUB_OFFLINE", "TRANSFORMERS_CACHE",
    ]) {
      const sourceKey = Object.keys(process.env).find((candidate) => candidate.toUpperCase() === key);
      if (sourceKey && process.env[sourceKey] !== undefined) env[key] = process.env[sourceKey];
    }
    const child = spawn(python, [script], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const segments: TranscriptSegment[] = [];
    let stdout = "";
    let stderr = "";
    let protocolError: Error | null = null;
    let receivedDone = false;
    let elapsedSec: number | undefined;
    let audioSec: number | undefined;
    let cancelled = false;
    let settled = false;

    function appendStderr(chunk: string): void {
      stderr = `${stderr}${chunk}`.slice(-4000);
    }

    function terminateChild(): void {
      if (process.platform === "win32" && child.pid) {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      } else {
        child.kill("SIGTERM");
      }
    }

    function fail(error: Error): void {
      if (settled) return;
      settled = true;
      clearInterval(cancelTimer);
      terminateChild();
      reject(error);
    }

    const cancelTimer = setInterval(() => {
      if (!shouldCancel()) return;
      cancelled = true;
      clearInterval(cancelTimer);
      terminateChild();
    }, 5000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      const lines = stdout.split(/\r?\n/);
      stdout = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let message: { type?: string; percent?: number; code?: string; message?: string; elapsed_sec?: number; audio_sec?: number };
        try {
          message = JSON.parse(line) as typeof message;
        } catch {
          appendStderr(`${line}\n`);
          continue;
        }
        if (message.type === "progress" && typeof message.percent === "number") {
          onProgress(message.percent);
        } else if (message.type === "segment") {
          let finalized: Omit<TranscriptSegment, "i">;
          try {
            finalized = finalizeWhisperSegment(message);
          } catch (reason) {
            if (reason instanceof SimplifiedChineseConversionError) {
              fail(new ApiError(
                "WHISPER_FAILED",
                503,
                "Whisper 转写结果简体转换失败",
                undefined,
                reason.message,
              ));
              return;
            }
            appendStderr(`${reason instanceof Error ? reason.message : String(reason)}\n`);
            continue;
          }
          segments.push({ i: segments.length, ...finalized });
        } else if (message.type === "error") {
          protocolError = new Error(message.message ?? "Whisper 执行失败");
        } else if (message.type === "done") {
          receivedDone = true;
          elapsedSec = message.elapsed_sec;
          audioSec = message.audio_sec;
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", appendStderr);
    child.on("error", (reason) => {
      if (settled) return;
      settled = true;
      clearInterval(cancelTimer);
      reject(new ApiError(
        "WHISPER_FAILED",
        503,
        `Whisper 子进程启动失败：${reason.message}`,
        undefined,
        reason.message,
      ));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearInterval(cancelTimer);
      if (cancelled) {
        reject(new OperationCancelledError());
      } else if (protocolError) {
        reject(new ApiError(
          "WHISPER_FAILED",
          503,
          protocolError.message,
          undefined,
          `${protocolError.message}${stderr ? `；${stderr}` : ""}`,
        ));
      } else if (receivedDone && segments.length === 0) {
        reject(new ApiError("WHISPER_FAILED", 503, "未识别到语音内容（可能是纯音乐、静音或无人声）"));
      } else if (code !== 0 && segments.length === 0 && !receivedDone) {
        reject(new ApiError(
          "WHISPER_FAILED",
          503,
          `Whisper 子进程退出码 ${code}：${stderr.slice(-300)}`,
          undefined,
          stderr,
        ));
      } else {
        resolve({ segments, elapsedSec, audioSec });
      }
    });

    child.stdin.write(`${JSON.stringify({ url, model, language: "zh" })}\n`);
    child.stdin.end();
  });
}

import { existsSync } from "node:fs";
import { spawn } from "node:child_process";

const DSH_PYTHON = [
  "C:",
  "Users",
  "76342",
  ".dsh",
  "dsh-runtimes",
  "dsh-primary-runtime",
  "dependencies",
  "python",
  "python.exe",
].join("\\");
const CACHE_MS = 10 * 60 * 1000;

export interface WhisperHealth {
  available: boolean;
  missing: string[];
  python: string | null;
}

let cached: { checkedAt: number; promise: Promise<WhisperHealth> } | null = null;
let inFlight: Promise<WhisperHealth> | null = null;
let lastResult: WhisperHealth | null = null;

function pythonCandidate(): string {
  if (process.env.WHISPER_PYTHON) return process.env.WHISPER_PYTHON;
  if (existsSync(DSH_PYTHON)) return DSH_PYTHON;
  return "python";
}

function commandSucceeds(command: string, args: string[], timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { stdio: "ignore", windowsHide: true });
    } catch {
      resolve(false);
      return;
    }
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok && !timedOut);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      finish(false);
    }, timeoutMs);
    child.once("error", () => finish(false));
    child.once("exit", (code) => finish(code === 0));
  });
}

function pythonImport(python: string, module: string, timeoutMs: number): Promise<boolean> {
  return commandSucceeds(python, ["-c", `import ${module}`], timeoutMs);
}

async function probe(timeoutMs: number): Promise<WhisperHealth> {
  const python = pythonCandidate();
  const interpreter = await pythonImport(python, "sys", timeoutMs);
  if (!interpreter) {
    return { available: false, missing: ["python 解释器"], python: null };
  }
  const [fasterWhisper, ytDlp, ffmpeg] = await Promise.all([
    pythonImport(python, "faster_whisper", timeoutMs),
    pythonImport(python, "yt_dlp", timeoutMs),
    commandSucceeds("ffmpeg", ["-version"], timeoutMs),
  ]);
  const missing: string[] = [];
  if (!fasterWhisper) missing.push("faster_whisper(python 包)");
  if (!ytDlp) missing.push("yt_dlp");
  if (!ffmpeg) missing.push("ffmpeg");
  return { available: missing.length === 0, missing, python };
}

export function getWhisperHealthSnapshot(): WhisperHealth {
  return lastResult ?? { available: false, missing: ["正在检测 Whisper 依赖"], python: null };
}

export function getWhisperHealth(force = false, timeoutMs = 10_000): Promise<WhisperHealth> {
  if (inFlight) return inFlight;
  if (!force && cached && Date.now() - cached.checkedAt < CACHE_MS) return cached.promise;
  const pending = probe(timeoutMs).then((result) => {
    lastResult = result;
    return result;
  }).catch(() => {
    const result = { available: false, missing: ["Whisper 依赖探测失败"], python: null };
    lastResult = result;
    return result;
  });
  inFlight = pending;
  cached = { checkedAt: Date.now(), promise: pending };
  void pending.then(() => {
    if (inFlight === pending) inFlight = null;
  });
  return pending;
}

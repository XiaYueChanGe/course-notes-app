import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";

const KEY_PATTERN = /^SHIYE_WORKER_SECRET[ \t]*=[ \t]*(.*)$/gm;
const WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function secretValue(raw) {
  const value = raw.trim();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const closing = value.lastIndexOf(quote);
    if (closing > 0) return value.slice(1, closing).trim();
  }
  return value.split(/\s+#/, 1)[0].trim();
}

export function existingSecret(text) {
  KEY_PATTERN.lastIndex = 0;
  const matches = [...text.matchAll(KEY_PATTERN)];
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const value = secretValue(matches[index][1]);
    if (value) return value;
  }
  return "";
}

function acquireLock(envLocal) {
  const lockPath = `${envLocal}.lock`;
  const startedAt = Date.now();
  while (true) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
        return fd;
      } catch (error) {
        closeSync(fd);
        unlinkSync(lockPath);
        throw error;
      }
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let stale = false;
      try {
        const lock = JSON.parse(readFileSync(lockPath, "utf8"));
        if (!Number.isInteger(lock.pid) || lock.pid <= 0 || !Number.isFinite(lock.at)) {
          stale = true;
        } else if (Date.now() - lock.at > 5000) {
          stale = true;
        } else {
          try {
            process.kill(lock.pid, 0);
          } catch (probeError) {
            stale = probeError.code === "ESRCH";
          }
        }
      } catch {
        stale = true;
      }
      if (stale) {
        try {
          unlinkSync(lockPath);
        } catch (unlinkError) {
          if (unlinkError.code !== "ENOENT") throw unlinkError;
        }
        continue;
      }
      const remaining = 2000 - (Date.now() - startedAt);
      if (remaining <= 0) throw new Error(`无法获取 secret 文件锁：${lockPath}`);
      Atomics.wait(WAIT_ARRAY, 0, 0, Math.min(200, remaining));
    }
  }
}

export function ensureWorkerSecret({ envLocal, envExample, log }) {
  let lockFd;
  try {
    lockFd = acquireLock(envLocal);
    if (!existsSync(envLocal)) copyFileSync(envExample, envLocal);
    const text = readFileSync(envLocal, "utf8");
    const existing = existingSecret(text);
    if (existing) return existing;
    const secret = randomBytes(32).toString("hex");
    KEY_PATTERN.lastIndex = 0;
    if (KEY_PATTERN.test(text)) {
      const eol = text.includes("\r\n") ? "\r\n" : "\n";
      const lines = text.split(/\r?\n/);
      const placeholder = /^SHIYE_WORKER_SECRET[ \t]*=/;
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        if (placeholder.test(lines[index])) {
          lines[index] = `SHIYE_WORKER_SECRET=${secret}`;
          break;
        }
      }
      writeFileSync(envLocal, lines.join(eol), "utf8");
    } else {
      const prefix = text.length === 0 || text.endsWith("\n") ? "" : "\n";
      appendFileSync(envLocal, `${prefix}SHIYE_WORKER_SECRET=${secret}\n`, "utf8");
    }
    return secret;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log(`无法写入 .env.local：${reason}`);
    throw new Error(`无法写入 .env.local：${reason}。请关闭占用进程、移除只读属性，并确认目录可写后重试。`);
  } finally {
    if (lockFd !== undefined) {
      try {
        closeSync(lockFd);
        unlinkSync(`${envLocal}.lock`);
      } catch {
      }
    }
  }
}

export function assertWorkerSecretStable(options) {
  const first = ensureWorkerSecret(options);
  const before = readFileSync(options.envLocal, "utf8");
  const second = ensureWorkerSecret(options);
  const after = readFileSync(options.envLocal, "utf8");
  const count = (text) => (text.match(/^SHIYE_WORKER_SECRET[ \t]*=/gm) ?? []).length;
  if (first !== second || before.split("\n").length !== after.split("\n").length || count(after) !== 1) {
    throw new Error("SHIYE_WORKER_SECRET 持久化自检失败");
  }
  const cases = [
    ["SHIYE_WORKER_SECRET=abc", "abc"],
    ["SHIYE_WORKER_SECRET=abc # 注释", "abc"],
    ["SHIYE_WORKER_SECRET=\"abc # def\"", "abc # def"],
    ["SHIYE_WORKER_SECRET='abc # def' # 注释", "abc # def"],
  ];
  for (const [text, expected] of cases) {
    if (existingSecret(text) !== expected) throw new Error("SHIYE_WORKER_SECRET 解析自检失败");
  }
  return true;
}

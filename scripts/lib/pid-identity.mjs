import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

export function normalizeCommandLine(value) {
  return String(value ?? "")
    .replaceAll("/", "\\")
    .replaceAll('"', "")
    .replaceAll("'", "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function getProcessIdentity(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return null;
  if (process.platform !== "win32") {
    try {
      process.kill(numericPid, 0);
      return {
        pid: numericPid,
        processStartedAt: null,
        commandLine: "",
        fingerprint: "",
        processName: "",
      };
    } catch {
      return null;
    }
  }
  const script = `[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $p=Get-CimInstance Win32_Process -Filter "ProcessId=${numericPid}" -ErrorAction SilentlyContinue; if($p){[PSCustomObject]@{pid=[int]$p.ProcessId;processStartedAt=$p.CreationDate.ToUniversalTime().ToString("o");commandLine=[string]$p.CommandLine;processName=[string]$p.Name} | ConvertTo-Json -Compress}`;
  const result = spawnSync("powershell", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0 || !result.stdout.trim()) return null;
  try {
    const identity = JSON.parse(result.stdout);
    return {
      ...identity,
      fingerprint: normalizeCommandLine(identity.commandLine),
    };
  } catch {
    return null;
  }
}

export function readPidIdentity(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

export function evaluatePidIdentity(record) {
  const pid = Number(record?.pid);
  const current = getProcessIdentity(pid);
  if (!current) return { matches: false, reason: "PROCESS_NOT_FOUND", current: null };
  if (!record.processStartedAt || !record.commandLine) {
    return { matches: false, reason: "IDENTITY_FIELDS_MISSING", current };
  }
  if (current.processStartedAt !== record.processStartedAt) {
    return { matches: false, reason: "START_TIME_MISMATCH", current };
  }
  const actualFingerprint = normalizeCommandLine(current.commandLine);
  const expectedFingerprint = normalizeCommandLine(record.fingerprint || record.commandLine);
  if (!actualFingerprint.includes("start.mjs") || actualFingerprint !== expectedFingerprint) {
    return { matches: false, reason: "COMMAND_LINE_MISMATCH", current };
  }
  return { matches: true, reason: "MATCH", current };
}

export function writePidIdentity(filePath, extra = {}) {
  const identity = getProcessIdentity(process.pid);
  if (!identity || !identity.processStartedAt || !identity.commandLine) {
    throw new Error("无法取得当前启动进程的身份指纹");
  }
  const record = {
    pid: process.pid,
    processStartedAt: identity.processStartedAt,
    commandLine: identity.commandLine,
    fingerprint: identity.fingerprint,
    ...extra,
  };
  writeFileSync(filePath, JSON.stringify(record), { flag: "wx" });
  return record;
}

if (process.argv[1]?.endsWith("pid-identity.mjs") && process.argv[2] === "verify") {
  const filePath = process.argv[3];
  try {
    const result = evaluatePidIdentity(readPidIdentity(filePath));
    console.log(JSON.stringify(result));
    process.exitCode = result.matches ? 0 : 2;
  } catch (error) {
    console.log(JSON.stringify({ matches: false, reason: "PID_FILE_INVALID", error: String(error) }));
    process.exitCode = 2;
  }
}

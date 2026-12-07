import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { ensureWorkerSecret } from "./worker-secret.mjs";
import {
  evaluatePidIdentity,
  readPidIdentity,
  writePidIdentity,
} from "./lib/pid-identity.mjs";
import { startupTestConfig } from "./lib/startup-test.mjs";
import { healthReadiness, readHealthResponse } from "./lib/health-check.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
process.chdir(ROOT);
const STARTUP_TEST = startupTestConfig(ROOT);

const IS_WIN = process.platform === "win32";
const NODE = process.execPath;
const NPM = IS_WIN ? "npm.cmd" : "npm";
const NEXT_BIN = path.join(ROOT, "node_modules", "next", "dist", "bin", "next");
const TSX_CLI = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const BUILD_ID_FILE = path.join(ROOT, ".next", "BUILD_ID");
const ENV_LOCAL = STARTUP_TEST.envLocal;
const ENV_EXAMPLE = path.join(ROOT, ".env.example");
const APP_URL = `http://127.0.0.1:${STARTUP_TEST.port}`;
const OLLAMA_EXE = path.join(ROOT, "tools", "ollama", "ollama.exe");
const OLLAMA_MODELS_DIR = path.join(ROOT, "tools", "ollama-models");
const OLLAMA_TAGS_URL = "http://127.0.0.1:11434/api/tags";
const DATA_DIR = STARTUP_TEST.dataDir;
const PID_FILE = path.join(DATA_DIR, "app.pid");
const LAUNCH_ERROR_FILE = path.join(DATA_DIR, "launch-error.txt");
const LAUNCH_HISTORY_FILE = path.join(DATA_DIR, "launch-errors.log");
const LAST_EXIT_FILE = path.join(DATA_DIR, "last-exit.json");
const EXPECTED_STOP_FILE = path.join(DATA_DIR, "expected-stop.flag");
const WORKER_STATUS_FILE = path.join(DATA_DIR, "worker-status.json");
const LOG_PATH_FILE = path.join(DATA_DIR, "log-path.txt");
const LOG_FALLBACK_FILE = path.join(DATA_DIR, "log-fallback.txt");
const STARTUP_WARNING_FILE = path.join(DATA_DIR, "startup-warning.txt");
const STARTUP_STAGE_FILE = path.join(DATA_DIR, "startup-stage.json");
const READY_FILE = path.join(DATA_DIR, "ready.flag");
const DIAGNOSTIC = process.argv.includes("--diagnostic");
const INSTANCE_ID = randomUUID();
let buildId = existsSync(BUILD_ID_FILE) ? readFileSync(BUILD_ID_FILE, "utf8").trim() : "";

const children = [];
let stopping = false;
let pidWritten = false;
let workerRestartTimer;
let workerRestartCount = 0;

// E2 启动早期 trace（可诊断新 launcher 停在哪一步），独立于既有 logs/app-*.log。
const LAUNCH_TRACE_FILE = path.join(DATA_DIR, "launch-trace.log");
function appendLaunchTrace(event, detail = "") {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const line = `${isoNow()} pid=${process.pid} ${event}${detail ? ` ${detail}` : ""}\n`;
    if (existsSync(LAUNCH_TRACE_FILE) && statSync(LAUNCH_TRACE_FILE).size > 1024 * 1024) {
      const previous = readFileSync(LAUNCH_TRACE_FILE, "utf8");
      writeFileSync(LAUNCH_TRACE_FILE, previous.slice(-256 * 1024), "utf8");
    }
    appendFileSync(LAUNCH_TRACE_FILE, line, "utf8");
  } catch {
    // trace 失败不影响启动
  }
}
function localDateStamp() {
  const now = new Date();
  return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
}

function localStageStartedAt() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
}

let logPath = path.join(STARTUP_TEST.logDir, `app-${localDateStamp()}.log`);
let usingFallbackLog = false;

function isoNow() {
  const now = new Date();
  const offsetMinutes = -now.getTimezoneOffset();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const hours = String(Math.floor(Math.abs(offsetMinutes) / 60)).padStart(2, "0");
  const minutes = String(Math.abs(offsetMinutes) % 60).padStart(2, "0");
  return `${local.toISOString().slice(0, 23)}${sign}${hours}:${minutes}`;
}

function writeStartupWarning(kind, text) {
  writeFileSync(STARTUP_WARNING_FILE, JSON.stringify({
    kind,
    at: localStageStartedAt(),
    text,
  }), "utf8");
}

function writeStartupStage(stage, detail = "") {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(STARTUP_STAGE_FILE, JSON.stringify({
    stage,
    stageStartedAt: localStageStartedAt(),
    detail,
    instanceId: INSTANCE_ID,
    buildId,
  }), "utf8");
}

function updatePidBuildId() {
  if (!pidWritten || !existsSync(PID_FILE)) return;
  const record = readPidIdentity(PID_FILE);
  writeFileSync(PID_FILE, JSON.stringify({ ...record, buildId }), "utf8");
}

function appendLog(message) {
  if (process.env.SHIYE_LOG_REDIRECT === "1") return;
  const line = `${isoNow()} ${message}\n`;
  try {
    mkdirSync(path.dirname(logPath), { recursive: true });
    appendFileSync(logPath, line, "utf8");
  } catch (error) {
    if (STARTUP_TEST.enabled) {
      console.error(`[拾页] 隔离测试日志写入失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (!usingFallbackLog) {
      const primary = logPath;
      usingFallbackLog = true;
      logPath = path.join(process.env.LOCALAPPDATA || ROOT, "shiye", "logs", path.basename(logPath));
      try {
        mkdirSync(path.dirname(logPath), { recursive: true });
        appendFileSync(logPath, `${isoNow()} 日志目录不可写：${primary}；已回退到 ${logPath}\n`, "utf8");
        appendFileSync(logPath, line, "utf8");
        writeFileSync(LOG_FALLBACK_FILE, `${logPath}\n${error instanceof Error ? error.message : String(error)}\n`, "utf8");
        writeFileSync(LOG_PATH_FILE, `${logPath}\n`, "utf8");
        console.error(`[拾页] 日志目录不可写，实际日志位置：${logPath}`);
      } catch (fallbackError) {
        console.error(`[拾页] 日志写入失败：${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`);
      }
    } else {
      console.error(`[拾页] 日志写入失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function log(message) {
  console.log(`${isoNow()} [拾页] ${message}`);
  appendLog(`[拾页] ${message}`);
}

function logExternal(name, chunk) {
  for (const line of String(chunk).split(/\r?\n/)) {
    if (!line.trim()) continue;
    console.log(`${isoNow()} ${name}: ${line}`);
    appendLog(`${name}: ${line}`);
  }
}

function recordError(message) {
  mkdirSync(DATA_DIR, { recursive: true });
  const at = isoNow();
  writeFileSync(LAUNCH_ERROR_FILE, `\uFEFF${message}\n${at}\n`, "utf8");
  appendFileSync(LAUNCH_HISTORY_FILE, `${at} ${message}\n`, "utf8");
  log(`错误：${message}`);
}

function stopAll(except) {
  if (stopping) return;
  stopping = true;
  if (workerRestartTimer) clearTimeout(workerRestartTimer);
  if (workerHealthTimer) clearInterval(workerHealthTimer);
  for (const child of children) {
    if (child === except || child.exitCode !== null) continue;
    if (IS_WIN && child.pid) {
      const result = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      if (result.error || result.status !== 0) {
        log(`终止子进程 ${child.pid} 失败：${result.error ? result.error.message : `taskkill 退出码 ${result.status}`}`);
      }
    } else {
      child.kill("SIGTERM");
    }
  }
}

function cleanupStaleWorkers() {
  if (!IS_WIN) return;
  const excluded = new Set([process.pid, ...children.map((child) => child.pid).filter((pid) => typeof pid === "number")]);
  const escapedRoot = ROOT.replace(/'/g, "''");
  const script = [
    "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)",
    `$root='${escapedRoot}'`,
    `$excluded=@(${[...excluded].join(",")})`,
    "$procs = Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($root) -and $_.CommandLine -match 'worker[\\\\/]index\\.ts' -and ($excluded -notcontains $_.ProcessId) }",
    "foreach ($proc in $procs) { Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue }",
    "$procs | ForEach-Object { [string]$_.ProcessId }",
  ].join("; ");
  const result = spawnSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8", windowsHide: true });
  if (result.error || result.status !== 0) {
    log(`清理残留 Worker 失败：${result.error ? result.error.message : result.stderr.trim() || `退出码 ${result.status}`}`);
    return;
  }
  const stalePids = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (stalePids.length > 0) log(`已终止 ${stalePids.length} 个残留 Worker 进程：PID ${stalePids.join(", ")}`);
}

function releasePidLock() {
  if (!pidWritten) return;
  try {
    if (existsSync(PID_FILE)) {
      const lock = readPidIdentity(PID_FILE);
      if (Number(lock.pid) !== process.pid) return;
      unlinkSync(PID_FILE);
    }
    if (existsSync(READY_FILE)) {
      const ready = readPidIdentity(READY_FILE);
      if (ready.instanceId === INSTANCE_ID) unlinkSync(READY_FILE);
    }
    writeStartupStage("stopped", "启动器已停止");
  } catch {
  }
}

function fail(message) {
  appendLaunchTrace("fail", message);
  stopAll(null);
  releasePidLock();
  recordError(message);
  process.exit(1);
}

async function runCommandProgress(command, args, label) {
  log(label);
  const child = spawn(IS_WIN ? [command, ...args].join(" ") : command, IS_WIN ? [] : args, {
    cwd: ROOT,
    shell: IS_WIN,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: {
      ...process.env,
      ...(existsSync(path.join(ROOT, "whisper-venv", "Scripts", "python.exe"))
        ? { PYTHON: path.join(ROOT, "whisper-venv", "Scripts", "python.exe") }
        : {}),
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --max-old-space-size=8192`.trim(),
    },
  });
  let lastLine = "等待输出";
  let lastUpdate = Date.now();
  const progress = setInterval(() => {
    if (Date.now() - lastUpdate >= 2000) {
      log(`${label}进行中，最近一行：${lastLine}`);
      lastUpdate = Date.now();
    }
  }, 1000);
  child.stdout.on("data", (chunk) => {
    const lines = String(chunk).split(/\r?\n/).filter((line) => line.trim());
    if (lines.length > 0) lastLine = lines.at(-1).slice(0, 300);
    logExternal(label, chunk);
  });
  child.stderr.on("data", (chunk) => {
    const lines = String(chunk).split(/\r?\n/).filter((line) => line.trim());
    if (lines.length > 0) lastLine = lines.at(-1).slice(0, 300);
    logExternal(label, chunk);
  });
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  clearInterval(progress);
  if (code !== 0) throw new Error(`${label}失败，退出码 ${code}`);
}

function ensureEnv() {
  if (existsSync(ENV_LOCAL)) return;
  if (!existsSync(ENV_EXAMPLE)) fail("缺少 .env.example，无法生成配置模板。");
  copyFileSync(ENV_EXAMPLE, ENV_LOCAL);
  log("已生成 .env.local。若需要 AI 笔记，请填写 DEEPSEEK_API_KEY 与 DEEPSEEK_MODEL；可在“设置”页查看真实连通性。");
}

async function ensureDeps() {
  if (existsSync(NEXT_BIN) && existsSync(TSX_CLI)) return;
  writeStartupStage("deps", "首次安装依赖，约 1–3 分钟");
  log("未检测到依赖，正在执行 npm ci；安装期间会持续显示最近一行输出。");
  openSplash("deps");
  await runCommandProgress(NPM, ["ci"], "安装依赖（首次约 1–3 分钟）");
  openSplash("starting");
}

// 缺陷 A：测试专用脚本不参与生产重建判定（与 package-manifest.mjs 排除口径一致）。
// 运行时/打包相关文件仍计入：start.mjs、lib/**、dev.mjs、ensure-secret.mjs、worker-secret.mjs、package-manifest.mjs、build-package.mjs、安装*.bat。
function isTestOnlyScript(relativePath) {
  const lower = relativePath.replaceAll("\\", "/").toLowerCase();
  if (lower === "scripts/init-test-profile.mjs") return true;
  if (lower === "scripts/test-worker.mjs") return true;
  if (lower === "scripts/known-failures.json") return true;
  if (lower.startsWith("scripts/verify-")) return true;
  if (lower.startsWith("scripts/capture-")) return true;
  if (lower.startsWith("tests/")) return true;
  return false;
}

function latestSourceMtime() {
  const roots = ["app", "components", "lib", "server", "worker", "scripts"];
  let latest = 0;
  function visit(target) {
    const relative = path.relative(ROOT, target);
    if (isTestOnlyScript(relative)) return;
    const stat = statSync(target);
    if (stat.isFile()) {
      latest = Math.max(latest, stat.mtimeMs);
      return;
    }
    for (const entry of readdirSync(target)) visit(path.join(target, entry));
  }
  for (const root of roots) {
    if (existsSync(path.join(ROOT, root))) visit(path.join(ROOT, root));
  }
  for (const file of ["package.json", "package-lock.json", "next.config.ts", "tsconfig.json"]) {
    if (existsSync(path.join(ROOT, file))) latest = Math.max(latest, statSync(path.join(ROOT, file)).mtimeMs);
  }
  return latest;
}

function cleanDevBuildOutput() {
  const devOutput = path.join(ROOT, ".next", "dev");
  if (!existsSync(devOutput)) return;
  rmSync(devOutput, { recursive: true, force: true });
  log("已清理 .next/dev，避免开发类型进入生产构建。");
}

async function ensureBuild() {
  if (STARTUP_TEST.enabled) {
    if (!existsSync(BUILD_ID_FILE)) throw new Error("隔离启动测试需要已有生产构建，请先执行 npm run build");
    return;
  }
  if (!existsSync(BUILD_ID_FILE)) {
    writeStartupStage("build", "需要重新构建，约 30–60 秒");
    log("需要重新构建：未检测到生产构建。首次构建约 30–60 秒，请稍候。");
    openSplash("building");
    cleanDevBuildOutput();
    await runCommandProgress(NPM, ["run", "build"], "构建生产版本（约 30–60 秒）");
    buildId = readFileSync(BUILD_ID_FILE, "utf8").trim();
    updatePidBuildId();
    openSplash("starting");
    return;
  }
  const builtAt = statSync(BUILD_ID_FILE).mtimeMs;
  const sourceAt = latestSourceMtime();
  if (builtAt < sourceAt) {
    writeStartupStage("build", "检测到源码更新，正在重建，约 30–60 秒");
    log("检测到源码更新，正在重建（约 30–60 秒）。");
    openSplash("building");
    cleanDevBuildOutput();
    await runCommandProgress(NPM, ["run", "build"], "重建生产版本（约 30–60 秒）");
    buildId = readFileSync(BUILD_ID_FILE, "utf8").trim();
    updatePidBuildId();
    openSplash("starting");
  }
}

function findEdge() {
  const onPath = spawnSync("where", ["msedge"], { stdio: "ignore", windowsHide: true });
  if (onPath.status === 0) return "msedge";
  const candidates = [
    process.env.PROGRAMFILES ? path.join(process.env.PROGRAMFILES, "Microsoft", "Edge", "Application", "msedge.exe") : null,
    process.env["PROGRAMFILES(X86)"] ? path.join(process.env["PROGRAMFILES(X86)"], "Microsoft", "Edge", "Application", "msedge.exe") : null,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Microsoft", "Edge", "Application", "msedge.exe") : null,
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function spawnForBrowser(command, args) {
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      });
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      child.on("error", () => done(false));
      setTimeout(() => {
        child.unref();
        done(true);
      }, 1200);
    } catch {
      resolve(false);
    }
  });
}

async function openUrl(url, recordFailure = true) {
  if (process.env.SHIYE_SIMULATE_BROWSER_FAILURE === "1") return false;
  if (process.env.SHIYE_NO_BROWSER === "1") return true;
  if (IS_WIN) {
    const edge = findEdge();
    if (edge && await spawnForBrowser(edge, [`--app=${url}`, "--window-size=1440,900"])) return true;
    if (await spawnForBrowser("cmd", ["/c", "start", "", url])) return true;
  } else if (process.platform === "darwin") {
    if (await spawnForBrowser("open", [url])) return true;
  } else if (await spawnForBrowser("xdg-open", [url])) return true;
  if (recordFailure) {
    recordError(`BROWSER_OPEN_FAILED：Edge 与默认浏览器均无法打开。请手动点击或复制 ${APP_URL}`);
  } else {
    log(`无法自动打开 ${url}，请手动打开。`);
  }
  return false;
}

function openSplash(stage) {
  const splash = `${encodeURI(`file:///${path.join(ROOT, "splash.html").replaceAll("\\", "/")}`)}#${stage}`;
  return openUrl(splash, false);
}

async function openBrowser() {
  const opened = await openUrl(APP_URL, false);
  if (opened) return true;
  const message = `BROWSER_OPEN_FAILED：Edge 与默认浏览器均无法打开。请手动点击或复制 ${APP_URL}`;
  log(message);
  appendFileSync(LAUNCH_HISTORY_FILE, `${isoNow()} ${message}\n`, "utf8");
  writeStartupWarning("browser", message);
  await openSplash("failed");
  return false;
}

function healthMatchesInstance(payload) {
  return payload?.instanceId === INSTANCE_ID && payload?.buildId === buildId;
}

async function readHealth(timeoutMs) {
  return readHealthResponse(`${APP_URL}/api/health`, timeoutMs);
}

function portOwner() {
  if (!IS_WIN) return null;
  const script = `[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $c=Get-NetTCPConnection -LocalPort ${STARTUP_TEST.port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if($c){$p=Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)"; if($p){[PSCustomObject]@{pid=[int]$c.OwningProcess;processName=[string]$p.Name;commandLine=[string]$p.CommandLine} | ConvertTo-Json -Compress}}`;
  const result = spawnSync("powershell", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0 || !result.stdout.trim()) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

// 缺陷 B：只在本应用进程时才清理——命令行同时含项目根路径与 next start / start.mjs / worker/index.ts。
// 注：Windows 下 next start 的命令行形如 `"next" start`（bin 名带引号），故以 bin 路径匹配。
function isOursAppProcess(commandLine) {
  if (!commandLine) return false;
  const cmd = commandLine.toLowerCase().replaceAll("\\", "/");
  const rootLower = ROOT.toLowerCase().replaceAll("\\", "/");
  if (!cmd.includes(rootLower)) return false;
  return cmd.includes("next start") || cmd.includes("next/dist/bin/next") || cmd.includes("start.mjs") || cmd.includes("worker/index.ts");
}

function portDiagnosticCommand(pid) {
  return `Get-NetTCPConnection -LocalPort ${STARTUP_TEST.port} -State Listen; Get-Process -Id ${pid}`;
}

async function precheckPort() {
  const owner = portOwner();
  if (!owner) return;
  const health = await readHealth(1500);
  // 缺陷 E：与 PID 文件记录的实例比对（不是本次新 INSTANCE_ID），已有实例不杀。
  let recorded = null;
  try {
    if (existsSync(PID_FILE)) recorded = readPidIdentity(PID_FILE);
  } catch {
    recorded = null;
  }
  const matchesRecorded = Boolean(
    health?.ok && recorded
    && health.payload?.instanceId === recorded.instanceId
    && health.payload?.buildId === recorded.buildId,
  );
  if (matchesRecorded) {
    writeFileSync(READY_FILE, JSON.stringify({ instanceId: recorded.instanceId, buildId: recorded.buildId, readyAt: isoNow() }), "utf8");
    log("已有实例在运行，已刷新就绪标记并打开窗口");
    await openBrowser();
    process.exit(0);
  }
  if (isOursAppProcess(owner.commandLine)) {
    // 本应用孤儿/僵尸：清理并轮询等待端口释放后继续启动。
    log(`识别为本应用孤儿并已清理：PID ${owner.pid}（${owner.processName}）`);
    const killed = spawnSync("taskkill", ["/PID", String(owner.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    if (killed.error || killed.status !== 0) {
      fail(`清理本应用孤儿进程失败：PID ${owner.pid}，taskkill 退出码 ${killed.status ?? killed.error?.message}。排查命令：${portDiagnosticCommand(owner.pid)}`);
    }
    const start = Date.now();
    while (Date.now() - start < 8000) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (!portOwner()) {
        log("端口已释放，继续启动");
        return;
      }
    }
    fail(`本应用孤儿清理后端口未释放：PID ${owner.pid}。排查命令：${portDiagnosticCommand(owner.pid)}`);
  }
  const description = STARTUP_TEST.enabled ? `端口 ${STARTUP_TEST.port} 被占用` : "端口 3000 被占用";
  fail(`${description}：PID ${owner.pid}，进程 ${owner.processName}（另一个实例或非拾页进程，不会擅自杀其他程序）。排查命令：${portDiagnosticCommand(owner.pid)}`);
}

async function waitForServer(timeoutMs = 30000) {
  const start = Date.now();
  let lastDetail = "尚未收到健康响应";
  while (Date.now() - start < timeoutMs) {
    const health = await readHealth(2000);
    if (health.ok) {
      const readiness = healthReadiness(health.payload, INSTANCE_ID, buildId);
      if (readiness.ready) {
        log(`健康检查通过：HTTP ${health.status}，数据库与 Worker 就绪，耗时 ${health.elapsedMs}ms`);
        return true;
      }
      if (!healthMatchesInstance(health.payload)) {
        lastDetail = `INSTANCE_MISMATCH，期望 ${INSTANCE_ID}/${buildId}，实际 ${health.payload?.instanceId ?? "缺失"}/${health.payload?.buildId ?? "缺失"}`;
      } else if (readiness.reason === "DB_NOT_READY") {
        lastDetail = "DB_NOT_READY，数据库健康检查未通过";
      } else {
        lastDetail = `WORKER_NOT_READY，lastHeartbeat=${health.payload?.worker?.lastHeartbeat ?? "缺失"}`;
      }
    } else {
      lastDetail = `${health.reason}，${health.errorMessage}`;
    }
    log(`健康检查未就绪：${lastDetail}；本次耗时 ${health.elapsedMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
  log(`健康检查等待 ${Date.now() - start}ms 后超时；最后结果：${lastDetail}`);
  return false;
}

async function localModelReachable() {
  try {
    const response = await fetch(OLLAMA_TAGS_URL, { signal: AbortSignal.timeout(1000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function startLocalModel() {
  if (STARTUP_TEST.enabled) {
    log("隔离启动测试：不启动或探测本机模型服务");
    return;
  }
  if (process.env.SHIYE_LOCAL_MODEL === "off") {
    log("本机模型服务已由 SHIYE_LOCAL_MODEL=off 禁用");
    return;
  }
  if (!existsSync(OLLAMA_EXE)) {
    log("未检测到 Ollama，跳过本机模型服务");
    return;
  }
  if (await localModelReachable()) {
    log("检测到本机模型服务已在运行。");
    return;
  }
  log("正在启动本机模型服务…");
  const child = spawn(OLLAMA_EXE, ["serve"], {
    env: { ...process.env, OLLAMA_MODELS: OLLAMA_MODELS_DIR },
    stdio: "ignore",
    windowsHide: true,
    detached: false,
  });
  children.push(child);
  child.on("error", () => log("本机模型服务未就绪"));
  child.on("exit", () => {
    if (!stopping) log("本机模型服务已退出");
  });
  const startedAt = Date.now();
  while (Date.now() - startedAt < 20_000) {
    if (await localModelReachable()) {
      log("本机模型服务已就绪");
      return;
    }
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  log("本机模型服务未就绪");
}

function writeWorkerStatus(state, detail) {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(WORKER_STATUS_FILE, JSON.stringify({
    state,
    restartAttempts: workerRestartCount,
    detail,
    at: isoNow(),
  }), "utf8");
}

// D45：Worker 自动重启后 worker-status.json 停留在 starting/ restarting。
// 轻量轮询 /api/health，worker.alive=true（重启的 Worker 已写入心跳）时写回 running。
let workerHealthTimer;
function startWorkerHealthPolling() {
  if (workerHealthTimer) clearInterval(workerHealthTimer);
  workerHealthTimer = setInterval(async () => {
    if (stopping) {
      clearInterval(workerHealthTimer);
      workerHealthTimer = undefined;
      return;
    }
    try {
      const health = await readHealth(2000);
      if (health?.ok && health.payload?.worker?.alive === true) {
        writeWorkerStatus("running", "Worker 心跳已恢复");
        clearInterval(workerHealthTimer);
        workerHealthTimer = undefined;
      }
    } catch {
      // 瞬时探测失败，下一轮再试
    }
  }, 5000);
}

function exitReason(code) {
  if (code === 1073807364) return "进程被外部终止（0x40010004）";
  return `退出码 ${code ?? "未知"}`;
}

function recordUnexpectedExit(name, code) {
  const record = { name, code, reason: exitReason(code), at: isoNow(), expected: false };
  writeFileSync(LAST_EXIT_FILE, JSON.stringify(record), "utf8");
  appendFileSync(LAUNCH_HISTORY_FILE, `${record.at} ${name} 异常退出：${record.reason}\n`, "utf8");
}

function workerArguments() {
  return STARTUP_TEST.enabled
    ? [STARTUP_TEST.workerScript]
    : [TSX_CLI, "worker/index.ts"];
}

function launch(name, command, args, env) {
  const child = spawn(command, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  children.push(child);
  child.stdout.on("data", (chunk) => logExternal(name, chunk));
  child.stderr.on("data", (chunk) => logExternal(name, chunk));
  child.on("error", (error) => {
    if (stopping) return;
    recordUnexpectedExit(name, null);
    fail(`${name}无法启动：${error.message}`);
  });
  child.on("exit", (code) => {
    if (stopping) return;
    recordUnexpectedExit(name, code);
    if (name === "Worker") {
      if (workerRestartCount < 3) {
        workerRestartCount += 1;
        const delaySeconds = workerRestartCount * 2;
        writeWorkerStatus("restarting", exitReason(code));
        startWorkerHealthPolling();
        log(`Worker 意外退出（${exitReason(code)}），${delaySeconds} 秒后进行第 ${workerRestartCount}/3 次重启。`);
        workerRestartTimer = setTimeout(() => {
          if (stopping) return;
          log(`正在重启 Worker（第 ${workerRestartCount}/3 次）…`);
          writeWorkerStatus("starting", "自动重启");
          launch("Worker", NODE, workerArguments(), env);
        }, STARTUP_TEST.workerRestartDelayMs ?? delaySeconds * 1000);
      } else {
        writeWorkerStatus("failed", exitReason(code));
        fail(`Worker 连续 3 次重启失败，任务 Worker 未运行。最后原因：${exitReason(code)}`);
      }
      return;
    }
    stopAll(child);
    releasePidLock();
    fail(`${name}已退出（${exitReason(code)}），请查看日志。`);
  });
  return child;
}

function pruneRelaunchLogs() {
  const directory = STARTUP_TEST.logDir;
  if (!existsSync(directory)) return;
  const stale = readdirSync(directory)
    .filter((name) => /^app-\d{8}-relaunch-.*\.log$/.test(name))
    .map((name) => ({ name, mtimeMs: statSync(path.join(directory, name)).mtimeMs }))
    .sort((left, right) => right.mtimeMs - left.mtimeMs)
    .slice(20);
  for (const file of stale) {
    try {
      unlinkSync(path.join(directory, file.name));
    } catch (error) {
      log(`旧 relaunch 日志清理失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

async function acquirePidLock() {
  while (true) {
    if (existsSync(PID_FILE)) {
      try {
        const result = evaluatePidIdentity(readPidIdentity(PID_FILE));
        if (result.matches) {
          pruneRelaunchLogs();
          const running = readPidIdentity(PID_FILE);
          // 缺陷 C：已在运行分支必须先验证服务就绪（instanceId+buildId 匹配），未就绪不得写 ready.flag。
          const confirmReady = async () => {
            const health = await readHealth(2000);
            // 与 PID 文件记录的实例比对（不是本次启动的新 INSTANCE_ID）。
            return health?.ok
              && health.payload?.instanceId === running.instanceId
              && health.payload?.buildId === running.buildId;
          };
          if (await confirmReady()) {
            writeFileSync(READY_FILE, JSON.stringify({
              instanceId: running.instanceId,
              buildId: running.buildId,
              readyAt: isoNow(),
            }), "utf8");
            writeFileSync(STARTUP_STAGE_FILE, JSON.stringify({
              stage: "ready",
              stageStartedAt: localStageStartedAt(),
              detail: `已在运行（PID ${running.pid}）`,
              instanceId: running.instanceId,
              buildId: running.buildId,
            }), "utf8");
            log(`已在运行（PID ${running.pid}），已刷新就绪标记并打开窗口`);
            await openBrowser();
            return false;
          }
          // 对方仍在启动：最多等 15 秒（每 500ms 一次）；未就绪不写 ready.flag、不写 launch-error.txt。
          const start = Date.now();
          while (Date.now() - start < 15_000) {
            await new Promise((resolve) => setTimeout(resolve, 500));
            if (await confirmReady()) {
              writeFileSync(READY_FILE, JSON.stringify({
                instanceId: running.instanceId,
                buildId: running.buildId,
                readyAt: isoNow(),
              }), "utf8");
              writeFileSync(STARTUP_STAGE_FILE, JSON.stringify({
                stage: "ready",
                stageStartedAt: localStageStartedAt(),
                detail: `已在运行（PID ${running.pid}）`,
                instanceId: running.instanceId,
                buildId: running.buildId,
              }), "utf8");
              log(`已在运行（PID ${running.pid}），已刷新就绪标记并打开窗口`);
              await openBrowser();
              return false;
            }
          }
          log("另一实例正在启动，请稍候再试（未确认就绪，未写入 ready.flag）");
          process.exitCode = 1;
          return false;
        }
        log(`PID 文件身份不匹配（${result.reason}），按残留处理；不会终止其他进程。`);
        writeStartupWarning("previous-exit", `上次 PID 文件身份不匹配（${result.reason}），已按残留处理。`);
      } catch {
        log("PID 文件无法解析，按残留处理；不会终止其他进程。");
      }
      unlinkSync(PID_FILE);
    }
    try {
      writePidIdentity(PID_FILE, { instanceId: INSTANCE_ID, buildId });
      pidWritten = true;
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

function checkPreviousExit() {
  if (existsSync(EXPECTED_STOP_FILE)) {
    unlinkSync(EXPECTED_STOP_FILE);
    if (existsSync(LAST_EXIT_FILE)) unlinkSync(LAST_EXIT_FILE);
    return;
  }
  if (!existsSync(LAST_EXIT_FILE)) return;
  try {
    const previous = JSON.parse(readFileSync(LAST_EXIT_FILE, "utf8"));
    if (!previous.expected) {
      const warning = `上次异常退出，原因：${previous.name} ${previous.reason}，时间 ${previous.at}`;
      log(warning);
      writeStartupWarning("previous-exit", warning);
    }
  } catch {
    log("上次异常退出记录无法解析。");
  } finally {
    // 一次性消费：无论解析成功与否都删除，避免每次启动重复弹窗。
    try { unlinkSync(LAST_EXIT_FILE); } catch {}
  }
}

async function main() {
  appendLaunchTrace("start", `argv=${process.argv.join(" ")} cwd=${process.cwd()}`);
  mkdirSync(DATA_DIR, { recursive: true });
  if (DIAGNOSTIC) log("诊断模式：日志输出到控制台。");
  if (process.env.SHIYE_LOG_REDIRECT === "1" && existsSync(LOG_PATH_FILE)) {
    const vbsLogPath = readFileSync(LOG_PATH_FILE, "utf8").split(/\r?\n/, 1)[0].trim();
    if (vbsLogPath) {
      logPath = vbsLogPath;
      usingFallbackLog = path.dirname(logPath) !== path.join(ROOT, "logs");
    }
  }
  appendLog("[拾页] 启动日志初始化");
  writeFileSync(LOG_PATH_FILE, `${logPath}\n`, "utf8");
  if (process.env.SHIYE_NO_BROWSER === "1") {
    log("浏览器模式：SHIYE_NO_BROWSER=1，跳过打开浏览器并视为成功。");
  }
  if (process.env.SHIYE_SIMULATE_BROWSER_FAILURE === "1") {
    log("浏览器模式：SHIYE_SIMULATE_BROWSER_FAILURE=1，模拟打开失败但保持服务运行。");
  }
  if (existsSync(STARTUP_WARNING_FILE)) unlinkSync(STARTUP_WARNING_FILE);
  appendLaunchTrace("acquirePidLock:begin");
  if (!await acquirePidLock()) return;
  appendLaunchTrace("acquirePidLock:acquired");
  if (existsSync(LAUNCH_ERROR_FILE)) unlinkSync(LAUNCH_ERROR_FILE);
  if (existsSync(READY_FILE)) unlinkSync(READY_FILE);
  if (existsSync(STARTUP_STAGE_FILE)) unlinkSync(STARTUP_STAGE_FILE);
  checkPreviousExit();
  ensureEnv();
  appendLaunchTrace("ensureEnv:done");
  process.loadEnvFile(ENV_LOCAL);
  appendLaunchTrace("precheckPort:begin");
  await precheckPort();
  appendLaunchTrace("precheckPort:done");
  await ensureDeps();
  await ensureBuild();
  writeStartupStage("starting", "启动 Next 与 Worker");
  const workerEnv = {
    SHIYE_WORKER_SECRET: ensureWorkerSecret({ envLocal: ENV_LOCAL, envExample: ENV_EXAMPLE, log }),
    SHIYE_INSTANCE_ID: INSTANCE_ID,
    SHIYE_BUILD_ID: buildId,
    ...(STARTUP_TEST.enabled ? { SHIYE_DATA_DIR: DATA_DIR } : {}),
  };
  writeWorkerStatus("starting", "启动 Worker");
  cleanupStaleWorkers();
  log(`启动服务：${APP_URL}`);
  launch("Next", NODE, [NEXT_BIN, "start", "-H", "127.0.0.1", "-p", String(STARTUP_TEST.port)], workerEnv);
  launch("Worker", NODE, workerArguments(), workerEnv);
  appendLaunchTrace("launch:next-worker");
  void startLocalModel();
  const ready = await waitForServer();
  appendLaunchTrace("waitForServer", ready ? "ready" : "timeout");
  if (!ready) {
    fail("服务启动超时，或端口健康响应不是本实例。请查看日志。");
  }
  writeWorkerStatus("running", "健康检查通过");
  writeFileSync(READY_FILE, JSON.stringify({ instanceId: INSTANCE_ID, buildId, readyAt: isoNow() }), "utf8");
  log("服务已就绪，正在打开浏览器…");
  await openBrowser();
  log("需要停止时，双击『停止拾页.vbs』。");
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stopAll(null);
    releasePidLock();
    process.exit(0);
  });
}

function handleFatalException(error) {
  appendLaunchTrace("fatal", error instanceof Error ? error.stack || error.message : String(error));
  try {
    stopAll(null);
    releasePidLock();
    recordError(`启动器异常：${error instanceof Error ? error.stack || error.message : String(error)}`);
  } finally {
    process.exit(1);
  }
}

function handleUnhandledRejection(error) {
  const message = `未处理的 Promise 拒绝：${error instanceof Error ? error.stack || error.message : String(error)}`;
  appendLaunchTrace("unhandledRejection", message);
  try {
    log(message);
    appendFileSync(LAUNCH_HISTORY_FILE, `${isoNow()} ${message}\n`, "utf8");
    writeStartupWarning("unhandled", message);
  } catch (writeError) {
    console.error(`[拾页] 记录未处理拒绝失败：${writeError instanceof Error ? writeError.message : String(writeError)}`);
  }
}

process.on("uncaughtException", handleFatalException);
process.on("unhandledRejection", handleUnhandledRejection);

const expectedStopWatcher = setInterval(() => {
  if (!existsSync(EXPECTED_STOP_FILE)) return;
  stopAll(null);
  releasePidLock();
  process.exit(0);
}, 500);
expectedStopWatcher.unref();

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});

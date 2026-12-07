import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPackageManifest, summarizePackageManifest } from "./package-manifest.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE = path.join(ROOT, "release");
const CACHE = path.join(RELEASE, ".cache");
const STAGE = path.join(RELEASE, "stage");
const APP_DIR = path.join(STAGE, "拾页课程笔记助手");
const ZIP_PATH = path.join(STAGE, "拾页课程笔记助手.zip");
const EXE_STAGE = path.join(RELEASE, "exe-stage");
const EXE_PATH = path.join(RELEASE, "拾页课程笔记助手_安装包.exe");
const NODE_VERSION = "v22.22.2";
const NODE_ZIP = path.join(CACHE, `node-${NODE_VERSION}-win-x64.zip`);
const NODE_URL = `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-win-x64.zip`;
const TAR = "C:\\Windows\\System32\\tar.exe";
const IEXPRESS = "C:\\Windows\\System32\\iexpress.exe";
const BUILD_ID = path.join(ROOT, ".next", "BUILD_ID");

function log(message) {
  console.log(`[打包] ${message}`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    stdio: "inherit",
    shell: options.shell ?? process.platform === "win32",
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !options.allowed?.includes(result.status)) {
    throw new Error(`${path.basename(command)} 执行失败，退出码 ${result.status}`);
  }
}

function mb(file) {
  return `${(statSync(file).size / 1024 / 1024).toFixed(1)} MB`;
}

function ensureBuild() {
  if (existsSync(BUILD_ID)) {
    log("检测到生产构建，跳过 npm run build。");
    return;
  }
  log("未检测到生产构建，正在构建...");
  run("npm.cmd", ["run", "build"]);
}

async function ensureNodeRuntime() {
  mkdirSync(CACHE, { recursive: true });
  if (!existsSync(NODE_ZIP)) {
    log(`下载便携版 Node.js ${NODE_VERSION} ...`);
    const response = await fetch(NODE_URL);
    if (!response.ok) throw new Error(`下载 Node.js 失败：HTTP ${response.status}`);
    writeFileSync(NODE_ZIP, Buffer.from(await response.arrayBuffer()));
  } else {
    log("复用已缓存的 Node.js 运行时。");
  }

  const runtime = path.join(APP_DIR, "runtime");
  const extractDir = path.join(CACHE, "node-extract");
  mkdirSync(extractDir, { recursive: true });
  mkdirSync(runtime, { recursive: true });

  let nodeFolder = readdirSync(extractDir).find(
    (entry) => entry.startsWith("node-") && existsSync(path.join(extractDir, entry, "node.exe")),
  );
  if (!nodeFolder) {
    log("解压 Node.js 运行时...");
    run(TAR, ["-xf", NODE_ZIP, "-C", extractDir], { shell: false });
    nodeFolder = readdirSync(extractDir).find(
      (entry) => entry.startsWith("node-") && existsSync(path.join(extractDir, entry, "node.exe")),
    );
  } else {
    log("复用已解压的 Node.js 运行时。");
  }
  if (!nodeFolder) throw new Error("解压后未找到 Node.js 目录。");
  cpSync(path.join(extractDir, nodeFolder), runtime, { recursive: true, force: true });
}

function copySources() {
  mkdirSync(APP_DIR, { recursive: true });
  const manifest = createPackageManifest({ root: ROOT, requireBuild: true });
  log(`按明确白名单复制 ${manifest.length} 个文件...`);
  for (const relative of manifest) {
    const target = path.join(APP_DIR, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(path.join(ROOT, relative), target);
  }
  const packagedBuildId = path.join(APP_DIR, ".next", "BUILD_ID");
  utimesSync(packagedBuildId, new Date(), new Date());

  copyFileSync(
    path.join(ROOT, "scripts", "安装Whisper依赖.bat"),
    path.join(APP_DIR, "安装Whisper依赖.bat"),
  );

  mkdirSync(path.join(APP_DIR, "data"), { recursive: true });
  writeFileSync(path.join(APP_DIR, "data", ".gitkeep"), "");

  writeFileSync(
    path.join(APP_DIR, "使用说明.txt"),
    [
      "拾页（测试版）· 网络课程笔记助手（异地安装包）",
      "",
      "1. 双击「启动拾页.vbs」，脚本会自动检查配置、无终端窗口地启动 Next 与 worker，并打开浏览器。",
      "2. 首次启动会生成 .env.local。若要使用 AI 笔记，请填写 DEEPSEEK_API_KEY 与 DEEPSEEK_MODEL。",
      "3. 若需要处理无字幕视频，运行「安装Whisper依赖.bat」，并确保 ffmpeg 已加入 PATH。",
      "4. 数据保存在浏览器 IndexedDB；迁移数据请在“设置”页导出/导入 JSON。",
      "5. 停止服务：双击「停止拾页.vbs」；排障时使用 scripts\\诊断启动（会显示终端）.bat，会保留控制台窗口。",
      "",
      "本包内置便携版 Node.js 22.22.2，无需在目标机器安装 Node。",
      "不包含真实 API Key、浏览器数据、任务队列数据、日志、缓存或重复模型归档。",
      "交付形态为 zip 安装包；exe 安装包可能因构建环境缺失无法生成，zip 完整可用。",
    ].join("\r\n"),
  );
}

function buildZip() {
  if (existsSync(ZIP_PATH)) rmSync(ZIP_PATH, { force: true });
  log("生成 zip 安装包...");
  run(TAR, ["-a", "-c", "-f", ZIP_PATH, "-C", STAGE, "拾页课程笔记助手"], { shell: false });
  log(`zip 完成：${mb(ZIP_PATH)}`);
}

function buildExe() {
  rmSync(EXE_STAGE, { recursive: true, force: true });
  mkdirSync(EXE_STAGE, { recursive: true });
  copyFileSync(ZIP_PATH, path.join(EXE_STAGE, "拾页课程笔记助手.zip"));
  copyFileSync(path.join(ROOT, "scripts", "安装.bat"), path.join(EXE_STAGE, "安装.bat"));
  writeFileSync(
    path.join(EXE_STAGE, "使用说明.txt"),
    "双击安装包exe，按提示安装。安装程序会解压到 %LOCALAPPDATA%\\Programs\\拾页课程笔记助手，并在桌面创建快捷方式。\r\n",
  );

  if (process.platform !== "win32" || !existsSync(IEXPRESS)) {
    log("当前环境无法生成 exe，已保留 zip 安装包。");
    return;
  }

  if (existsSync(EXE_PATH)) rmSync(EXE_PATH, { force: true });

  const sed = [
    "[Version]",
    "Class=IEXPRESS",
    "SEDVersion=3",
    "[Options]",
    "PackagePurpose=InstallApp",
    "ShowInstallProgramWindow=0",
    "HideExtractAnimation=1",
    "UseLongFileName=1",
    "InsideCompressed=0",
    "CAB_FixedSize=0",
    "CAB_ResvCodeSigning=0",
    "RebootMode=N",
    "InstallPrompt=%InstallPrompt%",
    "DisplayLicense=%DisplayLicense%",
    "FinishMessage=%FinishMessage%",
    "TargetName=%TargetName%",
    "FriendlyName=%FriendlyName%",
    "AppLaunched=%AppLaunched%",
    "PostInstallCmd=%PostInstallCmd%",
    "AdminQuietInstCmd=%AdminQuietInstCmd%",
    "UserQuietInstCmd=%UserQuietInstCmd%",
    "SourceFiles=SourceFiles",
    "[Strings]",
    "InstallPrompt=",
    "DisplayLicense=",
    "FinishMessage=",
    `TargetName=${EXE_PATH}`,
    "FriendlyName=拾页（测试版）安装包",
    'AppLaunched=cmd.exe /d /s /c ""安装.bat""',
    "PostInstallCmd=<None>",
    "AdminQuietInstCmd=",
    "UserQuietInstCmd=",
    'FILE0="安装.bat"',
    'FILE1="拾页课程笔记助手.zip"',
    "[SourceFiles]",
    `SourceFiles0=${EXE_STAGE}`,
    "[SourceFiles0]",
    "%FILE0%=",
    "%FILE1%=",
  ].join("\r\n");

  const sedPath = path.join(EXE_STAGE, "package.sed");
  writeFileSync(sedPath, sed, "utf8");

  log("生成 exe 安装包...");
  try {
    run(IEXPRESS, ["/n", "/q", "/m", sedPath], { cwd: EXE_STAGE, shell: false });
  } catch (error) {
    log(`exe 生成失败，已保留 zip 安装包：${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  if (existsSync(EXE_PATH)) {
    log(`exe 完成：${mb(EXE_PATH)}`);
  } else {
    log("exe 未生成，已保留 zip 安装包。");
  }
}

async function main() {
  if (process.argv.includes("--dry-run")) {
    const manifest = createPackageManifest({ root: ROOT, requireBuild: false });
    const summary = summarizePackageManifest({ root: ROOT, entries: manifest });
    console.log(JSON.stringify({
      mode: "dry-run",
      files: manifest.length,
      bytes: summary.totalBytes,
      buildReady: manifest.includes(".next/BUILD_ID"),
      ollamaIncluded: manifest.includes("tools/ollama/ollama.exe"),
      modelManifestCount: manifest.filter((file) => file.startsWith("tools/ollama-models/manifests-v2/")).length,
      topDirectories: summary.topDirectories.slice(0, 12),
      duplicateDependencies: summary.duplicateDependencies,
      warnings: summary.warnings,
    }, null, 2));
    for (const warning of summary.warnings) console.warn(`[打包警告] ${warning}`);
    if (process.argv.includes("--list")) {
      for (const file of manifest) console.log(file);
    }
    return;
  }
  log("开始打包拾页异地安装包。");
  ensureBuild();
  rmSync(STAGE, { recursive: true, force: true });
  mkdirSync(STAGE, { recursive: true });
  await ensureNodeRuntime();
  copySources();
  buildZip();
  buildExe();
  log(`全部完成，输出目录：${RELEASE}`);
}

main().catch((error) => {
  console.error("[打包] 失败：", error instanceof Error ? error.message : error);
  process.exit(1);
});

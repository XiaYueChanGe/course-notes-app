import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

const SOURCE_DIRECTORIES = [
  "assets",
  "app",
  "components",
  "lib",
  "public",
  "scripts",
  "server",
  "worker",
  "tools/ollama",
  "tools/ollama-models",
  ".next",
];

const ROOT_FILES = [
  "package.json",
  "package-lock.json",
  "next.config.ts",
  "tsconfig.json",
  "eslint.config.mjs",
  "README.md",
  "AGENTS.md",
  ".env.example",
  "splash.html",
  "启动拾页.vbs",
  "停止拾页.vbs",
];

const FORBIDDEN_EXTENSIONS = new Set([
  ".aac", ".backup", ".bak", ".db", ".flac", ".gguf", ".log", ".m4a", ".mp3", ".mp4",
  ".old", ".opus", ".orig", ".part", ".rej", ".shm", ".sqlite", ".sqlite3", ".temp", ".tmp",
  ".tsbuildinfo", ".wal", ".wav", ".webm",
]);

export function isForbiddenPackagePath(relativePath) {
  const normalized = relativePath.replaceAll("\\", "/");
  const lower = normalized.toLowerCase();
  const parts = lower.split("/");
  const basename = parts.at(-1) ?? "";
  if (parts.includes(".git") || parts.includes(".cache")) return true;
  // 测试/验收脚本不进发行包（D34-6）
  if (lower.startsWith("scripts/verify-") || lower.startsWith("scripts/capture-")) return true;
  if (lower === "scripts/init-test-profile.mjs" || lower === "scripts/test-worker.mjs" || lower === "scripts/known-failures.json") return true;
  if (lower === ".next/dev" || lower.startsWith(".next/dev/")) return true;
  if (lower === ".next/cache" || lower.startsWith(".next/cache/")) return true;
  if (basename === ".env" || (basename.startsWith(".env.") && basename !== ".env.example")) return true;
  if (basename.endsWith("~") || basename.endsWith("-wal") || basename.endsWith("-shm")) return true;
  if (lower.startsWith("tools/ollama/") && lower.endsWith(".zip")) return true;
  return FORBIDDEN_EXTENSIONS.has(path.posix.extname(lower));
}

function walk(root, relative, entries, skipNestedDependencies = false) {
  if (isForbiddenPackagePath(relative)) return;
  let children;
  try {
    children = readdirSync(path.join(root, relative), { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  children.sort((left, right) => left.name.localeCompare(right.name));
  for (const child of children) {
    const childPath = relative ? `${relative}/${child.name}` : child.name;
    if (skipNestedDependencies && child.name === "node_modules") continue;
    if (isForbiddenPackagePath(childPath)) continue;
    const absolute = path.join(root, childPath);
    if (child.isSymbolicLink()) {
      const realRoot = realpathSync(root);
      const realTarget = realpathSync(absolute);
      const outside = path.relative(realRoot, realTarget);
      if (outside.startsWith("..") || path.isAbsolute(outside)) {
        throw new Error(`发行包符号链接不能指向项目外部：${childPath}`);
      }
      const stat = statSync(absolute);
      if (stat.isDirectory()) walk(root, childPath, entries, skipNestedDependencies);
      else if (stat.isFile()) entries.push(childPath.replaceAll("\\", "/"));
    } else if (child.isDirectory()) walk(root, childPath, entries, skipNestedDependencies);
    else if (child.isFile()) entries.push(childPath.replaceAll("\\", "/"));
  }
}

function resolveLockedPackage(packages, name, from) {
  let current = from;
  while (true) {
    const candidate = `${current ? `${current}/` : ""}node_modules/${name}`;
    if (packages[candidate]) return candidate;
    if (!current) return null;
    current = current.replace(/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+$/, "");
  }
}

function supportsCurrentPlatform(metadata) {
  const matches = (values, current) => {
    if (!Array.isArray(values) || values.length === 0) return true;
    const positive = values.filter((value) => !value.startsWith("!"));
    return positive.length > 0 ? positive.includes(current) : !values.includes(`!${current}`);
  };
  return matches(metadata.os, process.platform) && matches(metadata.cpu, process.arch);
}

export function productionPackagePaths(root) {
  const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const packages = lock.packages;
  if (!packages?.[""]) throw new Error("package-lock.json 缺少根包信息");
  const selected = new Set();
  const visiting = new Set();
  function visit(name, from, optional) {
    const packagePath = resolveLockedPackage(packages, name, from);
    if (!packagePath) {
      if (optional) return;
      throw new Error(`生产依赖无法从 lockfile 定位：${name}（来源 ${from || "根包"}）`);
    }
    const metadata = packages[packagePath];
    if (!supportsCurrentPlatform(metadata)) return;
    if (!existsSync(path.join(root, packagePath))) {
      if (optional) return;
      throw new Error(`生产依赖未安装：${packagePath}`);
    }
    if (selected.has(packagePath) || visiting.has(packagePath)) return;
    visiting.add(packagePath);
    for (const dependency of Object.keys(metadata.dependencies ?? {})) visit(dependency, packagePath, false);
    for (const dependency of Object.keys(metadata.optionalDependencies ?? {})) visit(dependency, packagePath, true);
    for (const dependency of Object.keys(metadata.peerDependencies ?? {})) {
      visit(dependency, packagePath, Boolean(metadata.peerDependenciesMeta?.[dependency]?.optional));
    }
    visiting.delete(packagePath);
    selected.add(packagePath);
  }
  const rootPackage = packages[""];
  for (const name of Object.keys(rootPackage.dependencies ?? {})) visit(name, "", false);
  for (const name of Object.keys(rootPackage.optionalDependencies ?? {})) visit(name, "", true);
  return [...selected].sort();
}

export function summarizePackageManifest({ root, entries }) {
  let totalBytes = 0;
  const directories = new Map();
  const dependencies = new Map();
  for (const file of entries) {
    const bytes = statSync(path.join(root, file)).size;
    totalBytes += bytes;
    const parts = file.split("/");
    const directory = parts[0] === "tools" ? parts.slice(0, 2).join("/")
      : parts[0] === "node_modules" ? parts.slice(0, 2).join("/")
        : parts[0];
    const group = directories.get(directory) ?? { path: directory, files: 0, bytes: 0 };
    group.files += 1;
    group.bytes += bytes;
    directories.set(directory, group);
    const match = file.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (match) {
      const name = match[1].slice(match[1].lastIndexOf("node_modules/") + 13);
      const dependency = dependencies.get(name) ?? { name, instances: new Set(), bytes: 0 };
      dependency.instances.add(match[1]);
      dependency.bytes += bytes;
      dependencies.set(name, dependency);
    }
  }
  const warnings = [];
  if (totalBytes > 4 * 1024 ** 3) {
    warnings.push(`发行内容超过 4GiB（${(totalBytes / 1024 ** 3).toFixed(2)}GiB）；内置模型与 Ollama 已保留，请检查 topDirectories`);
  }
  return {
    totalBytes,
    topDirectories: [...directories.values()].sort((left, right) => right.bytes - left.bytes),
    duplicateDependencies: [...dependencies.values()]
      .filter((dependency) => dependency.instances.size > 1)
      .map((dependency) => ({ name: dependency.name, instances: [...dependency.instances], bytes: dependency.bytes }))
      .sort((left, right) => right.bytes - left.bytes),
    warnings,
  };
}

export function createPackageManifest({ root, requireBuild = false }) {
  const entries = [];
  for (const file of ROOT_FILES) {
    if (!isForbiddenPackagePath(file)) {
      try {
        const children = readdirSync(root, { withFileTypes: true });
        if (children.some((child) => child.name === file && child.isFile())) entries.push(file);
      } catch {
        break;
      }
    }
  }
  for (const directory of SOURCE_DIRECTORIES) walk(root, directory, entries);
  for (const packagePath of productionPackagePaths(root)) walk(root, packagePath, entries, true);
  const unique = [...new Set(entries)].sort();
  for (const required of ["package.json", "package-lock.json", "next.config.ts", "启动拾页.vbs", "停止拾页.vbs"]) {
    if (!unique.includes(required)) throw new Error(`发行清单缺少必需文件：${required}`);
  }
  if (requireBuild && !unique.includes(".next/BUILD_ID")) {
    throw new Error("发行清单缺少 .next/BUILD_ID，请先完成生产构建");
  }
  const hasOllama = unique.includes("tools/ollama/ollama.exe");
  if (hasOllama) {
    for (const license of ["tools/ollama/lib/ollama/GO_LICENSE", "tools/ollama/lib/ollama/LLAMA_CPP_LICENSE"]) {
      if (!unique.includes(license)) throw new Error(`发行清单缺少第三方许可证：${license}`);
    }
  }
  const hasModels = unique.some((entry) => entry.startsWith("tools/ollama-models/blobs/"));
  if (hasModels && !unique.some((entry) => entry.startsWith("tools/ollama-models/manifests-v2/"))) {
    throw new Error("模型 blob 缺少对应 Ollama manifest");
  }
  if (unique.some((entry) => isForbiddenPackagePath(entry))) {
    throw new Error("发行清单包含禁止的文件类型");
  }
  return unique;
}

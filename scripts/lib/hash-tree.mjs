import { createReadStream } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";

const root = process.cwd();
const args = process.argv.slice(2);
const output = args[0];
if (!output) throw new Error("用法：node scripts/lib/hash-tree.mjs <输出文件> [--exclude=文件名]");
const namedExclusions = new Set(args.filter((arg) => arg.startsWith("--exclude=")).map((arg) => arg.slice("--exclude=".length).toLowerCase()));

const excludedDirectories = new Set([
  "node_modules",
  ".next",
  "data",
  "logs",
  "output",
  "_review-backup",
  "review-packages",
  ".git",
  ".cache",
]);
const files = [];

function excludedFile(name) {
  const lower = name.toLowerCase();
  return lower.startsWith(".env")
    || lower.endsWith(".db")
    || lower.endsWith(".db-wal")
    || lower.endsWith(".db-shm")
    || lower.endsWith(".log")
    || lower.endsWith(".tsbuildinfo")
    || namedExclusions.has(lower);
}

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const lower = entry.name.toLowerCase();
    if (entry.isDirectory() && excludedDirectories.has(lower)) continue;
    if (entry.isFile() && excludedFile(entry.name)) continue;
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) await walk(absolute);
    else if (entry.isFile()) files.push(path.relative(root, absolute).replaceAll("\\", "/"));
  }
}

async function sha256(relativePath) {
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = createReadStream(path.join(root, relativePath));
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

await walk(root);
files.sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
const lines = [];
for (const file of files) lines.push(`${await sha256(file)}  ${file}`);
await writeFile(output, `# total=${files.length}\n${lines.join("\n")}\n`, "utf8");
console.log(`total=${files.length}${namedExclusions.size ? `; exclude=${[...namedExclusions].sort().join(",")}` : ""}`);

import { spawn } from "node:child_process";
import path from "node:path";
import { ensureWorkerSecret } from "./worker-secret.mjs";

const root = process.cwd();
let secret;
try {
  secret = ensureWorkerSecret({
    envLocal: path.join(root, ".env.local"),
    envExample: path.join(root, ".env.example"),
    log: (message) => console.log(`[拾页] ${message}`),
  });
} catch (reason) {
  console.error(`[拾页] ${reason instanceof Error ? reason.message : String(reason)}`);
  process.exit(1);
}
process.loadEnvFile(path.join(root, ".env.local"));
const env = { ...process.env, SHIYE_WORKER_SECRET: secret };
const children = [
  spawn(process.execPath, [path.join(root, "node_modules/next/dist/bin/next"), "dev", "-H", "127.0.0.1"], {
    cwd: root,
    env,
    stdio: "inherit",
  }),
  spawn(process.execPath, [path.join(root, "node_modules/tsx/dist/cli.mjs"), "worker/index.ts"], {
    cwd: root,
    env,
    stdio: "inherit",
  }),
];

let stopping = false;
function stopOthers(except) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (child === except || child.exitCode !== null) continue;
    if (process.platform === "win32" && child.pid) {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
  }
}

for (const child of children) {
  child.on("exit", (code) => {
    stopOthers(child);
    if (code && code !== 0) process.exitCode = code;
  });
}
process.on("SIGINT", () => stopOthers(null));
process.on("SIGTERM", () => stopOthers(null));

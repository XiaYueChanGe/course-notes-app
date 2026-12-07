import { readFileSync } from "node:fs";
import path from "node:path";
import { assertWorkerSecretStable, ensureWorkerSecret, existingSecret } from "./worker-secret.mjs";

const root = process.cwd();
const options = {
  envLocal: path.join(root, ".env.local"),
  envExample: path.join(root, ".env.example"),
  log: (message) => console.log(`[拾页] ${message}`),
};

try {
  const secret = ensureWorkerSecret(options);
  let persisted = "";
  try {
    persisted = existingSecret(readFileSync(options.envLocal, "utf8"));
  } catch {
  }
  if (persisted !== secret) {
    console.error("无法写入 .env.local 中的 SHIYE_WORKER_SECRET；请关闭占用进程、移除只读属性并确认目录可写。");
    process.exitCode = 1;
  } else {
    try {
      assertWorkerSecretStable(options);
    } catch (reason) {
      console.error(`[拾页] 密钥自检未通过：${reason.message}`);
      process.exitCode = 1;
    }
  }
} catch (reason) {
  console.error(`[拾页] ${reason instanceof Error ? reason.message : String(reason)}`);
  process.exitCode = 1;
}

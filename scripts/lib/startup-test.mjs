import path from "node:path";

function outside(base, target) {
  const relative = path.relative(base, target);
  return relative === "" || relative.startsWith("..") || path.isAbsolute(relative);
}

export function startupTestConfig(root, env = process.env) {
  const enabled = env.SHIYE_STARTUP_TEST === "1";
  if (!enabled) {
    return {
      enabled: false,
      root: null,
      dataDir: path.join(root, "data"),
      logDir: path.join(root, "logs"),
      envLocal: path.join(root, ".env.local"),
      port: 3000,
      workerScript: null,
      workerRestartDelayMs: null,
    };
  }
  if (!env.SHIYE_STARTUP_TEST_ROOT || !path.isAbsolute(env.SHIYE_STARTUP_TEST_ROOT)) {
    throw new Error("隔离启动测试必须提供绝对路径 SHIYE_STARTUP_TEST_ROOT");
  }
  const testRoot = path.resolve(env.SHIYE_STARTUP_TEST_ROOT);
  if (outside(root, testRoot) === false) {
    throw new Error("隔离测试根目录必须位于项目目录之外");
  }
  const port = Number(env.SHIYE_STARTUP_TEST_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("SHIYE_STARTUP_TEST_PORT 必须是 1024–65535 的整数");
  }
  return {
    enabled: true,
    root: testRoot,
    dataDir: path.join(testRoot, "data"),
    logDir: path.join(testRoot, "logs"),
    envLocal: path.join(testRoot, ".env.local"),
    port,
    workerScript: path.join(root, "scripts", "test-worker.mjs"),
    workerRestartDelayMs: 50,
  };
}

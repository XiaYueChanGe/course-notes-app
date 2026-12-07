export const MODEL_CONFIG_TTL_MS = 24 * 60 * 60 * 1000; // 与任务结果保留期一致，允许排队及崩溃重领期间重复读取。

export type ModelConfig = {
  baseUrl: string;
  model: string;
  apiKey: string;
  allowLocal: boolean;
};

type Entry = {
  config: ModelConfig;
  expiresAt: number;
};

const globalStore = globalThis as unknown as {
  shiyeModelConfigs?: Map<string, Entry>;
  shiyeModelConfigCleanupTimer?: NodeJS.Timeout;
};

const configs = globalStore.shiyeModelConfigs ??= new Map<string, Entry>();

function cleanupExpired(): void {
  const current = Date.now();
  for (const [token, entry] of configs) {
    if (entry.expiresAt <= current) configs.delete(token);
  }
}

const cleanupTimer = globalStore.shiyeModelConfigCleanupTimer ??= setInterval(cleanupExpired, 60_000);
cleanupTimer.unref();

export function putModelConfig(
  token: string,
  config: ModelConfig,
  ttlMs = MODEL_CONFIG_TTL_MS,
): void {
  cleanupExpired();
  configs.set(token, {
    config: {
      baseUrl: config.baseUrl,
      model: config.model,
      apiKey: config.apiKey,
      allowLocal: config.allowLocal,
    },
    expiresAt: Date.now() + ttlMs,
  });
}

export function readModelConfig(token: string): ModelConfig | null {
  cleanupExpired();
  const entry = configs.get(token);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    configs.delete(token);
    return null;
  }
  return entry.config;
}

export function releaseModelConfig(token: string): void {
  configs.delete(token);
}

export function remainingModelConfigTokens(): number {
  cleanupExpired();
  return configs.size;
}

export const TERM_CHECK_ENABLED_KEY = "shiye-term-check-enabled";
export const TERM_CHECK_AI_ENABLED_KEY = "shiye-term-check-ai-enabled";

export type TermCheckSettings = {
  enabled: boolean;
  aiEnabled: boolean;
};

export const DEFAULT_TERM_CHECK_SETTINGS: TermCheckSettings = {
  enabled: false,
  aiEnabled: false,
};

export function readTermCheckSettings(storage: Pick<Storage, "getItem">): TermCheckSettings {
  return {
    enabled: storage.getItem(TERM_CHECK_ENABLED_KEY) === "true",
    aiEnabled: storage.getItem(TERM_CHECK_AI_ENABLED_KEY) === "true",
  };
}

export function writeTermCheckSettings(
  storage: Pick<Storage, "setItem">,
  settings: TermCheckSettings,
): void {
  storage.setItem(TERM_CHECK_ENABLED_KEY, String(settings.enabled));
  storage.setItem(TERM_CHECK_AI_ENABLED_KEY, String(settings.aiEnabled));
}

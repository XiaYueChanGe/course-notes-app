"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAppData } from "@/components/AppDataProvider";
import InlineMessage from "@/components/InlineMessage";
import PageLoading from "@/components/PageLoading";
import { getHealth } from "@/lib/api/client";
import { ensureClientId } from "@/lib/client-id";
import type { Health } from "@/lib/api/contracts";
import { importBackup } from "@/lib/db/indexeddb";
import type { Backup } from "@/lib/db/schema";
import { ERROR_MESSAGES } from "@/lib/errors";
import { downloadJsonBackup, parseJsonBackup } from "@/lib/export/json";
import { isThemeId, THEME_STORAGE_KEY, THEMES, type ThemeId } from "@/lib/theme";
import { normalizeModelBaseUrl } from "@/lib/model-base-url";
import { DEFAULT_TERM_CHECK_SETTINGS, readTermCheckSettings, writeTermCheckSettings, type TermCheckSettings } from "@/lib/term-check-settings";

type Notice = { tone: "success" | "error" | "info"; text: string } | null;
type ModelStatus = "idle" | "loading" | "success" | "error";

const MODEL_BASE_URL_KEY = "shiye-model-base-url";
const MODEL_NAME_KEY = "shiye-model-name";
const MODEL_API_KEY = "shiye-model-api-key";
const MODEL_ALLOW_LOCAL_KEY = "shiye-model-allow-local";
const LOCAL_POLISH_KEY = "shiye-local-model-polish";
const LOCAL_MODEL_NAME_KEY = "shiye-local-model-name";
const DEFAULT_LOCAL_MODEL = "qwen3:4b-instruct-q4_K_M";
const DEFAULT_MODEL_RESULT = "尚未调用。点击「调用模型测试」会向接口发送一条简短请求。";

function safeResultText(value: string, apiKey: string): string {
  const redacted = apiKey ? value.split(apiKey).join("[API Key 已隐藏]") : value;
  return redacted.replace(/[\r\n]+/g, " ").trim().slice(0, 600) || "未知错误";
}

type ModelTestResult = {
  ok: boolean;
  status: number;
  reply?: string;
  error?: string;
};

type LocalModelErrorDetail = {
  parseOk: boolean;
  lengthRatio: number;
  tokenRetention: number;
  bigramOverlap: number;
  rejected: boolean;
};

type LocalModelTestPayload = {
  sections?: Array<{ body?: string }>;
  degraded?: boolean;
  truncated?: boolean;
  lastError?: string | null;
  lastErrorDetail?: LocalModelErrorDetail | null;
  probeOk?: boolean;
};

const LOCAL_MODEL_TEST_BODY = "Transformer 通过注意力机制建立序列中不同位置之间的联系。编码器先把输入内容转换为上下文表示，解码器再根据这些表示逐步生成结果。课程中用编码器和解码器的分工，说明模型如何读取信息并输出答案。";

function localModelDetailText(detail: LocalModelErrorDetail | null | undefined): string {
  if (!detail) return "";
  return `；长度比 ${detail.lengthRatio.toFixed(2)}，Token 保留率 ${detail.tokenRetention.toFixed(2)}，bigram 重合度 ${detail.bigramOverlap.toFixed(2)}`;
}

function localModelFailureText(errorCode: string, detail: LocalModelErrorDetail | null | undefined): string {
  if (errorCode === "LOCAL_MODEL_NOT_RUNNING") return "本机模型服务未启动。请双击 scripts\\启动本机模型.bat，或重启应用（启动器会自动拉起）";
  if (!detail || !detail.parseOk) return `未取得模型输出（${errorCode}）`;
  return `本机模型连接/解析失败（${errorCode}）${localModelDetailText(detail)}`;
}

export default function SettingsPage() {
  const { loading, error, notes, refresh } = useAppData();
  const [notice, setNotice] = useState<Notice>(null);
  const [pendingBackup, setPendingBackup] = useState<Backup | null>(null);
  const [pendingBackupMissingMindmaps, setPendingBackupMissingMindmaps] = useState(false);
  const [busy, setBusy] = useState(false);
  const [health, setHealth] = useState<Health | null>(null);
  const [healthLoading, setHealthLoading] = useState(false);
  const [theme, setTheme] = useState<ThemeId>("jade");
  const [apiBase, setApiBase] = useState("");
  const [apiModel, setApiModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [savedApiKey, setSavedApiKey] = useState("");
  const [allowLocal, setAllowLocal] = useState(false);
  const [savedModelConfig, setSavedModelConfig] = useState<{
    baseUrl: string;
    model: string;
    keySaved: boolean;
  } | null>(null);
  const [modelStatus, setModelStatus] = useState<ModelStatus>("idle");
  const [modelResult, setModelResult] = useState(DEFAULT_MODEL_RESULT);
  const [localPolish, setLocalPolish] = useState(false);
  const [localModelName, setLocalModelName] = useState(DEFAULT_LOCAL_MODEL);
  const [localModelResult, setLocalModelResult] = useState("尚未测试本机模型。");
  const [localModelTesting, setLocalModelTesting] = useState(false);
  const [termCheckSettings, setTermCheckSettings] = useState<TermCheckSettings>(DEFAULT_TERM_CHECK_SETTINGS);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const checkHealth = useCallback(async () => {
    setHealthLoading(true);
    try {
      setHealth(await getHealth());
    } catch (reason) {
      setNotice({ tone: "error", text: reason instanceof Error ? reason.message : "连通性检测失败" });
    } finally {
      setHealthLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => void checkHealth(), 0);
    return () => clearTimeout(timer);
  }, [checkHealth]);

  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        const storedTheme = localStorage.getItem(THEME_STORAGE_KEY);
        if (isThemeId(storedTheme)) setTheme(storedTheme);
        const storedBaseUrl = localStorage.getItem(MODEL_BASE_URL_KEY) ?? "";
        const storedModel = localStorage.getItem(MODEL_NAME_KEY) ?? "";
        const storedApiKey = localStorage.getItem(MODEL_API_KEY) ?? "";
        setApiBase(storedBaseUrl);
        setApiModel(storedModel);
        setSavedApiKey(storedApiKey);
        setAllowLocal(localStorage.getItem(MODEL_ALLOW_LOCAL_KEY) === "true");
        setLocalPolish(localStorage.getItem(LOCAL_POLISH_KEY) === "true");
        setLocalModelName(localStorage.getItem(LOCAL_MODEL_NAME_KEY) || DEFAULT_LOCAL_MODEL);
        setTermCheckSettings(readTermCheckSettings(localStorage));
        setSavedModelConfig(storedBaseUrl && storedModel
          ? { baseUrl: storedBaseUrl, model: storedModel, keySaved: Boolean(storedApiKey) }
          : null);
      } catch {
        setNotice({ tone: "error", text: "无法读取本机外观与模型配置" });
      }
    }, 0);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  if (loading) {
    return (
      <>
        <PageLoading label="正在读取本地备份状态…" />
      </>
    );
  }

  const currentTheme = THEMES.find((item) => item.id === theme) ?? THEMES[0];

  function selectTheme(nextTheme: ThemeId) {
    setTheme(nextTheme);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
      setNotice({ tone: "success", text: `已切换风格：${THEMES.find((item) => item.id === nextTheme)?.name}` });
    } catch {
      setNotice({ tone: "error", text: "配色已切换，但无法保存到本机" });
    }
  }

  function resetModelFeedback() {
    setModelStatus("idle");
    setModelResult(DEFAULT_MODEL_RESULT);
  }

  function toggleAllowLocal(checked: boolean) {
    setAllowLocal(checked);
    localStorage.setItem(MODEL_ALLOW_LOCAL_KEY, String(checked));
  }

  function toggleLocalPolish(checked: boolean) {
    setLocalPolish(checked);
    localStorage.setItem(LOCAL_POLISH_KEY, String(checked));
  }

  function updateLocalModelName(value: string) {
    setLocalModelName(value);
    localStorage.setItem(LOCAL_MODEL_NAME_KEY, value);
  }

  function updateTermCheck(next: TermCheckSettings) {
    setTermCheckSettings(next);
    try {
      writeTermCheckSettings(localStorage, next);
      if (!next.enabled || !next.aiEnabled) {
        void ensureClientId().then((clientId) => fetch("/api/term-check", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "cancel_active", clientId }),
        }));
      }
    } catch {
      setNotice({ tone: "error", text: "核查开关无法保存到本机" });
    }
  }

  async function testLocalModel() {
    setLocalModelTesting(true);
    setLocalModelResult("正在请求本机模型…");
    const sections = [{ heading: "本机模型测试", body: LOCAL_MODEL_TEST_BODY }];
    const model = localModelName.trim() || DEFAULT_LOCAL_MODEL;
    const probeStartedAt = performance.now();
    let probeElapsed = 0;
    let formalStartedAt: number | null = null;
    async function requestLocalModel(probe: boolean): Promise<{ response: Response; payload: LocalModelTestPayload }> {
      const response = await fetch("/api/local-model/polish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sections, model, probe }),
      });
      return { response, payload: await response.json() as LocalModelTestPayload };
    }
    try {
      const probeResult = await requestLocalModel(true);
      probeElapsed = Math.round(performance.now() - probeStartedAt);
      if (!probeResult.response.ok || !probeResult.payload.probeOk) {
        const errorCode = !probeResult.response.ok
          ? `HTTP_${probeResult.response.status}`
          : probeResult.payload.lastError ?? "LOCAL_MODEL_UNAVAILABLE";
        setLocalModelResult(`${localModelFailureText(errorCode, probeResult.payload.lastErrorDetail)}；probe ${probeElapsed}ms`);
        return;
      }

      formalStartedAt = performance.now();
      const { response, payload } = await requestLocalModel(false);
      const formalElapsed = Math.round(performance.now() - formalStartedAt);
      if (response.ok && !payload.degraded && !payload.truncated && !payload.lastError && payload.sections?.[0]?.body) {
        setLocalModelResult(`连接成功 · 模型可用（${formalElapsed}ms）`);
      } else if (payload.lastError === "LOCAL_MODEL_REJECTED") {
        const detail = payload.lastErrorDetail;
        setLocalModelResult(`模型可用，但内容校验未通过（长度比 ${detail?.lengthRatio.toFixed(2) ?? "未知"}、重合度 ${detail?.bigramOverlap.toFixed(2) ?? "未知"}）；正式请求 ${formalElapsed}ms`);
      } else {
        const errorCode = !response.ok
          ? `HTTP_${response.status}`
          : payload.lastError ?? "LOCAL_MODEL_UNAVAILABLE";
        setLocalModelResult(`${localModelFailureText(errorCode, payload.lastErrorDetail)}；正式请求 ${formalElapsed}ms，probe ${probeElapsed}ms`);
      }
    } catch {
      if (formalStartedAt === null) {
        setLocalModelResult(`未取得模型输出（LOCAL_MODEL_UNAVAILABLE）；probe ${Math.round(performance.now() - probeStartedAt)}ms`);
      } else {
        const formalElapsed = Math.round(performance.now() - formalStartedAt);
        setLocalModelResult(`未取得模型输出（LOCAL_MODEL_UNAVAILABLE）；正式请求 ${formalElapsed}ms，probe ${probeElapsed}ms`);
      }
    } finally {
      setLocalModelTesting(false);
    }
  }

  function saveModelConfig() {
    const base = normalizeModelBaseUrl(apiBase);
    const model = apiModel.trim();
    const key = apiKey.trim() || savedApiKey;
    if (!base || !model || !key) {
      setModelStatus("error");
      setModelResult("接口返回错误：请填写 API 地址、模型名称与 API Key。");
      return;
    }
    try {
      localStorage.setItem(MODEL_BASE_URL_KEY, base);
      localStorage.setItem(MODEL_NAME_KEY, model);
      localStorage.setItem(MODEL_API_KEY, key);
      setApiBase(base);
      setApiModel(model);
      setSavedApiKey(key);
      setApiKey("");
      setSavedModelConfig({ baseUrl: base, model, keySaved: true });
      setModelStatus("idle");
      setModelResult("模型接口配置已保存（API Key 已保存在本机）");
      setNotice({ tone: "success", text: "模型接口配置已保存" });
    } catch {
      setModelStatus("error");
      setModelResult("接口返回错误：本机存储不可用，配置未保存。");
    }
  }

  function applyDeepSeekPreset() {
    // D46：只填表单，不自动保存/测试；Pro 账号自行把模型名改为 deepseek-v4-pro。
    setApiBase("https://api.deepseek.com");
    setApiModel("deepseek-flash");
    resetModelFeedback();
    setModelResult("已填入 DeepSeek 预设（https://api.deepseek.com · deepseek-flash）；Pro 账号请把模型名改为 deepseek-v4-pro。点击「保存配置」后生效。");
  }

  async function testModel() {
    const base = apiBase.trim();
    const model = apiModel.trim();
    const key = apiKey.trim() || savedApiKey;
    if (!base || !model || !key) {
      setModelStatus("error");
      setModelResult("接口返回错误：请填写 API 地址、模型名称与 API Key。");
      return;
    }
    setModelStatus("loading");
    setModelResult("正在请求…");
    try {
      const response = await fetch("/api/model/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl: base, model, apiKey: key, allowLocal }),
      });
      let result: ModelTestResult;
      try {
        result = await response.json() as ModelTestResult;
      } catch {
        throw new Error(`${response.status}：模型测试中转返回格式不正确`);
      }
      if (!result.ok) throw new Error(`${result.status}：${result.error ?? "模型接口请求失败"}`);
      if (!result.reply) throw new Error("接口未返回模型回复");
      setModelStatus("success");
      setModelResult(`连接成功 · 模型回复：${safeResultText(result.reply, key)}`);
      setNotice({ tone: "success", text: "模型调用成功" });
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "请求失败";
      setModelStatus("error");
      setModelResult(`接口返回错误：${safeResultText(message, key)}`);
      setNotice({ tone: "error", text: "模型调用失败" });
    }
  }

  async function exportJson() {
    const hasDraft = notes.some((note) => !note.confirmedAt);
    setBusy(true);
    try {
      await downloadJsonBackup();
      await refresh();
      setNotice({
        tone: "success",
        text: `JSON 备份已在浏览器内生成，meta.lastExportAt 已记录${hasDraft ? "；备份中包含尚未确认的草稿笔记" : ""}`,
      });
    } catch (reason) {
      setNotice({ tone: "error", text: reason instanceof Error ? reason.message : "导出失败" });
    } finally {
      setBusy(false);
    }
  }

  async function runImport(mode: "merge" | "overwrite") {
    if (!pendingBackup) return;
    setBusy(true);
    try {
      const count = await importBackup(pendingBackup, mode);
      await refresh();
      setPendingBackup(null);
      setNotice({
        tone: "success",
        text: `${mode === "merge" ? "合并" : "覆盖"}导入成功，写入 ${count} 条记录；备份中的客户端身份已忽略，本机任务归属不变`,
      });
    } catch (reason) {
      setNotice({ tone: "error", text: reason instanceof Error ? reason.message : "导入失败" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="page-head">
        <h1>设置</h1>
        <p className="sub">外观风格、模型接口、保存状态与数据备份</p>
      </div>
      {error ? <InlineMessage tone="error">{error}</InlineMessage> : notice ? <InlineMessage tone={notice.tone}>{notice.text}</InlineMessage> : null}
      <div className="grid g2">
        <section className="card wide">
          <div className="between">
            <h2>外观风格</h2>
            <span className="faint">当前：{currentTheme.name}</span>
          </div>
          <p className="sub settings-card-intro">选择一套配色，界面即时切换；墨玉 · 香槟金为默认风格。</p>
          <div className="themes">
            {THEMES.map((item) => (
              <button
                className={`theme-card${theme === item.id ? " active" : ""}`}
                type="button"
                aria-pressed={theme === item.id}
                key={item.id}
                onClick={() => selectTheme(item.id)}
              >
                <span className="theme-sw" aria-hidden="true">
                  {item.colors.map((color) => <i style={{ background: color }} key={color} />)}
                </span>
                <b>{item.name}</b>
                <span>{item.description}</span>
                {item.id === "jade" && <em>默认</em>}
              </button>
            ))}
          </div>
        </section>

        <section className="card wide">
          <div className="between">
            <h2>模型接口</h2>
            <span className={`tag ${modelStatus === "success" ? "tag-success" : modelStatus === "error" ? "tag-danger" : "tag-quiet"}`}>
              {modelStatus === "success" ? "已连接" : modelStatus === "error" ? "连接失败" : "未连接"}
            </span>
          </div>
          <p className="sub settings-card-intro">
            填写兼容 OpenAI Chat Completions 的接口地址与密钥，保存后可调用模型验证连通性。DeepSeek 用户可直接点下方「DeepSeek 预设」一键填好 Base 与模型名（Pro 账号把模型名改为 deepseek-v4-pro）。密钥仅本机保存，不会出现在日志、备份与安装包中；请勿在聊天、截图或共享备份中公开 Key。
          </p>
          <form
            aria-label="模型接口配置"
            onSubmit={(event) => {
              event.preventDefault();
              saveModelConfig();
            }}
          >
            <div className="grid g3">
              <div className="field">
                <label htmlFor="api-base-url">API 地址（Base URL）</label>
                <input
                  id="api-base-url"
                  name="apiBaseUrl"
                  type="url"
                  placeholder="https://api.deepseek.com"
                  value={apiBase}
                  spellCheck={false}
                  onChange={(event) => {
                    setApiBase(event.target.value);
                    resetModelFeedback();
                  }}
                />
              </div>
              <div className="field">
                <label htmlFor="api-model-name">模型名称</label>
                <input
                  id="api-model-name"
                  name="apiModelName"
                  type="text"
                  placeholder="deepseek-flash"
                  value={apiModel}
                  spellCheck={false}
                  onChange={(event) => {
                    setApiModel(event.target.value);
                    resetModelFeedback();
                  }}
                />
              </div>
              <div className="field">
                <label htmlFor="api-key">API Key</label>
                <input
                  id="api-key"
                  name="apiKey"
                  type="password"
                  placeholder="sk-…"
                  autoComplete="new-password"
                  value={apiKey}
                  onChange={(event) => {
                    setApiKey(event.target.value);
                    resetModelFeedback();
                  }}
                />
                <p className="faint api-key-note">Key 只保存在本机浏览器，不会进入备份、日志与安装包</p>
              </div>
            </div>
            <div className="row model-actions">
              <button className="btn btn-primary btn-sm" type="submit" disabled={modelStatus === "loading"}>保存配置</button>
              <button className="btn btn-ghost btn-sm" type="button" disabled={modelStatus === "loading"} onClick={() => void testModel()}>
                {modelStatus === "loading" ? "调用中…" : "调用模型测试"}
              </button>
              <button className="btn btn-quiet btn-sm" type="button" disabled={modelStatus === "loading"} onClick={applyDeepSeekPreset}>
                DeepSeek 预设
              </button>
              <span className="faint model-preset-note">DeepSeek：Base=https://api.deepseek.com · deepseek-flash；Pro 用 deepseek-v4-pro</span>
            </div>
          </form>
          <div className="api-result" role="status" aria-live="polite">{modelResult}</div>
          <label className="checkbox-row allow-local-row">
            <input type="checkbox" checked={allowLocal} onChange={(event) => toggleAllowLocal(event.target.checked)} />
            允许本机模型代理（127.0.0.1 / localhost）
          </label>
          <p className="faint allow-local-note">仅在你自己搭建了本机模型服务时开启；开启后可访问本机地址，内网其它机器仍被拒绝</p>
          <p className="faint model-cors-note">测试请求由本地服务端中转，不受浏览器 CORS 限制；默认仅允许公网 HTTP / HTTPS 接口地址。填写后，AI 笔记会使用这份配置；留空则使用服务端配置</p>
          <div className="local-model-settings">
            <h3>本机模型（Ollama）</h3>
            <div className="row model-actions">
              <span className={`health-value ${health ? health.localModel.reachable ? "is-ok" : "is-warning" : "is-pending"}`}>
                <i aria-hidden="true" />
                {health
                  ? health.localModel.reachable
                    ? `服务运行中 · ${health.localModel.model ?? "未发现模型"}`
                    : "服务未运行（双击启动本机模型.bat 或重启应用）"
                  : "检测中"}
              </span>
              <button className="btn btn-quiet btn-sm" type="button" disabled={healthLoading} onClick={() => void checkHealth()}>
                {healthLoading ? "检测中…" : "重新检测"}
              </button>
            </div>
            <label className="checkbox-row">
              <input type="checkbox" checked={localPolish} onChange={(event) => toggleLocalPolish(event.target.checked)} />
              本地整理后使用本机模型润色
            </label>
            <div className="field">
              <label htmlFor="local-model-name">模型名称</label>
              <input
                id="local-model-name"
                name="localModelName"
                type="text"
                value={localModelName}
                spellCheck={false}
                onChange={(event) => updateLocalModelName(event.target.value)}
              />
              <p className="faint">端点：127.0.0.1:11434</p>
            </div>
            <div className="row model-actions">
              <button className="btn btn-ghost btn-sm" type="button" disabled={localModelTesting} onClick={() => void testLocalModel()}>
                {localModelTesting ? "测试中…" : "测试本机模型"}
              </button>
            </div>
            <div className="api-result" role="status" aria-live="polite">{localModelResult}</div>
          </div>
        </section>

        <section className="card wide">
          <div className="between">
            <h2>术语核查</h2>
            <span className={`tag ${termCheckSettings.enabled ? "tag-success" : "tag-quiet"}`}>{termCheckSettings.enabled ? "已开启" : "默认关闭"}</span>
          </div>
          <p className="sub settings-card-intro">先使用按课程保存的本地词库离线核查；AI 核查需单独开启，并在每次发送前二次同意。</p>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={termCheckSettings.enabled}
              onChange={(event) => updateTermCheck({ enabled: event.target.checked, aiEnabled: event.target.checked ? termCheckSettings.aiEnabled : false })}
            />
            启用术语核查总开关
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={termCheckSettings.aiEnabled}
              disabled={!termCheckSettings.enabled}
              onChange={(event) => updateTermCheck({ ...termCheckSettings, aiEnabled: event.target.checked })}
            />
            允许可选 AI 核查（默认关闭）
          </label>
          <p className="faint">AI 只发送命中段落，不发送全文，不自动改正文；关闭任一开关会取消当前客户端的活动核查。</p>
          <p className="faint">当前版本暂无前端核查入口；下列开关仅为后续版本保留。</p>
          <p className="faint">词库管理与替换已移至「课程笔记」页正文下方。</p>
        </section>

        <section className="card connectivity">
          <div className="between">
            <h2>保存状态与反馈</h2>
            <button className="btn btn-quiet btn-sm health-refresh" type="button" disabled={healthLoading} onClick={() => void checkHealth()}>
              {healthLoading ? "检测中…" : "重新检测"}
            </button>
          </div>
          <div className="kv"><span>自动保存</span><b>开启</b></div>
          <div className="kv">
            <span>本机模型配置</span>
            <b>
              {savedModelConfig
                ? `${savedModelConfig.baseUrl} · ${savedModelConfig.model} · Key ${savedModelConfig.keySaved ? "已保存" : "未保存"}`
                : "未保存"}
            </b>
          </div>
          <div className="kv"><span>最近提示</span><b>{notice?.text ?? "暂无提示"}</b></div>
          <div className="connectivity-divider" />
          <div className="kv">
            <span>服务端 DeepSeek（.env）</span>
            <span className={`health-value ${health ? health.deepseek.configured && health.deepseek.model ? "is-ok" : "is-error" : "is-pending"}`}>
              <i aria-hidden="true" />
              {health
                ? health.deepseek.configured
                  ? health.deepseek.model ? `已配置 · ${health.deepseek.model}` : "已配置 Key，但未配置 DEEPSEEK_MODEL"
                  : "未配置 DEEPSEEK_API_KEY"
                : "检测中"}
            </span>
          </div>
          <div className="kv">
            <span>Whisper</span>
            <span className={`health-value ${health ? health.whisper.available ? "is-ok" : "is-error" : "is-pending"}`}>
              <i aria-hidden="true" />
              {health ? health.whisper.available ? "依赖齐全，可用" : `不可用：${health.whisper.missing.join("、")}` : "检测中"}
            </span>
          </div>
          <div className="kv">
            <span>任务 Worker</span>
            <span className={`health-value ${health ? health.worker.alive ? "is-ok" : "is-error" : "is-pending"}`}>
              <i aria-hidden="true" />
              {health ? health.worker.alive ? "运行中" : "未运行" : "检测中"}
            </span>
          </div>
          <div className="kv">
            <span>SQLite</span>
            <span className={`health-value ${health ? health.db.ok ? "is-ok" : "is-error" : "is-pending"}`}>
              <i aria-hidden="true" />
              {health ? `${health.db.driver} · ${health.db.ok ? "正常" : "异常"}` : "检测中"}
            </span>
          </div>
        </section>

        <section className="card">
          <h2>数据备份</h2>
          <p className="sub">备份包含课程、转写稿、笔记与标签；导入可合并或覆盖，按提示确认。</p>
          <div className="row backup-actions">
            <button className="btn btn-ghost" type="button" disabled={busy} onClick={() => void exportJson()}>
              导出 JSON
            </button>
            <button className="btn btn-ghost" type="button" disabled={busy} onClick={() => fileInputRef.current?.click()}>
              导入 JSON
            </button>
            <input
              ref={fileInputRef}
              className="visually-hidden"
              type="file"
              accept="application/json,.json"
              aria-label="选择 JSON 备份文件"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (!file) return;
                setNotice(null);
                void file.text()
                  .then((text) => {
                    const raw = JSON.parse(text) as { stores?: Record<string, unknown> };
                    setPendingBackupMissingMindmaps(Boolean(raw?.stores) && !("mindmaps" in (raw.stores ?? {})));
                    return parseJsonBackup(text);
                  })
                  .then((backup) => setPendingBackup(backup))
                  .catch((reason: unknown) => {
                    setNotice({
                      tone: "error",
                      text: reason instanceof Error ? reason.message : ERROR_MESSAGES.IMPORT_INVALID,
                    });
                  });
              }}
            />
          </div>
          <p className="faint backup-note">清除浏览器数据、换设备或使用隐私模式会丢失；建议定期导出 JSON 备份。</p>
        </section>

        <section className="card wide spec-card" aria-labelledby="spec-title">
          <h2 id="spec-title">项目说明</h2>
          <section className="spec-section">
            <h3>项目定位</h3>
            <p>拾页是一款本地优先的网络课程笔记工具。把 B 站公开课链接交给它，它会将视频转成可校对的文字稿，再整理成结构化笔记。课程、转写稿与笔记都保存在你自己的浏览器里，不上传、不注册、不同步；服务端只做两件事：解析 B 站公开视频，以及按你填写的接口调用模型。</p>
          </section>
          <section className="spec-section">
            <h3>项目限制</h3>
            <ul>
              <li>仅支持哔哩哔哩公开视频，不支持付费课程、会员专属、直播与需登录才能观看的内容。</li>
              <li>视频没有公开字幕时，改用本机 Whisper 识别：速度取决于本机性能，对专业术语与口音较重的内容准确率有限，需人工校对。</li>
              <li>{health
                ? `同时最多处理 ${health.concurrency} 个任务，超出的任务进入「转写队列」等待，可在队列页查看进度与位次。`
                : "按配置的并发上限，超出的任务进入「转写队列」等待，可在队列页查看进度与位次。"}</li>
              <li>AI 笔记优先使用你在本页填写的模型接口；未填写时使用服务端的默认配置。</li>
              <li>术语核查在同一服务内全局 single-flight（含等待同意）；开关与自定义来源标记仅保存在当前浏览器 localStorage，多进程或多设备部署不会共享这些状态。</li>
              <li>不提供账号、云同步与多端漫游；更换电脑时请用「设置 → 数据备份」导出，再到新设备导入。</li>
              <li>导出格式为 Word 与 PDF，其中 PDF 由浏览器打印生成，排版随当前主题变化。</li>
              <li>请仅处理你有权访问的公开内容，并遵守平台条款与著作权规定。</li>
            </ul>
          </section>
        </section>
      </div>
      {pendingBackup && (
        <div className="overlay open modal-overlay" role="presentation">
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="import-title">
            <div className="modal-head"><h2 id="import-title">确认导入方式</h2></div>
            <div className="modal-body">
              <p className="sub">备份包含 {Object.values(pendingBackup.stores).reduce((sum, records) => sum + records.length, 0)} 条记录。</p>
              <p className="sub">合并按记录 id 与可用更新时间取新；覆盖会先清空当前七个本地 store。</p>
              {pendingBackupMissingMindmaps && <p className="sub">备份不含导图字段，覆盖导入会清空本机历史导图。</p>}
            </div>
            <div className="modal-foot">
              <button className="btn btn-quiet" type="button" disabled={busy} onClick={() => setPendingBackup(null)}>取消</button>
              <button className="btn btn-ghost" type="button" disabled={busy} onClick={() => void runImport("merge")}>合并</button>
              <button className="btn btn-danger" type="button" disabled={busy} onClick={() => void runImport("overwrite")}>覆盖</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

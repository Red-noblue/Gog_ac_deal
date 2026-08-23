// AI 服务与密钥页面：用同一份配置草稿同步维护结构化表单与原始 JSON。

import { useEffect, useMemo, useState } from "react";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { asErrorMessage } from "../lib/errors";
import { api } from "../lib/tauri";

type KnownProviderId = "bigmodel" | "gemini" | "cloudflareWorkersAi" | "baiduWenxin" | "tencentHunyuan";
type AddableProviderId = KnownProviderId | "openaiCompat";

type KeyProviderDraft = {
  apiKeys: string[];
  baseUrl: string;
  chatModel: string;
};

type CloudflareDraft = {
  apiTokens: string[];
  accountId: string;
  baseUrl: string;
  chatModel: string;
};

type BaiduDraft = {
  apiKey: string;
  secretKey: string;
  baseUrl: string;
  chatModel: string;
};

type TencentDraft = {
  appId: string;
  secretId: string;
  secretKey: string;
  baseUrl: string;
  chatModel: string;
};

type OpenAiCompatDraft = {
  id: string;
  name: string;
  apiKey: string;
  baseUrl: string;
  chatModel: string;
  extra: Record<string, unknown>;
};

type AiDraft = {
  bigmodel: KeyProviderDraft;
  gemini: KeyProviderDraft;
  cloudflareWorkersAi: CloudflareDraft;
  baiduWenxin: BaiduDraft;
  tencentHunyuan: TencentDraft;
  openaiCompat: OpenAiCompatDraft[];
};

type ActiveServices = Record<KnownProviderId, boolean>;

const KNOWN_PROVIDER_IDS: KnownProviderId[] = ["bigmodel", "gemini", "cloudflareWorkersAi", "baiduWenxin", "tencentHunyuan"];

const PROVIDER_OPTIONS: Array<{ id: AddableProviderId; title: string }> = [
  { id: "bigmodel", title: "智谱 BigModel" },
  { id: "gemini", title: "Google Gemini" },
  { id: "cloudflareWorkersAi", title: "Cloudflare Workers AI" },
  { id: "baiduWenxin", title: "百度文心" },
  { id: "tencentHunyuan", title: "腾讯混元" },
  { id: "openaiCompat", title: "OpenAI 兼容服务" },
];

const DEFAULTS: AiDraft = {
  bigmodel: {
    apiKeys: [""],
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    chatModel: "glm-4.7-flash",
  },
  gemini: {
    apiKeys: [""],
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    chatModel: "gemini-2.0-flash",
  },
  cloudflareWorkersAi: {
    apiTokens: [""],
    accountId: "",
    baseUrl: "https://api.cloudflare.com/client/v4",
    chatModel: "@cf/meta/llama-3.1-8b-instruct",
  },
  baiduWenxin: {
    apiKey: "",
    secretKey: "",
    baseUrl: "https://aip.baidubce.com",
    chatModel: "ERNIE-Lite-8K-0308",
  },
  tencentHunyuan: {
    appId: "",
    secretId: "",
    secretKey: "",
    baseUrl: "https://hunyuan.tencentcloudapi.com",
    chatModel: "hunyuan-standard",
  },
  openaiCompat: [],
};

function cloneDefaults(): AiDraft {
  return JSON.parse(JSON.stringify(DEFAULTS)) as AiDraft;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function entryList(value: unknown): Record<string, unknown>[] {
  const values = Array.isArray(value) ? value : [value];
  return values.filter(isRecord);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(text).filter(Boolean) : [];
}

function readKeyProvider(root: Record<string, unknown>, id: "bigmodel" | "gemini"): KeyProviderDraft {
  const entries = entryList(root[id]);
  const first = entries[0] || {};
  const keys = entries.flatMap((entry) => {
    const multi = strings(entry.apiKeys);
    return multi.length ? multi : text(entry.apiKey) ? [text(entry.apiKey)] : [];
  });
  return {
    apiKeys: keys.length ? keys : [""],
    baseUrl: text(first.baseUrl) || DEFAULTS[id].baseUrl,
    chatModel: text(first.chatModel) || DEFAULTS[id].chatModel,
  };
}

function readCloudflare(root: Record<string, unknown>): CloudflareDraft {
  const entries = entryList(root.cloudflareWorkersAi);
  const first = entries[0] || {};
  const tokens = entries.flatMap((entry) => {
    const multi = strings(entry.apiTokens);
    return multi.length ? multi : text(entry.apiToken) ? [text(entry.apiToken)] : [];
  });
  return {
    apiTokens: tokens.length ? tokens : [""],
    accountId: text(first.accountId),
    baseUrl: text(first.baseUrl) || DEFAULTS.cloudflareWorkersAi.baseUrl,
    chatModel: text(first.chatModel) || DEFAULTS.cloudflareWorkersAi.chatModel,
  };
}

function readBaidu(root: Record<string, unknown>): BaiduDraft {
  const entry = entryList(root.baiduWenxin)[0] || {};
  return {
    apiKey: text(entry.apiKey),
    secretKey: text(entry.secretKey),
    baseUrl: text(entry.baseUrl) || DEFAULTS.baiduWenxin.baseUrl,
    chatModel: text(entry.chatModel) || DEFAULTS.baiduWenxin.chatModel,
  };
}

function readTencent(root: Record<string, unknown>): TencentDraft {
  const entry = entryList(root.tencentHunyuan)[0] || {};
  return {
    appId: text(entry.appId),
    secretId: text(entry.secretId),
    secretKey: text(entry.secretKey),
    baseUrl: text(entry.baseUrl) || DEFAULTS.tencentHunyuan.baseUrl,
    chatModel: text(entry.chatModel) || DEFAULTS.tencentHunyuan.chatModel,
  };
}

function readOpenAiCompat(root: Record<string, unknown>): OpenAiCompatDraft[] {
  if (!Array.isArray(root.openaiCompat)) return [];
  return root.openaiCompat.filter(isRecord).map((entry, index) => {
    const { id, name, apiKey, baseUrl, chatModel, ...extra } = entry;
    return {
      id: text(id) || `openai-${index + 1}`,
      name: text(name),
      apiKey: text(apiKey),
      baseUrl: text(baseUrl),
      chatModel: text(chatModel),
      extra,
    };
  });
}

function readDraft(root: Record<string, unknown>): AiDraft {
  return {
    bigmodel: readKeyProvider(root, "bigmodel"),
    gemini: readKeyProvider(root, "gemini"),
    cloudflareWorkersAi: readCloudflare(root),
    baiduWenxin: readBaidu(root),
    tencentHunyuan: readTencent(root),
    openaiCompat: readOpenAiCompat(root),
  };
}

function readActiveServices(root: Record<string, unknown>): ActiveServices {
  return {
    bigmodel: hasOwn(root, "bigmodel"),
    gemini: hasOwn(root, "gemini"),
    cloudflareWorkersAi: hasOwn(root, "cloudflareWorkersAi"),
    baiduWenxin: hasOwn(root, "baiduWenxin"),
    tencentHunyuan: hasOwn(root, "tencentHunyuan"),
  };
}

function cleanStrings(values: string[]): string[] {
  return values.map((value) => value.trim()).filter(Boolean);
}

function preservedEntry(source: Record<string, unknown>, id: KnownProviderId): Record<string, unknown> {
  return { ...(entryList(source[id])[0] || {}) };
}

function buildRoot(source: Record<string, unknown>, draft: AiDraft, active: ActiveServices): Record<string, unknown> {
  const next = JSON.parse(JSON.stringify(source)) as Record<string, unknown>;
  for (const id of KNOWN_PROVIDER_IDS) {
    if (!active[id]) {
      delete next[id];
      continue;
    }
    if (id === "bigmodel" || id === "gemini") {
      const value = draft[id];
      const apiKeys = cleanStrings(value.apiKeys);
      next[id] = {
        ...preservedEntry(source, id),
        apiKey: apiKeys[0] || "",
        apiKeys,
        baseUrl: value.baseUrl.trim(),
        chatModel: value.chatModel.trim(),
      };
    } else if (id === "cloudflareWorkersAi") {
      const value = draft.cloudflareWorkersAi;
      const apiTokens = cleanStrings(value.apiTokens);
      next[id] = {
        ...preservedEntry(source, id),
        apiToken: apiTokens[0] || "",
        apiTokens,
        accountId: value.accountId.trim(),
        baseUrl: value.baseUrl.trim(),
        chatModel: value.chatModel.trim(),
      };
    } else if (id === "baiduWenxin") {
      const value = draft.baiduWenxin;
      next[id] = {
        ...preservedEntry(source, id),
        apiKey: value.apiKey.trim(),
        secretKey: value.secretKey.trim(),
        baseUrl: value.baseUrl.trim(),
        chatModel: value.chatModel.trim(),
      };
    } else {
      const value = draft.tencentHunyuan;
      next[id] = {
        ...preservedEntry(source, id),
        appId: value.appId.trim(),
        secretId: value.secretId.trim(),
        secretKey: value.secretKey.trim(),
        baseUrl: value.baseUrl.trim(),
        chatModel: value.chatModel.trim(),
      };
    }
  }
  if (draft.openaiCompat.length || hasOwn(source, "openaiCompat")) {
    next.openaiCompat = draft.openaiCompat.map((entry) => ({
      ...entry.extra,
      id: entry.id.trim(),
      name: entry.name.trim(),
      apiKey: entry.apiKey.trim(),
      baseUrl: entry.baseUrl.trim(),
      chatModel: entry.chatModel.trim(),
    }));
  }
  return next;
}

function prettyJson(value: Record<string, unknown>): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function createOpenAiCompat(index: number): OpenAiCompatDraft {
  return {
    id: `openai-${index + 1}`,
    name: "",
    apiKey: "",
    baseUrl: "https://api.openai.com/v1",
    chatModel: "gpt-4.1-mini",
    extra: {},
  };
}

export function AiKeysView() {
  const win = useMemo(() => getCurrentWebviewWindow(), []);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState("");
  const [err, setErr] = useState("");
  const [path, setPath] = useState("");
  const [root, setRoot] = useState<Record<string, unknown>>({});
  const [draft, setDraft] = useState<AiDraft>(cloneDefaults);
  const [activeServices, setActiveServices] = useState<ActiveServices>(() => readActiveServices({}));
  const [rawDraft, setRawDraft] = useState("{}\n");
  const [savedJson, setSavedJson] = useState("{}\n");
  const [jsonError, setJsonError] = useState("");
  const [visible, setVisible] = useState<Record<string, boolean>>({});
  const [serviceToAdd, setServiceToAdd] = useState<AddableProviderId>("cloudflareWorkersAi");

  const dirty = rawDraft !== savedJson;
  const availableServices = PROVIDER_OPTIONS.filter((option) => option.id === "openaiCompat" || !activeServices[option.id]);

  function applyStructured(nextDraft: AiDraft, nextActive = activeServices) {
    const nextRoot = buildRoot(root, nextDraft, nextActive);
    setRoot(nextRoot);
    setDraft(nextDraft);
    setActiveServices(nextActive);
    setRawDraft(prettyJson(nextRoot));
    setJsonError("");
    setStatus("");
  }

  function applyRaw(raw: string) {
    setRawDraft(raw);
    setStatus("");
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) throw new Error("根节点必须是 JSON 对象");
      setRoot(parsed);
      setDraft(readDraft(parsed));
      setActiveServices(readActiveServices(parsed));
      setJsonError("");
    } catch (e) {
      setJsonError(`JSON 尚未生效：${asErrorMessage(e)}`);
    }
  }

  async function load() {
    setLoading(true);
    setErr("");
    try {
      const raw = await api.aiSecretsRead();
      const parsed: unknown = JSON.parse(raw.content || "{}");
      if (!isRecord(parsed)) throw new Error("配置根节点必须是 JSON 对象");
      const formatted = prettyJson(parsed);
      setPath(raw.path || "");
      setRoot(parsed);
      setDraft(readDraft(parsed));
      setActiveServices(readActiveServices(parsed));
      setRawDraft(formatted);
      setSavedJson(formatted);
      setStatus("");
      setJsonError("");
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setLoading(false);
    }
  }

  async function save() {
    setErr("");
    setStatus("");
    let parsed: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(rawDraft);
      if (!isRecord(value)) throw new Error("根节点必须是 JSON 对象");
      parsed = value;
    } catch (e) {
      setJsonError(`无法保存：${asErrorMessage(e)}`);
      return;
    }

    setBusy(true);
    try {
      const formatted = prettyJson(parsed);
      const savedPath = await api.aiSecretsWrite(formatted);
      setPath(savedPath);
      setRoot(parsed);
      setDraft(readDraft(parsed));
      setActiveServices(readActiveServices(parsed));
      setRawDraft(formatted);
      setSavedJson(formatted);
      setStatus("已保存");
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      void win.close();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [win]);

  function updateKeyProvider(id: "bigmodel" | "gemini", patch: Partial<KeyProviderDraft>) {
    applyStructured({ ...draft, [id]: { ...draft[id], ...patch } });
  }

  function updateKeyValue(id: "bigmodel" | "gemini", index: number, value: string) {
    const apiKeys = [...draft[id].apiKeys];
    apiKeys[index] = value;
    updateKeyProvider(id, { apiKeys });
  }

  function updateCloudflare(patch: Partial<CloudflareDraft>) {
    applyStructured({ ...draft, cloudflareWorkersAi: { ...draft.cloudflareWorkersAi, ...patch } });
  }

  function updateCloudflareToken(index: number, value: string) {
    const apiTokens = [...draft.cloudflareWorkersAi.apiTokens];
    apiTokens[index] = value;
    updateCloudflare({ apiTokens });
  }

  function updateOpenAi(index: number, patch: Partial<OpenAiCompatDraft>) {
    const openaiCompat = draft.openaiCompat.map((entry, entryIndex) =>
      entryIndex === index ? { ...entry, ...patch } : entry,
    );
    applyStructured({ ...draft, openaiCompat });
  }

  function addService() {
    if (serviceToAdd === "openaiCompat") {
      applyStructured({ ...draft, openaiCompat: [...draft.openaiCompat, createOpenAiCompat(draft.openaiCompat.length)] });
      return;
    }
    applyStructured(cloneDefaultsWithDraft(draft), { ...activeServices, [serviceToAdd]: true });
    const next = PROVIDER_OPTIONS.find((option) => option.id !== "openaiCompat" && !activeServices[option.id]);
    if (next) setServiceToAdd(next.id);
  }

  function renderKeyProvider(id: "bigmodel" | "gemini", title: string) {
    const value = draft[id];
    return (
      <section className="panel ai-provider-panel" key={id}>
        <div className="panel-title">{title}</div>
        <div className="field">
          <div className="field-label">服务地址</div>
          <input
            value={value.baseUrl}
            onChange={(event) => updateKeyProvider(id, { baseUrl: event.currentTarget.value })}
            disabled={busy || loading}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </div>
        <div className="field">
          <div className="field-label">API Key</div>
          <div className="ai-key-list">
            {value.apiKeys.map((key, index) => {
              const keyId = `${id}-${index}`;
              const isVisible = !!visible[keyId];
              return (
                <div className="ai-key-row" key={keyId}>
                  <input
                    type={isVisible ? "text" : "password"}
                    value={key}
                    onChange={(event) => updateKeyValue(id, index, event.currentTarget.value)}
                    disabled={busy || loading}
                    placeholder={`第 ${index + 1} 个 Key`}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                  <button type="button" className="btn-secondary" disabled={busy || loading} onClick={() => setVisible((previous) => ({ ...previous, [keyId]: !isVisible }))}>
                    {isVisible ? "隐藏" : "显示"}
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busy || loading || value.apiKeys.length <= 1}
                    onClick={() => updateKeyProvider(id, { apiKeys: value.apiKeys.filter((_, itemIndex) => itemIndex !== index) })}
                  >
                    移除
                  </button>
                </div>
              );
            })}
          </div>
          <button type="button" className="btn-secondary" disabled={busy || loading} onClick={() => updateKeyProvider(id, { apiKeys: [...value.apiKeys, ""] })}>
            添加 Key
          </button>
        </div>
        <div className="field">
          <div className="field-label">默认聊天模型</div>
          <input
            value={value.chatModel}
            onChange={(event) => updateKeyProvider(id, { chatModel: event.currentTarget.value })}
            disabled={busy || loading}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </div>
      </section>
    );
  }

  return (
    <div className="app license-only ai-keys-page">
      <main className="license-only-body ai-keys-body">
        <section className="panel ai-keys-intro">
          <div className="panel-title">服务配置</div>
          <div className="small">结构化表单与 JSON 使用同一份草稿：任一侧的有效改动都会立刻同步到另一侧。</div>
          <div className="small ai-keys-path">文件：<span className="mono">{path || "-"}</span></div>
        </section>

        <section className="panel ai-keys-add-panel">
          <div className="panel-title">新增服务</div>
          <div className="ai-keys-add-row">
            <select
              aria-label="新增 AI 服务类型"
              value={availableServices.some((option) => option.id === serviceToAdd) ? serviceToAdd : "openaiCompat"}
              disabled={busy || loading}
              onChange={(event) => setServiceToAdd(event.currentTarget.value as AddableProviderId)}
            >
              {availableServices.map((option) => <option key={option.id} value={option.id}>{option.title}</option>)}
            </select>
            <button type="button" className="btn-secondary" disabled={busy || loading} onClick={addService}>新增</button>
          </div>
          <div className="small">内置服务会显示对应字段；OpenAI 兼容服务可以新增多条独立配置。</div>
        </section>

        {activeServices.bigmodel ? renderKeyProvider("bigmodel", "智谱 BigModel") : null}
        {activeServices.gemini ? renderKeyProvider("gemini", "Google Gemini") : null}

        {activeServices.cloudflareWorkersAi ? (
          <section className="panel ai-provider-panel">
            <div className="panel-title">Cloudflare Workers AI</div>
            <div className="field">
              <div className="field-label">账户 ID</div>
              <input value={draft.cloudflareWorkersAi.accountId} onChange={(event) => updateCloudflare({ accountId: event.currentTarget.value })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
            </div>
            <div className="field">
              <div className="field-label">API Token</div>
              <div className="ai-key-list">
                {draft.cloudflareWorkersAi.apiTokens.map((token, index) => {
                  const keyId = `cloudflare-${index}`;
                  const isVisible = !!visible[keyId];
                  return (
                    <div className="ai-key-row" key={keyId}>
                      <input type={isVisible ? "text" : "password"} value={token} onChange={(event) => updateCloudflareToken(index, event.currentTarget.value)} disabled={busy || loading} placeholder={`第 ${index + 1} 个 Token`} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
                      <button type="button" className="btn-secondary" disabled={busy || loading} onClick={() => setVisible((previous) => ({ ...previous, [keyId]: !isVisible }))}>{isVisible ? "隐藏" : "显示"}</button>
                      <button type="button" className="btn-secondary" disabled={busy || loading || draft.cloudflareWorkersAi.apiTokens.length <= 1} onClick={() => updateCloudflare({ apiTokens: draft.cloudflareWorkersAi.apiTokens.filter((_, itemIndex) => itemIndex !== index) })}>移除</button>
                    </div>
                  );
                })}
              </div>
              <button type="button" className="btn-secondary" disabled={busy || loading} onClick={() => updateCloudflare({ apiTokens: [...draft.cloudflareWorkersAi.apiTokens, ""] })}>添加 Token</button>
            </div>
            <div className="field"><div className="field-label">服务地址</div><input value={draft.cloudflareWorkersAi.baseUrl} onChange={(event) => updateCloudflare({ baseUrl: event.currentTarget.value })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></div>
            <div className="field"><div className="field-label">默认聊天模型</div><input value={draft.cloudflareWorkersAi.chatModel} onChange={(event) => updateCloudflare({ chatModel: event.currentTarget.value })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></div>
          </section>
        ) : null}

        {activeServices.baiduWenxin ? (
          <section className="panel ai-provider-panel">
            <div className="panel-title">百度文心</div>
            <div className="field"><div className="field-label">API Key</div><input type="password" value={draft.baiduWenxin.apiKey} onChange={(event) => applyStructured({ ...draft, baiduWenxin: { ...draft.baiduWenxin, apiKey: event.currentTarget.value } })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></div>
            <div className="field"><div className="field-label">Secret Key</div><input type="password" value={draft.baiduWenxin.secretKey} onChange={(event) => applyStructured({ ...draft, baiduWenxin: { ...draft.baiduWenxin, secretKey: event.currentTarget.value } })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></div>
            <div className="field"><div className="field-label">服务地址</div><input value={draft.baiduWenxin.baseUrl} onChange={(event) => applyStructured({ ...draft, baiduWenxin: { ...draft.baiduWenxin, baseUrl: event.currentTarget.value } })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></div>
            <div className="field"><div className="field-label">默认聊天模型</div><input value={draft.baiduWenxin.chatModel} onChange={(event) => applyStructured({ ...draft, baiduWenxin: { ...draft.baiduWenxin, chatModel: event.currentTarget.value } })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></div>
          </section>
        ) : null}

        {activeServices.tencentHunyuan ? (
          <section className="panel ai-provider-panel">
            <div className="panel-title">腾讯混元</div>
            <div className="field"><div className="field-label">App ID</div><input value={draft.tencentHunyuan.appId} onChange={(event) => applyStructured({ ...draft, tencentHunyuan: { ...draft.tencentHunyuan, appId: event.currentTarget.value } })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></div>
            <div className="field"><div className="field-label">Secret ID</div><input type="password" value={draft.tencentHunyuan.secretId} onChange={(event) => applyStructured({ ...draft, tencentHunyuan: { ...draft.tencentHunyuan, secretId: event.currentTarget.value } })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></div>
            <div className="field"><div className="field-label">Secret Key</div><input type="password" value={draft.tencentHunyuan.secretKey} onChange={(event) => applyStructured({ ...draft, tencentHunyuan: { ...draft.tencentHunyuan, secretKey: event.currentTarget.value } })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></div>
            <div className="field"><div className="field-label">服务地址</div><input value={draft.tencentHunyuan.baseUrl} onChange={(event) => applyStructured({ ...draft, tencentHunyuan: { ...draft.tencentHunyuan, baseUrl: event.currentTarget.value } })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></div>
            <div className="field"><div className="field-label">默认聊天模型</div><input value={draft.tencentHunyuan.chatModel} onChange={(event) => applyStructured({ ...draft, tencentHunyuan: { ...draft.tencentHunyuan, chatModel: event.currentTarget.value } })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></div>
          </section>
        ) : null}

        <section className="panel ai-provider-panel ai-openai-panel">
          <div className="panel-title">OpenAI 兼容服务</div>
          {draft.openaiCompat.length === 0 ? <div className="small">尚未新增 OpenAI 兼容服务。</div> : null}
          <div className="ai-openai-list">
            {draft.openaiCompat.map((entry, index) => (
              <div className="ai-openai-entry" key={`${entry.id}-${index}`}>
                <div className="ai-openai-entry-heading">
                  <span>服务 {index + 1}</span>
                  <button type="button" className="btn-secondary" disabled={busy || loading} onClick={() => applyStructured({ ...draft, openaiCompat: draft.openaiCompat.filter((_, itemIndex) => itemIndex !== index) })}>移除</button>
                </div>
                <div className="field"><div className="field-label">标识</div><input value={entry.id} onChange={(event) => updateOpenAi(index, { id: event.currentTarget.value })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></div>
                <div className="field"><div className="field-label">显示名称</div><input value={entry.name} onChange={(event) => updateOpenAi(index, { name: event.currentTarget.value })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></div>
                <div className="field"><div className="field-label">API Key</div><input type="password" value={entry.apiKey} onChange={(event) => updateOpenAi(index, { apiKey: event.currentTarget.value })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></div>
                <div className="field"><div className="field-label">服务地址</div><input value={entry.baseUrl} onChange={(event) => updateOpenAi(index, { baseUrl: event.currentTarget.value })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></div>
                <div className="field"><div className="field-label">默认聊天模型</div><input value={entry.chatModel} onChange={(event) => updateOpenAi(index, { chatModel: event.currentTarget.value })} disabled={busy || loading} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></div>
              </div>
            ))}
          </div>
          <button type="button" className="btn-secondary" disabled={busy || loading} onClick={() => applyStructured({ ...draft, openaiCompat: [...draft.openaiCompat, createOpenAiCompat(draft.openaiCompat.length)] })}>新增 OpenAI 兼容服务</button>
        </section>

        <section className="panel ai-keys-json">
          <div className="panel-title">JSON 配置</div>
          <div className="small">编辑合法 JSON 后会立即同步服务表单；JSON 未合法时只保留编辑内容，不会覆盖当前表单。</div>
          <textarea aria-label="AI 服务 JSON 配置" className="ai-keys-json-editor" value={rawDraft} onChange={(event) => applyRaw(event.currentTarget.value)} disabled={busy || loading} spellCheck={false} />
          {jsonError ? <div className="small ai-keys-json-error">{jsonError}</div> : null}
        </section>

        <section className="panel ai-keys-actions">
          <div className="row ai-keys-save-row">
            <button className="modal-ok" disabled={busy || loading || !dirty} onClick={() => void save()}>{busy ? "保存中…" : "保存 AI 配置"}</button>
            {dirty ? <span className="pill pill-warn">未保存</span> : null}
            {status ? <span className="pill pill-ok">{status}</span> : null}
          </div>
          {err ? <div className="footer"><span className="pill pill-err">{err}</span></div> : null}
        </section>
      </main>
    </div>
  );
}

function cloneDefaultsWithDraft(draft: AiDraft): AiDraft {
  return {
    ...draft,
    bigmodel: { ...draft.bigmodel, apiKeys: [...draft.bigmodel.apiKeys] },
    gemini: { ...draft.gemini, apiKeys: [...draft.gemini.apiKeys] },
    cloudflareWorkersAi: { ...draft.cloudflareWorkersAi, apiTokens: [...draft.cloudflareWorkersAi.apiTokens] },
    baiduWenxin: { ...draft.baiduWenxin },
    tencentHunyuan: { ...draft.tencentHunyuan },
    openaiCompat: draft.openaiCompat.map((entry) => ({ ...entry })),
  };
}

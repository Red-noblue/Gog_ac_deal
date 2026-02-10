// AiView: AI 助手对话（RAG）- 通过自然语言检索库内对话并给出链接/建议（V1）

import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/tauri";
import { asErrorMessage } from "../lib/errors";
import type { AgentChatResponse, AgentMessage, BootstrapResponse, SearchHit, SummarizeProviderInfo, SynonymsScope } from "../lib/types";
import { openByDefault } from "../lib/open";
import { loadDigestPrefs } from "../lib/digestPrefs";
import { IconInfo } from "../components/icons";

type AssistantPrefs = {
  // Prefer providerId (from aiSummarizeProviders), e.g. "bigmodel:1" / "cloudflareWorkersAi:1"
  // (Legacy values "bigmodel"/"gemini" are also accepted.)
  provider: string;
  model: string;
  retrieval: string; // "vector" | "fts" | "hybrid"
  limit: number;
  favoriteOnly: boolean;
  libraryIds: string[];
  // 是否启用多轮历史（默认关闭：单轮检索更像“智能搜索框”，更省钱也更稳定）。
  historyEnabled: boolean;
  // 拼写容错（模糊匹配）重排：用于“打错/拼错”也能找到。
  fuzzyRerank: boolean;
  // 同义词扩展：用于“报名/注册/registration”这类表达差异。
  synonymExpand: boolean;
};

const PREFS_KEY = "assistant.prefs.v1";

function loadPrefs(): AssistantPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) throw new Error("missing");
    const v = JSON.parse(raw) as Partial<AssistantPrefs>;
    return {
      provider: (v.provider || "bigmodel:1").toString(),
      // 留空表示用 provider 默认模型（更方便跨不同 API 池迁移）
      model: (v.model || "").toString(),
      retrieval: (v.retrieval || "hybrid").toString(),
      limit: Number.isFinite(Number(v.limit)) ? Number(v.limit) : 8,
      favoriteOnly: !!v.favoriteOnly,
      libraryIds: Array.isArray(v.libraryIds) ? (v.libraryIds as string[]) : [],
      historyEnabled: !!v.historyEnabled,
      fuzzyRerank: v.fuzzyRerank === undefined ? true : !!v.fuzzyRerank,
      synonymExpand: v.synonymExpand === undefined ? true : !!v.synonymExpand,
    };
  } catch {
    return {
      provider: "bigmodel:1",
      model: "",
      retrieval: "hybrid",
      limit: 8,
      favoriteOnly: false,
      libraryIds: [],
      historyEnabled: false,
      fuzzyRerank: true,
      synonymExpand: true,
    };
  }
}

function savePrefs(p: AssistantPrefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    // ignore
  }
}

function normalizeProvider(p: string) {
  const t = (p || "").trim();
  if (!t) return "bigmodel:1";
  // providerId（含冒号）保持原样；否则作为旧值处理为小写（bigmodel/gemini）。
  if (t.includes(":")) return t;
  return t.toLowerCase();
}

function normalizeRetrieval(r: string) {
  const t = (r || "").trim().toLowerCase();
  if (t === "fts" || t === "vector" || t === "hybrid") return t;
  return "vector";
}

function short(s: string, max = 240) {
  const t = (s || "").trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max)}…`;
}

export function AiView(props: { embedded?: boolean } = {}) {
  const embedded = !!props.embedded;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [status, setStatus] = useState("");

  const [boot, setBoot] = useState<BootstrapResponse | null>(null);
  const [providers, setProviders] = useState<SummarizeProviderInfo[]>([]);
  const [loadingProviders, setLoadingProviders] = useState(false);

  const [prefs, setPrefs] = useState<AssistantPrefs>(() => loadPrefs());
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [input, setInput] = useState("");
  const [lastResp, setLastResp] = useState<AgentChatResponse | null>(null);
  const [infoOpen, setInfoOpen] = useState(false);

  // Synonyms dictionary editor (global + per-library).
  const [synOpen, setSynOpen] = useState(false);
  const [synScope, setSynScope] = useState<SynonymsScope>("global");
  const [synLibraryId, setSynLibraryId] = useState("");
  const [synPath, setSynPath] = useState("");
  const [synText, setSynText] = useState("");
  const [synErr, setSynErr] = useState("");
  const [synBusy, setSynBusy] = useState(false);
  const [synDirty, setSynDirty] = useState(false);

  const bottomRef = useRef<HTMLDivElement | null>(null);

  async function refreshBootstrap() {
    const b = await api.bootstrap();
    setBoot(b);
    // Init library selection once (prefer stored prefs, else default lib).
    setPrefs((prev) => {
      if (prev.libraryIds && prev.libraryIds.length > 0) return prev;
      const def = b.defaultLibraryId ? [b.defaultLibraryId] : b.libraries[0]?.id ? [b.libraries[0].id] : [];
      const next = { ...prev, libraryIds: def };
      savePrefs(next);
      return next;
    });
  }

  useEffect(() => {
    refreshBootstrap().catch((e) => setErr(asErrorMessage(e)));
  }, []);

  // Load AI provider pool (same as “批量摘要”列表).
  useEffect(() => {
    setLoadingProviders(true);
    api
      .aiSummarizeProviders()
      .then((list) => setProviders(list))
      .catch(() => setProviders([]))
      .finally(() => setLoadingProviders(false));
  }, []);

  // Reconcile legacy provider values / missing providerId.
  useEffect(() => {
    if (providers.length === 0) return;
    setPrefs((prev) => {
      let cur = normalizeProvider(prev.provider);
      if (cur === "bigmodel") cur = "bigmodel:1";
      if (cur === "gemini") cur = "gemini:1";
      if (providers.some((p) => p.id === cur)) {
        if (cur === prev.provider) return prev;
        const next = { ...prev, provider: cur };
        savePrefs(next);
        return next;
      }
      const prefer = providers.find((p) => p.id.startsWith("bigmodel:"))?.id || providers[0].id;
      const next = { ...prev, provider: prefer };
      savePrefs(next);
      return next;
    });
  }, [providers]);

  useEffect(() => {
    // Auto-scroll to bottom on new messages / response.
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, lastResp?.answer]);

  const selectedProviderInfo = useMemo(() => {
    const pid = normalizeProvider(prefs.provider);
    return providers.find((p) => p.id === pid) || null;
  }, [providers, prefs.provider]);

  const selectedLibNames = useMemo(() => {
    if (!boot) return "";
    const map = new Map(boot.libraries.map((l) => [l.id, l.name] as const));
    const names = prefs.libraryIds.map((id) => map.get(id)).filter(Boolean) as string[];
    return names.join("、");
  }, [boot, prefs.libraryIds]);

  const canSend = !busy && !!input.trim() && prefs.libraryIds.length > 0;

  function updatePrefs(partial: Partial<AssistantPrefs>) {
    setPrefs((prev) => {
      const next: AssistantPrefs = {
        ...prev,
        ...partial,
        provider: normalizeProvider((partial.provider ?? prev.provider) as string),
        retrieval: normalizeRetrieval((partial.retrieval ?? prev.retrieval) as string),
        limit: Math.max(1, Math.min(20, Number(partial.limit ?? prev.limit) || 8)),
      };
      savePrefs(next);
      return next;
    });
  }

  function defaultLibraryForSynonyms() {
    if (prefs.libraryIds.length > 0) return prefs.libraryIds[0];
    if (boot?.defaultLibraryId) return boot.defaultLibraryId;
    if (boot?.libraries?.[0]?.id) return boot.libraries[0].id;
    return "";
  }

  async function loadSynonyms(scope: SynonymsScope, libraryId?: string) {
    setSynErr("");
    setSynBusy(true);
    try {
      const r = await api.synonymsRead({ scope, libraryId: scope === "library" ? libraryId : undefined });
      setSynPath(r.path);
      setSynText(r.content);
      setSynDirty(false);
    } catch (e) {
      setSynErr(asErrorMessage(e));
    } finally {
      setSynBusy(false);
    }
  }

  async function openSynonymsEditor(scope: SynonymsScope) {
    const libId = scope === "library" ? defaultLibraryForSynonyms() : "";
    if (scope === "library") setSynLibraryId(libId);
    setSynScope(scope);
    setSynOpen(true);
    await loadSynonyms(scope, libId);
  }

  async function saveSynonyms() {
    setSynErr("");
    setSynBusy(true);
    try {
      const r = await api.synonymsWrite({
        scope: synScope,
        libraryId: synScope === "library" ? synLibraryId : undefined,
        content: synText,
      });
      setSynPath(r.path);
      setSynText(r.content);
      setSynDirty(false);
      setStatus("同义词词典已保存");
    } catch (e) {
      setSynErr(asErrorMessage(e));
    } finally {
      setSynBusy(false);
    }
  }

  async function send() {
    if (!canSend) return;
    setBusy(true);
    setErr("");
    setStatus("");
    setLastResp(null);

    const rawInput = input.trim();

    // Slash command: "/ <query>" => local-only link list (skip LLM).
    // Motivation: make the "do we call AI" decision explicit and predictable.
    let forceLocalLinks = false;
    let retrievalOverride = "";
    let reqUserContent = rawInput;
    if (rawInput.startsWith("/")) {
      const rest = rawInput.replace(/^\/+/, "").trim();
      if (!rest) {
        // Show help without hitting backend.
        setMessages((prev) => [
          ...(prefs.historyEnabled ? prev : []),
          { role: "assistant", content: "斜杠命令：输入 `/关键词` 直接本地检索并返回链接列表（不调用 AI）。\n示例：`/WSDM 2026 注册`" },
        ]);
        setInput("");
        setBusy(false);
        return;
      }
      forceLocalLinks = true;
      retrievalOverride = "fts"; // keep it local & fast by default
      reqUserContent = rest;
    }

    const userMsg: AgentMessage = { role: "user", content: rawInput };
    // 默认单轮：不带历史上下文，减少“上下文污染/成本/不确定性”。
    // 用户可在左侧打开“历史（多轮）”后再开启多轮追问体验。
    const baseMsgs = prefs.historyEnabled ? messages : [];
    const nextMsgs = [...baseMsgs, userMsg];
    setMessages(prefs.historyEnabled ? nextMsgs : [userMsg]);
    setInput("");

    try {
      const reqMsgs: AgentMessage[] = (prefs.historyEnabled ? nextMsgs.slice(-20) : [userMsg]).map((m, i, arr) => {
        // Only rewrite the *last* user message for this request (so the backend sees clean query).
        if (i === arr.length - 1 && m.role === "user") return { ...m, content: reqUserContent };
        // For history messages, keep as-is (display == request) to avoid confusion.
        return m;
      });
      const resp = await api.agentChat({
        messages: reqMsgs,
        libraryIds: prefs.libraryIds,
        retrieval: retrievalOverride || prefs.retrieval,
        limit: prefs.limit,
        favoriteOnly: prefs.favoriteOnly,
        forceLocalLinks,
        fuzzyRerank: prefs.fuzzyRerank,
        synonymExpand: prefs.synonymExpand,
        provider: prefs.provider,
        model: prefs.model,
      });

      setLastResp(resp);
      setMessages((prev) => [...prev, { role: "assistant", content: resp.answer || "(空响应)" }]);
      setStatus(`完成：${resp.usedProvider}/${resp.usedModel} | ${resp.usedRetrieval} | 引用 ${resp.hits?.length ?? 0} 条`);
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function clearChat() {
    setMessages([]);
    setLastResp(null);
    setErr("");
    setStatus("");
  }

  async function openHit(h: SearchHit) {
    if (!h.url) return;
    try {
      await openByDefault({ url: h.url, title: h.title, libraryId: h.libraryId, rowId: h.id });
    } catch (e) {
      setErr(asErrorMessage(e));
    }
  }

  function addHitsToSelection(hits: SearchHit[]) {
    if (!hits || hits.length === 0) return;
    try {
      window.dispatchEvent(new CustomEvent("zys:selection:add", { detail: { hits } }));
      setStatus(`已加入“已选中”：${hits.length} 条`);
    } catch {
      // ignore
    }
  }

  function navigateToSearch() {
    try {
      window.dispatchEvent(new CustomEvent("zys:navigate", { detail: { page: "search" } }));
    } catch {
      // ignore
    }
  }

  async function fetchBodiesForHits(hits: SearchHit[]) {
    if (!hits || hits.length === 0) return;
    setBusy(true);
    setErr("");
    try {
      const jobs = hits.map((h) => ({ libraryId: h.libraryId, rowId: h.id }));
      const st = await api.geminiFetchStartJobs(jobs);
      setStatus(`已开始抓取正文：${st.queued} 条`);
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function digestHits(hits: SearchHit[]) {
    if (!hits || hits.length === 0) return;
    setBusy(true);
    setErr("");
    try {
      const jobs = hits.map((h) => ({ libraryId: h.libraryId, rowId: h.id }));
      const opts = loadDigestPrefs();
      const st = await api.digestStartJobs(jobs, opts);
      setStatus(`已开始生成摘要：${st.queued} 条`);
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`app ${embedded ? "app-embedded" : ""}`}>
      <header className="topbar">
        <div className="topbar-title">AI 助手（对话检索）</div>
        <div className="topbar-search">
          <div className="small">提示：AI 会先检索，再基于检索结果回答（不会凭空编造链接）。</div>
        </div>
      </header>

      <div className="workspace" style={{ gridTemplateColumns: "320px 1fr", padding: 12 }}>
        <section className="col col-left" style={{ minWidth: 0 }}>
          <div className="panel">
            <div className="panel-title">检索范围</div>
            {!boot ? <div className="empty">加载中…</div> : null}
            {boot ? (
              <>
                <div className="small">已选：{selectedLibNames || "（未选择）"}</div>
                <div style={{ height: 8 }} />
                <div className="small" style={{ color: "#6b7280" }}>
                  勾选多个库可跨库检索；但可能更慢。
                </div>
                <div style={{ height: 10 }} />
                <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 220, overflow: "auto" }}>
                  {boot.libraries.map((l) => {
                    const checked = prefs.libraryIds.includes(l.id);
                    return (
                      <label key={l.id} className="toggle" style={{ alignItems: "center" }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            const on = e.currentTarget.checked;
                            const next = on ? [...prefs.libraryIds, l.id] : prefs.libraryIds.filter((x) => x !== l.id);
                            updatePrefs({ libraryIds: next });
                          }}
                        />
                        {l.name}
                      </label>
                    );
                  })}
                </div>
              </>
            ) : null}
          </div>

          <div className="panel">
            <div className="panel-title">AI 设置</div>
            <div className="field">
              <div className="field-label">Provider</div>
              <div className="row" style={{ gap: 8 }}>
                <select
                  value={prefs.provider}
                  disabled={busy || loadingProviders}
                  onChange={(e) => updatePrefs({ provider: e.currentTarget.value })}
                  title="来自【批量摘要】同一份 Provider 池（secrets/ai.secrets.local.json）"
                >
                  {providers.length === 0 ? (
                    <option value="bigmodel:1">（未检测到 Provider）</option>
                  ) : (
                    providers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))
                  )}
                </select>
                <button
                  className="btn-secondary"
                  disabled={busy || loadingProviders}
                  onClick={async () => {
                    setLoadingProviders(true);
                    setErr("");
                    try {
                      const list = await api.aiSummarizeProviders();
                      setProviders(list);
                      setStatus(`已加载 ${list.length} 个 AI Provider`);
                    } catch (e2) {
                      setErr(asErrorMessage(e2));
                    } finally {
                      setLoadingProviders(false);
                    }
                  }}
                  title="重新读取 Provider 池"
                >
                  {loadingProviders ? "加载中…" : "刷新"}
                </button>
              </div>
            </div>
            <div className="field">
              <div className="field-label">Model</div>
              <input
                value={prefs.model}
                disabled={busy}
                onChange={(e) => updatePrefs({ model: e.currentTarget.value })}
                placeholder={selectedProviderInfo ? `留空=默认：${selectedProviderInfo.model}` : "留空=使用默认模型"}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
              />
              <div className="small" style={{ marginTop: 6 }}>
                说明：留空会使用 Provider 默认模型；如需切换模型，可在此处覆盖（不同 Provider 的可用模型不同）。
              </div>
            </div>

            <div className="field">
              <div className="field-label" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span>检索方式</span>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() => setInfoOpen(true)}
                  title="查看说明"
                  style={{ padding: "2px 8px", borderRadius: 8, display: "inline-flex", alignItems: "center", gap: 6 }}
                >
                  <IconInfo size={14} />
                  <span className="small" style={{ color: "#374151" }}>
                    说明
                  </span>
                </button>
              </div>
              <select value={prefs.retrieval} disabled={busy} onChange={(e) => updatePrefs({ retrieval: e.currentTarget.value })}>
                <option value="vector">语义（向量）</option>
                <option value="fts">关键词（FTS）</option>
                <option value="hybrid">混合（向量 + 关键词）</option>
              </select>
            </div>

            <div className="field">
              <label className="toggle">
                <input
                  type="checkbox"
                  checked={prefs.fuzzyRerank}
                  disabled={busy}
                  onChange={(e) => updatePrefs({ fuzzyRerank: e.currentTarget.checked })}
                />
                拼写容错（模糊匹配）
              </label>
              <div className="small" style={{ marginTop: 6 }}>
                打错/拼错也能找；会对候选结果做本地重排，必要时再做一次轻量兜底扫描。
              </div>
            </div>

            <div className="field">
              <label className="toggle">
                <input
                  type="checkbox"
                  checked={prefs.synonymExpand}
                  disabled={busy}
                  onChange={(e) => updatePrefs({ synonymExpand: e.currentTarget.checked })}
                />
                同义词扩展
              </label>
              <div className="small" style={{ marginTop: 6 }}>
                用本地小词典扩展常见表达（例如 报名/注册/registration），提高召回。
              </div>
              <div className="row" style={{ gap: 8, marginTop: 8 }}>
                <button className="btn-secondary" type="button" disabled={busy} onClick={() => void openSynonymsEditor("global")}>
                  编辑全局词典
                </button>
                <button
                  className="btn-secondary"
                  type="button"
                  disabled={busy || (boot?.libraries?.length || 0) === 0}
                  onClick={() => void openSynonymsEditor("library")}
                  title="编辑指定库的同义词（覆盖/补充全局词典）"
                >
                  编辑库词典
                </button>
              </div>
            </div>

            <div className="field">
              <div className="field-label">引用条数（上下文）</div>
              <input
                type="number"
                value={prefs.limit}
                min={1}
                max={20}
                disabled={busy}
                onChange={(e) => updatePrefs({ limit: Number(e.currentTarget.value) })}
              />
            </div>

            <div className="field">
              <label className="toggle">
                <input
                  type="checkbox"
                  checked={prefs.favoriteOnly}
                  disabled={busy}
                  onChange={(e) => updatePrefs({ favoriteOnly: e.currentTarget.checked })}
                />
                仅收藏
              </label>
            </div>

            <div className="field">
              <label className="toggle">
                <input
                  type="checkbox"
                  checked={prefs.historyEnabled}
                  disabled={busy}
                  onChange={(e) => updatePrefs({ historyEnabled: e.currentTarget.checked })}
                />
                历史（多轮）
              </label>
              <div className="small" style={{ marginTop: 6 }}>
                说明：默认关闭（单轮更稳定/更省钱）。开启后，可用“继续/上一个/给链接”等追问方式。
              </div>
            </div>

            <div className="row">
              <button className="btn-secondary" disabled={busy} onClick={() => clearChat()}>
                清空对话
              </button>
            </div>
          </div>

          <div className="panel">
            <div className="panel-title">状态</div>
            <div className="footer">
              {busy ? <span className="pill">思考中…</span> : null}
              {status ? <span className="pill pill-ok">{status}</span> : null}
              {err ? <span className="pill pill-err">{err}</span> : null}
            </div>
            <div className="small" style={{ marginTop: 8 }}>
              注意：若报错“未配置 key”，请检查 `secrets/ai.secrets.local.json`。
            </div>
          </div>
        </section>

        <section className="col col-right" style={{ minWidth: 0 }}>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 420px",
              // Make the inner grid fill the available height so each panel can scroll independently.
              // Without this, the grid (and panels) may grow with content, causing the whole page to scroll
              // and making it impossible to scroll back to earlier chat messages.
              gridTemplateRows: "minmax(0, 1fr)",
              gap: 12,
              alignItems: "stretch",
              minHeight: 0,
              flex: 1,
            }}
          >
            <div className="panel panel-fill" style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
              <div className="panel-title">对话</div>
              <div style={{ flex: 1, minHeight: 0, overflow: "auto", paddingRight: 6 }}>
                {messages.length === 0 ? (
                  <div className="empty">
                    你可以这样问：
                    <div style={{ height: 6 }} />
                    <div className="small">- “我之前问过关于 WSDM 2026 注册的对话，链接给我”</div>
                    <div className="small">- “帮我找一个关于串口通信/ubuntu 串口工具的对话”</div>
                    <div className="small">- “我记得有个对话讲端口占用排查，找出来”</div>
                  </div>
                ) : null}

                {messages.map((m, idx) => {
                  const isUser = m.role === "user";
                  return (
                    <div key={idx} style={{ marginBottom: 10 }}>
                      <div className="small" style={{ fontWeight: 700, color: isUser ? "#111827" : "#2563eb" }}>
                        {isUser ? "你" : "AI"}
                      </div>
                      <div className="mono" style={{ whiteSpace: "pre-wrap", lineHeight: 1.5 }}>
                        {m.content}
                      </div>
                    </div>
                  );
                })}
                <div ref={bottomRef} />
              </div>

              <div style={{ borderTop: "1px solid #e5e7eb", paddingTop: 10 }}>
                <textarea
                  value={input}
                  disabled={busy}
                  placeholder={prefs.libraryIds.length === 0 ? "请先在左侧勾选要检索的库…" : "描述你要找的内容，然后回车发送…"}
                  rows={3}
                  spellCheck={false}
                  onChange={(e) => setInput(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void send();
                    }
                  }}
                />
                <div className="row" style={{ justifyContent: "space-between", marginTop: 8 }}>
                  <div className="small" style={{ color: "#6b7280" }}>
                    Enter 发送 · Shift+Enter 换行 · `/关键词` 本地直出链接
                  </div>
                  <button disabled={!canSend} onClick={() => void send()}>
                    发送
                  </button>
                </div>
              </div>
            </div>

            <div className="panel panel-fill" style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
              <div className="panel-title">命中结果</div>
              <div className="small" style={{ color: "#6b7280" }}>
                说明：右侧展示“本次检索命中/引用”的对话列表，可一键加入已选、抓取正文或生成摘要。
              </div>

              <div style={{ height: 8 }} />

              {lastResp?.hits?.length ? (
                <>
                  <div className="row" style={{ alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                    <div className="small" style={{ fontWeight: 700 }}>
                      本次命中（{lastResp.hits.length}）
                    </div>
                    <div className="row" style={{ gap: 8, flexWrap: "wrap", justifyContent: "flex-end" }}>
                      <button className="btn-secondary" disabled={busy} onClick={() => addHitsToSelection(lastResp.hits)}>
                        加入已选
                      </button>
                      <button className="btn-secondary" disabled={busy} onClick={() => navigateToSearch()}>
                        去搜索页
                      </button>
                      <button className="btn-secondary" disabled={busy} onClick={() => void fetchBodiesForHits(lastResp.hits)}>
                        抓取正文
                      </button>
                      <button className="btn-secondary" disabled={busy} onClick={() => void digestHits(lastResp.hits)}>
                        生成摘要
                      </button>
                    </div>
                  </div>

                  <div className="small mono" style={{ marginTop: 6, color: "#6b7280" }}>
                    使用：{lastResp.usedProvider}/{lastResp.usedModel} · 检索：{lastResp.usedRetrieval}
                  </div>

                  <div style={{ height: 10 }} />

                  <div style={{ flex: 1, minHeight: 0, overflow: "auto", paddingRight: 6 }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      {lastResp.hits.map((h, i) => (
                        <div key={`${h.libraryId}-${h.id}-${i}`} className="card" style={{ padding: 10 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div className="small" style={{ fontWeight: 700 }}>
                                [{i + 1}] {short(h.title, 90)}
                              </div>
                              <div className="small" style={{ color: "#6b7280" }}>
                                {h.libraryName} · {h.account ? `账号：${short(h.account, 30)}` : ""}
                              </div>
                              <div className="small mono">{short(h.url, 120)}</div>
                              {h.explain ? (
                                <div className="small" style={{ color: "#6b7280" }} title={h.explain}>
                                  {short(h.explain, 140)}
                                </div>
                              ) : null}
                            </div>
                            <div className="row" style={{ gap: 8 }}>
                              <button className="btn-secondary" disabled={busy} onClick={() => addHitsToSelection([h])}>
                                加入已选
                              </button>
                              <button className="btn-secondary" disabled={busy} onClick={() => void openHit(h)}>
                                打开
                              </button>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </>
              ) : (
                <div className="empty" style={{ flex: 1 }}>
                  暂无命中结果。
                </div>
              )}
            </div>
          </div>
        </section>
      </div>

      {infoOpen ? (
        <div className="modal-backdrop" onClick={() => !busy && setInfoOpen(false)}>
          <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">AI 助手：检索增强说明</div>
            <div className="modal-body">
              <div className="small" style={{ color: "#374151", lineHeight: 1.65 }}>
                <div>
                  <b>语义（向量）</b>：embedding + Qdrant，适合“记得很模糊/同义词很多/意思相近”的情况（需要先到【向量】页为目标库建索引）。
                </div>
                <div style={{ height: 8 }} />
                <div>
                  <b>关键词（FTS）</b>：SQLite FTS（BM25 排序），速度最快，适合记得明确关键词的情况。
                </div>
                <div style={{ height: 8 }} />
                <div>
                  <b>混合</b>：语义 + 关键词的联合召回，并去重合并（通常更稳）。
                </div>
                <div style={{ height: 8 }} />
                <div>
                  <b>拼写容错（模糊匹配）</b>：本地使用 RapidFuzz（开源）做相似度重排，提升“打错/拼错”场景命中率；当 FTS/LIKE 0 命中时，会对每个库的最近若干条记录做一次轻量兜底扫描。
                </div>
                <div style={{ height: 8 }} />
                <div>
                  <b>同义词扩展</b>：本地小词典，把“报名/注册/registration”等常见表达扩展为多次 FTS 查询并合并结果（仍然很快）。
                </div>
                <div style={{ height: 8 }} />
                <div>
                  <b>斜杠命令</b>：输入 <span className="mono">/关键词</span> 可强制“只做本地检索并返回链接列表”（不调用 AI）。
                </div>
              </div>
            </div>
            <div className="modal-actions">
              <button className="modal-ok" onClick={() => setInfoOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {synOpen ? (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (busy || synBusy) return;
            setSynOpen(false);
          }}
        >
          <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">同义词词典（可选增强）</div>
            <div className="modal-body">
              <div className="row" style={{ gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                <div className="small" style={{ fontWeight: 700 }}>
                  范围
                </div>
                <select
                  value={synScope}
                  disabled={synBusy}
                  onChange={(e) => {
                    const v = e.currentTarget.value as SynonymsScope;
                    setSynScope(v);
                    const libId = v === "library" ? (synLibraryId || defaultLibraryForSynonyms()) : "";
                    if (v === "library") setSynLibraryId(libId);
                    void loadSynonyms(v, libId);
                  }}
                >
                  <option value="global">全局</option>
                  <option value="library">按库</option>
                </select>

                {synScope === "library" ? (
                  <>
                    <div className="small" style={{ fontWeight: 700 }}>
                      库
                    </div>
                    <select
                      value={synLibraryId}
                      disabled={synBusy}
                      onChange={(e) => {
                        const id = e.currentTarget.value;
                        setSynLibraryId(id);
                        void loadSynonyms("library", id);
                      }}
                    >
                      {(boot?.libraries || []).map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.name}
                        </option>
                      ))}
                    </select>
                  </>
                ) : null}

                <button
                  className="btn-secondary"
                  type="button"
                  disabled={synBusy}
                  onClick={() => {
                    const id = synScope === "library" ? (synLibraryId || defaultLibraryForSynonyms()) : undefined;
                    void loadSynonyms(synScope, id);
                  }}
                >
                  重新加载
                </button>
              </div>

              <div className="small" style={{ marginTop: 8, color: "#6b7280" }}>
                文件：<span className="mono">{synPath || "(未加载)"}</span>
                {synDirty ? <span style={{ marginLeft: 8, color: "#b45309" }}>（未保存）</span> : null}
              </div>

              <div style={{ height: 8 }} />

              <textarea
                value={synText}
                disabled={synBusy}
                rows={14}
                spellCheck={false}
                onChange={(e) => {
                  setSynText(e.currentTarget.value);
                  setSynDirty(true);
                }}
                placeholder='示例：{ "version": 1, "synonyms": { "注册": ["报名","registration"] } }'
              />

              {synErr ? (
                <div className="small" style={{ marginTop: 8, color: "#b91c1c" }}>
                  {synErr}
                </div>
              ) : null}

              <div className="small" style={{ marginTop: 8, color: "#6b7280", lineHeight: 1.6 }}>
                提示：保存时会自动去重/规范化（ASCII 会转为小写）。该词典仅用于“同义词扩展”，不会改动你的原始数据。
              </div>
            </div>
            <div className="modal-actions">
              <button className="btn-secondary" disabled={synBusy} onClick={() => setSynOpen(false)}>
                关闭
              </button>
              <button className="modal-ok" disabled={synBusy || !synDirty} onClick={() => void saveSynonyms()}>
                保存
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

// NetworkView: 网络/代理 Profiles + 模块绑定（V1）

import { useCallback, useEffect, useMemo, useState } from "react";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { asErrorMessage } from "../lib/errors";
import { api } from "../lib/tauri";
import type { BootstrapResponse, NetProfile, NetworkSettings, NetTestResult } from "../lib/types";

type ConfirmState =
  | null
  | {
      title: string;
      message: string;
      confirmText: string;
      danger?: boolean;
      action: () => void | Promise<void>;
    };

function nowId() {
  return `p_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e9).toString(36)}`;
}

function isBuiltin(id: string) {
  return id === "system" || id === "direct";
}

export function NetworkView(props: { embedded?: boolean } = {}) {
  // embedded=true means rendered inside main window (not a separate Tauri window).
  // In that mode we should not close the whole app on ESC/“关闭”.
  const embedded = !!props.embedded;
  const [boot, setBoot] = useState<BootstrapResponse | null>(null);
  const [draft, setDraft] = useState<NetworkSettings | null>(null);
  const [savedJson, setSavedJson] = useState<string>("");
  const [selectedProfileId, setSelectedProfileId] = useState<string>("system");

  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [err, setErr] = useState("");
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [testingModule, setTestingModule] = useState<string>("");
  const [testResults, setTestResults] = useState<Record<string, NetTestResult>>({});

  const [testUrl, setTestUrl] = useState<Record<string, string>>({
    qdrant_download: "https://api.github.com",
    qdrant_remote: "http://127.0.0.1:6333/readyz",
    ai_embed: "https://open.bigmodel.cn",
    ai_chat: "https://open.bigmodel.cn",
    gemini_fetch: "https://gemini.google.com",
    // When workers.dev is blocked, users can bind this module to an HTTP proxy profile (e.g. 127.0.0.1:7890).
    license_backend: "https://workers.dev",
  });

  const refresh = useCallback(async () => {
    const b = await api.bootstrap();
    setBoot(b);
    setDraft(b.network);
    try {
      setSavedJson(JSON.stringify(b.network || {}));
    } catch {
      setSavedJson("");
    }
    // Keep current selection if it still exists after refresh; otherwise fallback to system.
    setSelectedProfileId((prev) => (b.network?.profiles?.some((p) => p.id === prev) ? prev : "system"));
  }, []);

  const notifyMainChanged = useCallback(async (reason: string) => {
    try {
      const cur = getCurrentWebviewWindow();
      await cur.emitTo("main", "zys:store-changed", { reason, ts: Date.now() });
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    refresh().catch((e) => setErr(asErrorMessage(e)));
  }, [refresh]);

  const profiles = draft?.profiles || [];
  const selectedProfile = useMemo(() => profiles.find((p) => p.id === selectedProfileId) || null, [profiles, selectedProfileId]);

  function updateSelectedProfile(patch: Partial<NetProfile>) {
    if (!draft) return;
    setDraft((prev) => {
      if (!prev) return prev;
      const nextProfiles = prev.profiles.map((p) => (p.id === selectedProfileId ? { ...p, ...patch } : p));
      return { ...prev, profiles: nextProfiles };
    });
  }

  function addProfile() {
    if (!draft) {
      setErr("配置尚未加载，请稍后再试");
      return;
    }
    const id = nowId();
    const p: NetProfile = {
      id,
      name: "新代理",
      mode: "manual",
      proxyUrl: "http://127.0.0.1:7890",
      timeoutMs: 45000,
      connectTimeoutMs: 15000,
      retries: 2,
      minIntervalMs: 0,
      maxConcurrency: 4,
    };
    setDraft((prev) => {
      if (!prev) return prev;
      return { ...prev, profiles: [...prev.profiles, p] };
    });
    setSelectedProfileId(id);
  }

  function deleteProfile(profileId: string) {
    if (!draft) return;
    if (isBuiltin(profileId)) {
      setErr("内置 Profile 不能删除（system/direct）");
      return;
    }
    setConfirm({
      title: "删除 Profile",
      message: `确定删除该 Profile 吗？（不会影响已保存的库数据，仅影响出网配置）`,
      confirmText: "删除",
      danger: true,
      action: () => {
        setDraft((prev) => {
          if (!prev) return prev;
          const nextProfiles = prev.profiles.filter((p) => p.id !== profileId);
          // Fix bindings that referenced it.
          const b = { ...prev.bindings };
          const fallback = "system";
          if (b.qdrantDownloadProfileId === profileId) b.qdrantDownloadProfileId = fallback;
          if (b.qdrantRemoteProfileId === profileId) b.qdrantRemoteProfileId = fallback;
          if (b.aiEmbedProfileId === profileId) b.aiEmbedProfileId = fallback;
          if (b.aiChatProfileId === profileId) b.aiChatProfileId = fallback;
          if (b.geminiFetchProfileId === profileId) b.geminiFetchProfileId = fallback;
          if (b.licenseBackendProfileId === profileId) b.licenseBackendProfileId = fallback;
          return { ...prev, profiles: nextProfiles, bindings: b };
        });
        setSelectedProfileId("system");
        setConfirm(null);
      },
    });
  }

  async function save() {
    if (!draft) return;
    setBusy(true);
    setErr("");
    setStatus("");
    try {
      const saved = await api.netSetSettings(draft);
      setDraft(saved);
      try {
        setSavedJson(JSON.stringify(saved || {}));
      } catch {
        setSavedJson("");
      }
      setBoot((prev) => (prev ? { ...prev, network: saved } : prev));
      setStatus("已保存网络配置");
      await notifyMainChanged("net_set_settings");
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const dirty = useMemo(() => {
    if (!draft) return false;
    try {
      const now = JSON.stringify(draft || {});
      return savedJson ? now !== savedJson : false;
    } catch {
      return false;
    }
  }, [draft, savedJson]);

  async function test(module: string) {
    setBusy(true);
    setErr("");
    setStatus("");
    try {
      const url = (testUrl[module] || "").trim();
      if (!url) {
        setErr("请先填写测试 URL");
        return;
      }
      setTestingModule(module);
      // Use current draft (even if not saved yet) to reduce confusion.
      const r = draft ? await api.netTestWithSettings(draft, module, url) : await api.netTest(module, url);
      setTestResults((prev) => ({ ...prev, [module]: r }));
      setStatus(`${module}：${r.ok ? "OK" : "FAIL"} | ${r.message} | ${r.elapsedMs}ms | profile=${r.usedProfileName}`);
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setTestingModule("");
      setBusy(false);
    }
  }

  // ESC: close confirm dialog if open; otherwise close this window.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (confirm && !busy) {
        e.preventDefault();
        e.stopPropagation();
        setConfirm(null);
        return;
      }
      if (embedded) {
        // Embedded in main window: don't close the whole app.
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      try {
        getCurrentWebviewWindow().close();
      } catch {
        // ignore
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [confirm, busy, embedded]);

  const moduleRows = useMemo(() => {
    return [
      { key: "qdrant_download", label: "Qdrant 下载（GitHub Releases）", bindKey: "qdrantDownloadProfileId" as const },
      { key: "qdrant_remote", label: "Qdrant 远程访问（HTTP）", bindKey: "qdrantRemoteProfileId" as const },
      { key: "ai_embed", label: "AI Embedding（向量）", bindKey: "aiEmbedProfileId" as const },
      { key: "ai_chat", label: "AI 助手对话", bindKey: "aiChatProfileId" as const },
      { key: "ai_summarize", label: "AI 摘要/压缩（BigModel/Gemini）", bindKey: "aiSummarizeProfileId" as const },
      { key: "gemini_fetch", label: "Gemini 正文抓取", bindKey: "geminiFetchProfileId" as const },
      { key: "license_backend", label: "授权后端（可选）", bindKey: "licenseBackendProfileId" as const },
    ];
  }, []);

  function resetBindings() {
    if (!draft) return;
    setConfirm({
      title: "重置模块绑定",
      message: "将所有模块的 Profile 绑定重置为「系统代理/VPN（system）」？（不会删除 Profiles）",
      confirmText: "重置",
      danger: false,
      action: () => {
        setDraft((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            bindings: {
              ...prev.bindings,
              qdrantDownloadProfileId: "system",
              qdrantRemoteProfileId: "system",
              aiEmbedProfileId: "system",
              aiChatProfileId: "system",
              aiSummarizeProfileId: "system",
              geminiFetchProfileId: "system",
              licenseBackendProfileId: "system",
            },
          };
        });
        setConfirm(null);
      },
    });
  }

  return (
    <div className={embedded ? "app app-embedded license-only network-settings-page" : "app license-only network-settings-page"}>
      <header className="topbar">
        <div className="topbar-title">网络 / 代理</div>
        <div className="topbar-search">
          {dirty ? <span className="pill pill-warn">未保存</span> : null}
          <button
            className="btn-secondary"
            disabled={busy}
            onClick={() => {
              if (!dirty) {
                refresh().catch((e) => setErr(asErrorMessage(e)));
                return;
              }
              setConfirm({
                title: "重新加载配置",
                message: "重新加载会覆盖当前未保存修改，是否继续？",
                confirmText: "继续",
                danger: true,
                action: async () => {
                  setConfirm(null);
                  await refresh();
                },
              });
            }}
          >
            重新加载
          </button>
          <button className="btn-secondary" disabled={busy || !draft} onClick={() => save()}>
            保存
          </button>
          {!embedded ? (
            <button
              className="btn-secondary"
              disabled={busy}
              onClick={() => {
                try {
                  getCurrentWebviewWindow().close();
                } catch {
                  // ignore
                }
              }}
              title="ESC 也可以关闭"
            >
              关闭
            </button>
          ) : null}
        </div>
      </header>

      <div className="small" style={{ padding: "8px 12px", color: "#6b7280" }}>
        提示：<strong>保存</strong>后才会影响应用的真实出网行为；“重新加载”会从已保存配置读取，可能覆盖你当前未保存的修改。
      </div>

      {confirm ? (
        <div className="modal-backdrop" onClick={() => !busy && setConfirm(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">{confirm.title}</div>
            <div className="modal-body">
              <div className="small">{confirm.message}</div>
            </div>
            <div className="modal-actions">
              <button className="btn-secondary" disabled={busy} onClick={() => setConfirm(null)}>
                取消（ESC）
              </button>
              <button
                className={confirm.danger ? "modal-ok modal-danger" : "modal-ok"}
                disabled={busy}
                onClick={() => confirm.action()}
              >
                {confirm.confirmText}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <div className="license-only-body">
        <section className="panel">
          <div className="panel-title">Profiles</div>
          <div className="small">
            Profile = 一套“出网策略”。内置提供：<strong>系统代理/VPN（system）</strong> 与 <strong>直连（direct）</strong>，用于兜底。
            <br />
            提示：system 不会显式指定代理，主要跟随系统路由/VPN/环境变量（不保证能读取 macOS 的“系统代理设置”）；如果你用 Clash/Surge 等本地代理，一般应使用“手动代理”并填写
            <span className="mono"> http://127.0.0.1:7890 </span>（或 <span className="mono">socks5://127.0.0.1:7891</span>）。
          </div>
          {!draft ? <div className="empty">加载中…</div> : null}
          {draft ? (
            <>
              <div className="row" style={{ marginBottom: 8 }}>
                <select value={selectedProfileId} disabled={busy} onChange={(e) => setSelectedProfileId(e.currentTarget.value)}>
                  {profiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} {isBuiltin(p.id) ? "(内置)" : ""}
                    </option>
                  ))}
                </select>
                <button className="btn-secondary" disabled={busy} onClick={addProfile}>
                  新增
                </button>
                <button className="lib-delete" disabled={busy || !selectedProfile || isBuiltin(selectedProfile.id)} onClick={() => deleteProfile(selectedProfileId)}>
                  删除
                </button>
              </div>

              {selectedProfile ? (
                <>
                  <div className="field">
                    <div className="field-label">名称</div>
                    <input value={selectedProfile.name} disabled={busy || isBuiltin(selectedProfile.id)} onChange={(e) => updateSelectedProfile({ name: e.currentTarget.value })} />
                  </div>

                  <div className="field">
                    <div className="field-label">模式</div>
                    <label className="toggle">
                      <input
                        type="radio"
                        name="net-mode"
                        checked={selectedProfile.mode === "system"}
                        disabled={busy || isBuiltin(selectedProfile.id)}
                        onChange={() => updateSelectedProfile({ mode: "system" })}
                      />
                      系统代理/VPN（不显式指定代理）
                    </label>
                    <div style={{ height: 6 }} />
                    <label className="toggle">
                      <input
                        type="radio"
                        name="net-mode"
                        checked={selectedProfile.mode === "direct"}
                        disabled={busy || isBuiltin(selectedProfile.id)}
                        onChange={() => updateSelectedProfile({ mode: "direct", proxyUrl: "" })}
                      />
                      直连（不走代理）
                    </label>
                    <div style={{ height: 6 }} />
                    <label className="toggle">
                      <input
                        type="radio"
                        name="net-mode"
                        checked={selectedProfile.mode === "manual"}
                        disabled={busy || isBuiltin(selectedProfile.id)}
                        onChange={() => updateSelectedProfile({ mode: "manual" })}
                      />
                      手动代理
                    </label>
                    {selectedProfile.mode === "manual" ? (
                      <div style={{ marginTop: 8 }}>
                        <input
                          value={selectedProfile.proxyUrl}
                          disabled={busy || isBuiltin(selectedProfile.id)}
                          onChange={(e) => updateSelectedProfile({ proxyUrl: e.currentTarget.value })}
                          placeholder="例如：http://127.0.0.1:7890 或 socks5h://127.0.0.1:7891"
                          autoCapitalize="off"
                          autoCorrect="off"
                          spellCheck={false}
                        />
                        <div className="small">
                          提示：如需账号密码，可写进 URL（例如：http://user:pass@127.0.0.1:7890）。workers.dev 在部分网络可能出现 DNS 污染，推荐用 socks5h（让代理端解析域名）。
                        </div>
                      </div>
                    ) : null}
                  </div>

                  <div className="field">
                    <div className="field-label">流量控制（V1：存储为主）</div>
                    <div className="small">
                      - 并发：同一时间最多并行多少请求（默认 4）
                      <br />- 最小间隔：两次请求之间至少等待多少毫秒（默认 0）
                      <br />- 重试次数：失败后最多重试多少次（默认 2）
                      <br />- 连接超时：建立连接最多等待多少毫秒（默认 15000）
                      <br />- 总超时：一次请求最多等待多少毫秒（默认 45000）
                    </div>
                    <div className="row">
                      <input
                        value={String(selectedProfile.maxConcurrency)}
                        disabled={busy || isBuiltin(selectedProfile.id)}
                        onChange={(e) => updateSelectedProfile({ maxConcurrency: Number(e.currentTarget.value || "0") })}
                        placeholder="并发 (默认 4)"
                        inputMode="numeric"
                        title="并发：同一时间最多并行多少请求"
                      />
                      <input
                        value={String(selectedProfile.minIntervalMs)}
                        disabled={busy || isBuiltin(selectedProfile.id)}
                        onChange={(e) => updateSelectedProfile({ minIntervalMs: Number(e.currentTarget.value || "0") })}
                        placeholder="最小间隔(ms) (默认 0)"
                        inputMode="numeric"
                        title="最小间隔：两次请求之间至少等待多少毫秒"
                      />
                      <input
                        value={String(selectedProfile.retries)}
                        disabled={busy || isBuiltin(selectedProfile.id)}
                        onChange={(e) => updateSelectedProfile({ retries: Number(e.currentTarget.value || "0") })}
                        placeholder="重试次数 (默认 2)"
                        inputMode="numeric"
                        title="重试次数：失败后最多重试多少次"
                      />
                    </div>
                    <div className="row" style={{ marginTop: 6 }}>
                      <input
                        value={String(selectedProfile.connectTimeoutMs)}
                        disabled={busy || isBuiltin(selectedProfile.id)}
                        onChange={(e) => updateSelectedProfile({ connectTimeoutMs: Number(e.currentTarget.value || "0") })}
                        placeholder="连接超时(ms) (默认 15000)"
                        inputMode="numeric"
                        title="连接超时：建立连接最多等待多少毫秒"
                      />
                      <input
                        value={String(selectedProfile.timeoutMs)}
                        disabled={busy || isBuiltin(selectedProfile.id)}
                        onChange={(e) => updateSelectedProfile({ timeoutMs: Number(e.currentTarget.value || "0") })}
                        placeholder="总超时(ms) (默认 45000)"
                        inputMode="numeric"
                        title="总超时：一次请求最多等待多少毫秒"
                      />
                    </div>
                  </div>
                </>
              ) : null}
            </>
          ) : null}
        </section>

        <section className="panel">
          <div className="panel-title">模块绑定</div>
          <div className="small">每个模块可以选择不同的 Profile（提高扩展性）。</div>
          <div className="small">提示：测试会优先使用你当前页面里的“草稿配置”（即使还没点保存）。真正生效仍以“保存”为准。</div>
          <div style={{ height: 8 }} />
          <div className="row">
            <button className="btn-secondary" disabled={busy || !draft} onClick={resetBindings}>
              重置模块绑定
            </button>
          </div>
          <div style={{ height: 8 }} />
          {!draft ? <div className="empty">加载中…</div> : null}
          {draft ? (
            <div className="trash-list">
                  {moduleRows.map((m) => (
                    <div key={m.key} className="trash-item">
                      <div className="trash-name">
                        <div className="truncate">
                          <strong>{m.label}</strong>
                        </div>
                        <div className="row" style={{ marginTop: 6 }}>
                          <select
                            value={(draft.bindings as any)[m.bindKey] as string}
                            disabled={busy}
                            onChange={(e) => {
                              const v = e.currentTarget.value;
                              setDraft((prev) => {
                                if (!prev) return prev;
                                return { ...prev, bindings: { ...prev.bindings, [m.bindKey]: v } as any };
                              });
                            }}
                          >
                            {profiles.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.name} {isBuiltin(p.id) ? "(内置)" : ""}
                              </option>
                            ))}
                          </select>
                          <button className="btn-secondary" disabled={busy} onClick={() => test(m.key)}>
                            测试
                          </button>
                          {testingModule === m.key ? <span className="spinner" title="测试中…" /> : null}
                          {testResults[m.key] ? (
                            <span className={testResults[m.key].ok ? "pill pill-ok" : "pill pill-err"}>
                              {testResults[m.key].ok ? "OK" : "FAIL"} {testResults[m.key].elapsedMs}ms
                            </span>
                          ) : null}
                        </div>
                        <div style={{ marginTop: 6 }}>
                          <input
                            value={testUrl[m.key] || ""}
                            disabled={busy}
                        onChange={(e) => {
                          const v = e.currentTarget.value;
                          setTestUrl((prev) => ({ ...prev, [m.key]: v }));
                        }}
                        placeholder="测试 URL（仅用于测试，不会保存）"
                        autoCapitalize="off"
                        autoCorrect="off"
                        spellCheck={false}
                      />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </section>

        <section className="panel">
          <div className="panel-title">状态</div>
          <div className="small">提示：本页只配置网络层，正文抓取/摘要/分块会在后续功能里使用这些设置。</div>
          <div className="footer">
            {busy ? <span className="pill">处理中…</span> : null}
            {status ? <span className="pill pill-ok">{status}</span> : null}
            {err ? <span className="pill pill-err">{err}</span> : null}
          </div>
          {boot?.appConfigDir ? (
            <div className="small">
              app_config_dir：<span className="mono">{boot.appConfigDir}</span>
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}

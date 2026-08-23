// 本页面集中管理批量打开、批量导出、批量摘要与高级搜索设置。

import { useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWebviewWindow, WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { isTauri } from "@tauri-apps/api/core";
import { IconActivity, IconChevronRight, IconInfo, IconRefresh, IconSettings } from "../components/icons";
import type {
  BootstrapResponse,
  DetectedBrowser,
  MeiliInstallResult,
  MeiliStatus,
  SummarizeAutotuneStatus,
  SummarizeProviderInfo,
  SummarizeProviderSmokeItem,
} from "../lib/types";
import { api } from "../lib/tauri";
import { asErrorMessage } from "../lib/errors";
import { bulkExportLabelSummary, loadBulkExportPrefs, saveBulkExportPrefs, type BulkExportPrefs } from "../lib/bulkExport";
import { digestPrefsSummary, loadDigestPrefs, saveDigestPrefs, type DigestPrefs } from "../lib/digestPrefs";
import { loadAdvancedPrefs, saveAdvancedPrefs, type AdvancedPrefs } from "../lib/advancedPrefs";
import {
  bulkOpenPrefsSummary,
  guessPlatformKind,
  loadBulkOpenPrefs,
  saveBulkOpenPrefs,
  type BulkOpenPrefs,
} from "../lib/open";

type AutoTuneDraft = { enabled: boolean; mode: "all" | "allowlist"; providerIds: string[] };

function normModelList(list: string[]): string[] {
  const uniq = Array.from(new Set((list || []).map((x) => (x || "").trim()).filter(Boolean)));
  uniq.sort();
  return uniq;
}

export function BulkSettingsView() {
  const win = useMemo(() => getCurrentWebviewWindow(), []);

  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [status, setStatus] = useState("");

  const [boot, setBoot] = useState<BootstrapResponse | null>(null);

  const [detectedBrowsers, setDetectedBrowsers] = useState<DetectedBrowser[]>([]);
  const [detectingBrowsers, setDetectingBrowsers] = useState(false);

  const [bulkOpenPrefs, setBulkOpenPrefs] = useState<BulkOpenPrefs>(() => loadBulkOpenPrefs());
  const [bulkOpenPrefsDraft, setBulkOpenPrefsDraft] = useState<BulkOpenPrefs>(() => loadBulkOpenPrefs());

  const [bulkExportPrefs, setBulkExportPrefs] = useState<BulkExportPrefs>(() => loadBulkExportPrefs());
  const [bulkExportPrefsDraft, setBulkExportPrefsDraft] = useState<BulkExportPrefs>(() => loadBulkExportPrefs());

  const [digestPrefs, setDigestPrefs] = useState<DigestPrefs>(() => loadDigestPrefs());
  const [digestPrefsDraft, setDigestPrefsDraft] = useState<DigestPrefs>(() => loadDigestPrefs());

  const [advPrefs, setAdvPrefs] = useState<AdvancedPrefs>(() => loadAdvancedPrefs());
  const [advPrefsDraft, setAdvPrefsDraft] = useState<AdvancedPrefs>(() => loadAdvancedPrefs());

  const [summarizeProviders, setSummarizeProviders] = useState<SummarizeProviderInfo[]>([]);
  const [loadingSummarizeProviders, setLoadingSummarizeProviders] = useState(false);
  const providerSelectAllRef = useRef<HTMLInputElement | null>(null);

  const [summarizeSmoke, setSummarizeSmoke] = useState<Record<string, SummarizeProviderSmokeItem>>({});
  const [loadingSummarizeSmoke, setLoadingSummarizeSmoke] = useState(false);
  const [smokeSummary, setSmokeSummary] = useState<string>("");

  const [autoTuneDraft, setAutoTuneDraft] = useState<AutoTuneDraft>({ enabled: true, mode: "all", providerIds: [] });
  const [autotuneStatus, setAutotuneStatus] = useState<SummarizeAutotuneStatus | null>(null);
  const [autotuneOpen, setAutotuneOpen] = useState(false);

  const [meiliStatus, setMeiliStatus] = useState<MeiliStatus | null>(null);
  const [meiliInstalling, setMeiliInstalling] = useState(false);
  const [meiliStarting, setMeiliStarting] = useState(false);
  const [meiliStopping, setMeiliStopping] = useState(false);
  const [meiliMsg, setMeiliMsg] = useState("");

  const [profileInfoOpen, setProfileInfoOpen] = useState(false);
  const [profileInfoPinned, setProfileInfoPinned] = useState(false);
  const profileInfoRef = useRef<HTMLSpanElement | null>(null);
  const profileInfoCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Model picker (per-provider override).
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelPickerProvider, setModelPickerProvider] = useState<SummarizeProviderInfo | null>(null);
  const [modelPickerDraft, setModelPickerDraft] = useState("");
  const [modelPickerModels, setModelPickerModels] = useState<string[]>([]);
  const [modelPickerShowAll, setModelPickerShowAll] = useState(false);
  const [modelPickerLoading, setModelPickerLoading] = useState(false);
  const [modelPickerMsg, setModelPickerMsg] = useState("");
  const [modelPickerErr, setModelPickerErr] = useState("");

  const modelPickerRecommended = useMemo(() => {
    const list = modelPickerModels;
    if (list.length === 0) return [] as string[];
    const score = (id: string) => {
      const s = (id || "").toLowerCase();
      let v = 1000;
      const bonus: Array<[string, number]> = [
        ["flash", -400],
        ["mini", -350],
        ["lite", -320],
        ["small", -280],
        ["turbo", -180],
        ["fast", -150],
        ["instruct", -90],
      ];
      for (const [k, d] of bonus) if (s.includes(k)) v += d;
      const penalty: Array<[string, number]> = [
        ["pro", 80],
        ["max", 120],
        ["ultra", 160],
        ["large", 140],
      ];
      for (const [k, d] of penalty) if (s.includes(k)) v += d;
      v += Math.min(120, Math.floor(s.length / 2));
      return v;
    };
    const uniq = normModelList(list);
    uniq.sort((a, b) => score(a) - score(b));
    return uniq.slice(0, 10);
  }, [modelPickerModels]);

  const dirty = useMemo(() => {
    const a = JSON.stringify(bulkOpenPrefsDraft) !== JSON.stringify(bulkOpenPrefs);
    const b = JSON.stringify(bulkExportPrefsDraft) !== JSON.stringify(bulkExportPrefs);
    const c = JSON.stringify(digestPrefsDraft) !== JSON.stringify(digestPrefs);
    const adv = JSON.stringify(advPrefsDraft) !== JSON.stringify(advPrefs);
    const tuneIds =
      autoTuneDraft.enabled && autoTuneDraft.mode === "allowlist" ? autoTuneDraft.providerIds : [];
    const bootEnabled = !!boot?.ai?.summarizeAutoTuneEnabled;
    const bootIds = (boot?.ai?.summarizeAutoTuneProviderIds ?? []).map((x) => x.trim()).filter(Boolean);
    const d =
      boot !== null &&
      (bootEnabled !== !!autoTuneDraft.enabled ||
        JSON.stringify([...new Set(bootIds)].sort()) !== JSON.stringify([...new Set(tuneIds)].sort()));
    return a || b || c || adv || d;
  }, [
    advPrefs,
    advPrefsDraft,
    autoTuneDraft,
    boot,
    bulkExportPrefs,
    bulkExportPrefsDraft,
    bulkOpenPrefs,
    bulkOpenPrefsDraft,
    digestPrefs,
    digestPrefsDraft,
  ]);

  const selectedProviderCount = useMemo(() => {
    const available = new Set(summarizeProviders.map((provider) => provider.id));
    return digestPrefsDraft.providerIds.filter((id) => available.has(id)).length;
  }, [digestPrefsDraft.providerIds, summarizeProviders]);

  const allProvidersSelected =
    summarizeProviders.length > 0 && selectedProviderCount === summarizeProviders.length;
  const someProvidersSelected = selectedProviderCount > 0 && !allProvidersSelected;

  useEffect(() => {
    if (providerSelectAllRef.current) {
      providerSelectAllRef.current.indeterminate = someProvidersSelected;
    }
  }, [someProvidersSelected]);

  function openProviderModelPicker(p: SummarizeProviderInfo) {
    setModelPickerProvider(p);
    setModelPickerDraft(p.model || "");
    setModelPickerModels([]);
    setModelPickerShowAll(false);
    setModelPickerErr("");
    setModelPickerMsg("");
    setModelPickerOpen(true);
  }

  async function refreshBootstrap() {
    const b = await api.bootstrap();
    setBoot(b);
    setAutoTuneDraft(() => {
      const enabled = b.ai?.summarizeAutoTuneEnabled ?? true;
      const ids = (b.ai?.summarizeAutoTuneProviderIds ?? []).map((x) => x.trim()).filter(Boolean);
      return { enabled, mode: ids.length ? "allowlist" : "all", providerIds: ids };
    });
  }

  async function refreshMeiliStatus() {
    setMeiliMsg("");
    try {
      const st = await api.meiliStatus();
      setMeiliStatus(st);
    } catch (e) {
      setErr(asErrorMessage(e));
    }
  }

  async function refreshSummarizeProviders() {
    setLoadingSummarizeProviders(true);
    setErr("");
    try {
      const list = await api.aiSummarizeProviders();
      setSummarizeProviders(list);
      setSummarizeSmoke({});
      setSmokeSummary("");
      setStatus(`已加载 ${list.length} 个摘要 API`);
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setLoadingSummarizeProviders(false);
    }
  }

  async function testSummarizeProviders() {
    setLoadingSummarizeSmoke(true);
    setErr("");
    setSmokeSummary("");
    try {
      const startedAt = Date.now();
      const list = await api.aiSummarizeProvidersSmoke();
      const nextSmoke: Record<string, SummarizeProviderSmokeItem> = {};
      for (const item of list) nextSmoke[item.id] = item;
      setSummarizeSmoke(nextSmoke);
      const availableCount = list.filter((item) => item.ok).length;
      setSmokeSummary(`可用 ${availableCount}/${list.length} · ${Date.now() - startedAt}ms`);
      setStatus(`API 检测完成：可用 ${availableCount} / ${list.length}`);
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setLoadingSummarizeSmoke(false);
    }
  }

  function openAiKeysPage() {
    const url = new URL(window.location.href);
    url.searchParams.set("view", "ai_keys");
    if (!isTauri()) {
      window.open(url.toString(), "zys-ai-keys", "noopener,noreferrer");
      return;
    }
    const child = new WebviewWindow(`ai-keys-${Date.now()}`, {
      url: url.toString(),
      title: "AI 服务与密钥",
      width: 860,
      height: 720,
      minWidth: 720,
      minHeight: 600,
      resizable: true,
    });
    child.once("tauri://error", (event) => setErr(`打开 AI 服务与密钥失败：${asErrorMessage(event)}`));
  }

  useEffect(() => {
    refreshBootstrap().catch((e) => setErr(asErrorMessage(e)));
    refreshMeiliStatus().catch(() => {});
    // Load browsers once.
    api
      .systemDetectBrowsers()
      .then((list) => setDetectedBrowsers(list))
      .catch(() => setDetectedBrowsers([]));
    // Load providers once.
    setLoadingSummarizeProviders(true);
    api
      .aiSummarizeProviders()
      .then((list) => setSummarizeProviders(list))
      .catch(() => setSummarizeProviders([]))
      .finally(() => setLoadingSummarizeProviders(false));
  }, []);

  useEffect(() => {
    return () => {
      if (profileInfoCloseTimer.current) clearTimeout(profileInfoCloseTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!profileInfoOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (profileInfoRef.current?.contains(e.target as Node)) return;
      setProfileInfoOpen(false);
      setProfileInfoPinned(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [profileInfoOpen]);

  function cancelProfileInfoClose() {
    if (!profileInfoCloseTimer.current) return;
    clearTimeout(profileInfoCloseTimer.current);
    profileInfoCloseTimer.current = null;
  }

  function showProfileInfo() {
    cancelProfileInfoClose();
    setProfileInfoOpen(true);
  }

  function scheduleProfileInfoClose() {
    cancelProfileInfoClose();
    if (profileInfoPinned) return;
    profileInfoCloseTimer.current = setTimeout(() => {
      setProfileInfoOpen(false);
      profileInfoCloseTimer.current = null;
    }, 150);
  }

  function toggleProfileInfo() {
    cancelProfileInfoClose();
    if (profileInfoPinned) {
      setProfileInfoPinned(false);
      setProfileInfoOpen(false);
      return;
    }
    setProfileInfoPinned(true);
    setProfileInfoOpen(true);
  }

  // 按 Esc 时，先关闭当前子层，再关闭批量设置窗口。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (modelPickerOpen) {
        if (!modelPickerLoading) setModelPickerOpen(false);
        return;
      }
      if (profileInfoOpen) {
        cancelProfileInfoClose();
        setProfileInfoOpen(false);
        setProfileInfoPinned(false);
        return;
      }
      try {
        win.close();
      } catch {
        // ignore
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [modelPickerLoading, modelPickerOpen, profileInfoOpen, win]);

  // 自适应探测（启动时拉一次状态，并监听后端实时推送）。
  useEffect(() => {
    api
      .aiSummarizeAutotuneStatus()
      .then((st) => setAutotuneStatus(st))
      .catch(() => {});

    let unlisten: null | (() => void) = null;
    (async () => {
      try {
        unlisten = await win.listen<SummarizeAutotuneStatus>("zys:summarize-autotune-status", (e) => {
          setAutotuneStatus(e.payload);
        });
      } catch {
        // ignore
      }
    })();

    return () => {
      try {
        unlisten?.();
      } catch {
        // ignore
      }
    };
  }, [win]);

  return (
    <div className="app utility-page utility-page-bulk">
      <header className="topbar bulk-settings-toolbar" aria-label="批量设置状态">
        <div className="topbar-search">
          {dirty ? <span className="pill pill-warn">未保存</span> : null}
        </div>
      </header>

      <div className="workspace bulk-settings-body" style={{ gridTemplateColumns: "1fr", padding: 12 }}>
        <section className="col col-left" style={{ minWidth: 0 }}>
          <div className="panel bulk-settings-section bulk-settings-open">
            <div className="panel-title">批量打开：外置浏览器</div>
            <div className="small">说明：批量打开会尽量“同一窗口多标签页”。</div>
            <div style={{ height: 10 }} />

            <div className="row" style={{ marginBottom: 6, gap: 8, flexWrap: "wrap" }}>
              <select
                value={(() => {
                  const kind = bulkOpenPrefsDraft.externalKind || "system";
                  const target = (bulkOpenPrefsDraft.externalTarget || "").trim();
                  if (kind === "system" || !target) return kind === "system" ? "system::" : "custom::";
                  const hit = detectedBrowsers.find((b) => b.kind === kind && b.target === target);
                  return hit ? `${kind}::${target}` : "custom::";
                })()}
                disabled={busy}
                onChange={(e) => {
                  const v = e.currentTarget.value;
                  if (v === "system::") {
                    setBulkOpenPrefsDraft({ externalKind: "system", externalTarget: "", externalProfileDirectory: "" });
                    return;
                  }
                  if (v === "custom::") {
                    setBulkOpenPrefsDraft({ externalKind: guessPlatformKind(), externalTarget: "", externalProfileDirectory: "" });
                    return;
                  }
                  const [kind, target] = v.split("::");
                  const picked = detectedBrowsers.find((b) => b.kind === kind && b.target === target);
                  const prof = picked?.supportsProfiles ? picked.profiles.find((p) => p.isDefault)?.id ?? "" : "";
                  setBulkOpenPrefsDraft({ externalKind: kind, externalTarget: target, externalProfileDirectory: prof });
                }}
              >
                <option value="system::">系统默认浏览器</option>
                {detectedBrowsers.map((b) => (
                  <option key={`${b.kind}:${b.target}`} value={`${b.kind}::${b.target}`}>
                    {b.name}
                  </option>
                ))}
                <option value="custom::">手动添加…</option>
              </select>
              <button
                className="btn-secondary"
                disabled={busy || detectingBrowsers}
                onClick={async () => {
                  setDetectingBrowsers(true);
                  setErr("");
                  try {
                    const list = await api.systemDetectBrowsers();
                    setDetectedBrowsers(list);
                    setStatus(`已检测到 ${list.length} 个浏览器`);
                  } catch (e2) {
                    setErr(asErrorMessage(e2));
                  } finally {
                    setDetectingBrowsers(false);
                  }
                }}
                title="重新扫描本机浏览器"
              >
                {detectingBrowsers ? "检测中…" : "刷新检测"}
                {detectingBrowsers ? <span className="spinner" style={{ marginLeft: 6 }} /> : null}
              </button>
            </div>

            {bulkOpenPrefsDraft.externalKind !== "system" && !bulkOpenPrefsDraft.externalTarget.trim() ? (
              <div className="field">
                <div className="field-label">手动添加：应用名/命令</div>
                <input
                  value={bulkOpenPrefsDraft.externalTarget}
                  disabled={busy}
                  onChange={(e) => setBulkOpenPrefsDraft({ ...bulkOpenPrefsDraft, externalTarget: e.currentTarget.value })}
                  placeholder={bulkOpenPrefsDraft.externalKind === "mac_app" ? "例如：Google Chrome" : "例如：chrome / /usr/bin/google-chrome"}
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                />
              </div>
            ) : null}

            {(() => {
              const kind = bulkOpenPrefsDraft.externalKind || "system";
              const target = (bulkOpenPrefsDraft.externalTarget || "").trim();
              const picked = detectedBrowsers.find((b) => b.kind === kind && b.target === target);
              if (!picked || !picked.supportsProfiles) return null;
              return (
                <div className="field">
                  <div className="field-label bulk-settings-profile-label">
                    <span>Chrome/Chromium Profile</span>
                    <span
                      ref={profileInfoRef}
                      className="bulk-settings-profile-info"
                      onMouseEnter={showProfileInfo}
                      onMouseLeave={scheduleProfileInfoClose}
                      onFocusCapture={showProfileInfo}
                      onBlurCapture={(e) => {
                        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                        scheduleProfileInfoClose();
                      }}
                    >
                      <button
                        type="button"
                        className="bulk-settings-profile-info-trigger"
                        aria-label="查看浏览器 Profile 说明"
                        aria-expanded={profileInfoOpen}
                        aria-describedby={profileInfoOpen ? "bulk-settings-profile-info-content" : undefined}
                        onClick={toggleProfileInfo}
                      >
                        <IconInfo size={15} aria-hidden="true" />
                      </button>
                      {profileInfoOpen ? (
                        <span
                          id="bulk-settings-profile-info-content"
                          className="bulk-settings-profile-info-popover"
                          role="tooltip"
                        >
                          浏览器 Profile 会分别保存 Cookie 和 Google 登录状态。URL 本身不能直接指定某个 Google
                          账号。若要让批量链接使用指定账号打开，请先在不同浏览器 Profile 中登录对应账号，再在这里选择相应
                          Profile。本设置只影响批量打开。
                        </span>
                      ) : null}
                    </span>
                  </div>
                  <select
                    value={bulkOpenPrefsDraft.externalProfileDirectory || ""}
                    disabled={busy}
                    onChange={(e) =>
                      setBulkOpenPrefsDraft({ ...bulkOpenPrefsDraft, externalProfileDirectory: e.currentTarget.value })
                    }
                    title="用于隔离 Cookie/登录态（实现“指定账号打开”）"
                  >
                    <option value="">（不指定）</option>
                    {picked.profiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}{p.isDefault ? "（默认）" : ""}
                      </option>
                    ))}
                  </select>
                </div>
              );
            })()}

          </div>

          <div className="panel bulk-settings-section bulk-settings-export">
            <div className="panel-title">批量导出</div>
            <div className="field">
              <div className="field-label">文件标识（label）</div>
              <input
                value={bulkExportPrefsDraft.fileLabel}
                disabled={busy}
                onChange={(e) => setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, fileLabel: e.currentTarget.value })}
                placeholder="例如：try2 / dev / all"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
              />
              <div className="small" style={{ marginTop: 6 }}>
                生成文件名形如：gemini-public-links.{bulkExportLabelSummary(bulkExportPrefsDraft)}.&lt;timestamp&gt;.json
              </div>
            </div>

            <div className="field">
              <div className="field-label">可选内容</div>
              <div className="row" style={{ flexWrap: "wrap", gap: 10 }}>
                <label className="toggle">
                  <input
                    type="checkbox"
                    checked={bulkExportPrefsDraft.includeNotes}
                    disabled={busy}
                    onChange={(e) => setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeNotes: e.currentTarget.checked })}
                  />
                  备注
                </label>
                <label className="toggle">
                  <input
                    type="checkbox"
                    checked={bulkExportPrefsDraft.includeTags}
                    disabled={busy}
                    onChange={(e) => setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeTags: e.currentTarget.checked })}
                  />
                  标签
                </label>
                <label className="toggle">
                  <input
                    type="checkbox"
                    checked={bulkExportPrefsDraft.includeFavorite}
                    disabled={busy}
                    onChange={(e) =>
                      setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeFavorite: e.currentTarget.checked })
                    }
                  />
                  收藏
                </label>
                <label className="toggle">
                  <input
                    type="checkbox"
                    checked={bulkExportPrefsDraft.includeLibraryInfo}
                    disabled={busy}
                    onChange={(e) =>
                      setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeLibraryInfo: e.currentTarget.checked })
                    }
                  />
                  库信息
                </label>
              </div>
              <div style={{ height: 8 }} />
              <div className="row" style={{ flexWrap: "wrap", gap: 10 }}>
                <label className="toggle">
                  <input
                    type="checkbox"
                    checked={bulkExportPrefsDraft.includeBodyMeta}
                    onChange={(e) => setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeBodyMeta: e.currentTarget.checked })}
                    disabled={busy}
                  />
                  正文元信息
                </label>
                <label className="toggle">
                  <input
                    type="checkbox"
                    checked={bulkExportPrefsDraft.includeBodyText}
                    onChange={(e) => setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeBodyText: e.currentTarget.checked })}
                    disabled={busy}
                  />
                  正文全文
                </label>
                <label className="toggle">
                  <input
                    type="checkbox"
                    checked={bulkExportPrefsDraft.includeBodyJson}
                    onChange={(e) => setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeBodyJson: e.currentTarget.checked })}
                    disabled={busy}
                  />
                  正文结构化(JSON)
                </label>
              </div>
              <div style={{ height: 8 }} />
              <div className="row" style={{ flexWrap: "wrap", gap: 10 }}>
                <label className="toggle">
                  <input
                    type="checkbox"
                    checked={bulkExportPrefsDraft.includeDigestMeta}
                    onChange={(e) => setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeDigestMeta: e.currentTarget.checked })}
                    disabled={busy}
                  />
                  摘要元信息
                </label>
                <label className="toggle">
                  <input
                    type="checkbox"
                    checked={bulkExportPrefsDraft.includeDigestText}
                    onChange={(e) => setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeDigestText: e.currentTarget.checked })}
                    disabled={busy}
                  />
                  摘要内容（1000字/关键词）
                </label>
              </div>
              <div className="small" style={{ marginTop: 6 }}>
                提示：导出“正文全文/结构化”会显著增大文件体积；摘要字段通常较小，适合跨设备同步与检索。
              </div>
            </div>
          </div>

          <div className="panel bulk-settings-section bulk-settings-digest">
            <div className="bulk-digest-header">
              <div className="bulk-digest-heading">
                <div className="bulk-digest-title-row">
                  <div className="panel-title">批量摘要</div>
                  <span className="bulk-digest-inline-info bulk-digest-title-info">
                    <button type="button" className="bulk-digest-info-trigger" aria-label="查看批量摘要说明">
                      <IconInfo size={15} aria-hidden="true" />
                    </button>
                    <span className="bulk-digest-info-popover" role="tooltip">
                      选择摘要 API，并配置任务的执行速度与稳定性。
                    </span>
                  </span>
                </div>
              </div>
              <div className="bulk-digest-header-actions">
                <span className="pill">API {summarizeProviders.length}</span>
                <span className="pill">
                  {digestPrefsDraft.providerIds.length === 0 ? "默认池：全部可用" : `已选择 ${selectedProviderCount}`}
                </span>
                {smokeSummary ? <span className="pill">{smokeSummary}</span> : null}
              </div>
            </div>

            <div className="bulk-digest-layout">
              <section className="bulk-digest-provider-section" aria-labelledby="bulk-digest-provider-title">
                <div className="bulk-digest-subheading">
                  <span id="bulk-digest-provider-title">API 池</span>
                  <span className="small">模型和检测结果按 API 独立显示</span>
                </div>

                {summarizeProviders.length === 0 ? (
                  <div className="bulk-digest-empty small">
                    未发现摘要 API。请先在 AI 密钥设置中配置服务，然后刷新列表。
                  </div>
                ) : (
                  <div className="bulk-digest-provider-list">
                    <div className="bulk-digest-provider-head">
                      <span className="bulk-digest-select-cell">
                        <input
                          ref={providerSelectAllRef}
                          type="checkbox"
                          checked={allProvidersSelected}
                          disabled={busy}
                          onChange={(e) => {
                            setDigestPrefsDraft({
                              ...digestPrefsDraft,
                              providerIds: e.currentTarget.checked ? summarizeProviders.map((provider) => provider.id) : [],
                            });
                          }}
                          aria-label="全选摘要 API"
                          title="全选摘要 API"
                        />
                      </span>
                      <span>API</span>
                      <span>当前模型</span>
                      <span>状态</span>
                    </div>

                    {summarizeProviders.map((provider) => {
                      const checked = digestPrefsDraft.providerIds.includes(provider.id);
                      const smoke = summarizeSmoke[provider.id];
                      const smokeTitle = !smoke
                        ? "尚未检测"
                        : smoke.ok
                          ? `可用 | ${smoke.elapsedMs}ms | 建议请求间隔 ${smoke.suggestMinIntervalMs}ms`
                          : `${smoke.errClass || "检测失败"} | ${smoke.elapsedMs}ms | 建议请求间隔 ${smoke.suggestMinIntervalMs}ms | ${smoke.err || "未知错误"}`;
                      return (
                        <div
                          key={provider.id}
                          className="bulk-digest-provider-row"
                          title={`${provider.kind} | ${provider.baseUrl}`}
                        >
                          <span className="bulk-digest-select-cell">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={busy}
                              onChange={(e) => {
                                const next = new Set(digestPrefsDraft.providerIds);
                                if (e.currentTarget.checked) next.add(provider.id);
                                else next.delete(provider.id);
                                setDigestPrefsDraft({ ...digestPrefsDraft, providerIds: Array.from(next) });
                              }}
                              aria-label={`选择 ${provider.name}`}
                            />
                          </span>
                          <span className="bulk-digest-provider-name">{provider.name}</span>
                          <button
                            type="button"
                            className="bulk-digest-model-button"
                            disabled={busy}
                            onClick={() => openProviderModelPicker(provider)}
                            title={`选择 ${provider.name} 使用的模型`}
                          >
                            <span>{provider.model || "默认模型"}</span>
                            <IconChevronRight size={14} aria-hidden="true" />
                          </button>
                          <span
                            className={`bulk-digest-health ${!smoke ? "bulk-digest-health-unknown" : smoke.ok ? "bulk-digest-health-ok" : "bulk-digest-health-fail"}`}
                            title={smokeTitle}
                          >
                            <span className="bulk-digest-health-dot" aria-hidden="true" />
                            {!smoke ? "未检测" : smoke.ok ? `可用 ${smoke.elapsedMs}ms` : smoke.errClass || "失败"}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              <section className="bulk-digest-strategy" aria-labelledby="bulk-digest-strategy-title">
                <div className="bulk-digest-strategy-actions">
                  <button
                    type="button"
                    className="btn-secondary bulk-digest-config"
                    disabled={busy}
                    onClick={openAiKeysPage}
                    title="打开 AI 服务与密钥页面，配置摘要 API 的地址、模型和密钥。"
                  >
                    <IconSettings size={15} aria-hidden="true" />
                    配置服务
                  </button>
                  <button
                    type="button"
                    className="btn-secondary bulk-digest-refresh"
                    disabled={busy || loadingSummarizeProviders}
                    onClick={() => void refreshSummarizeProviders()}
                    aria-label="刷新摘要 API"
                    title="重新读取摘要 API 列表"
                  >
                    {loadingSummarizeProviders ? <span className="spinner" /> : <IconRefresh size={16} aria-hidden="true" />}
                  </button>
                  <div id="bulk-digest-strategy-title" className="bulk-digest-subheading">
                    <span>执行策略</span>
                    <span className="bulk-digest-inline-info">
                      <button type="button" className="bulk-digest-info-trigger" aria-label="查看执行策略说明">
                        <IconInfo size={15} aria-hidden="true" />
                      </button>
                      <span className="bulk-digest-info-popover" role="tooltip">
                        频繁出现 429、1302 或超时时，可降低并发，或在网络设置中提高 AI 摘要的最小请求间隔。
                      </span>
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn-secondary bulk-digest-test"
                    disabled={busy || loadingSummarizeSmoke || summarizeProviders.length === 0}
                    onClick={() => void testSummarizeProviders()}
                    title="检测全部摘要 API 的可用性和响应时间"
                  >
                    {loadingSummarizeSmoke ? <span className="spinner" /> : <IconActivity size={16} aria-hidden="true" />}
                    {loadingSummarizeSmoke ? "检测中…" : "检测全部"}
                  </button>
                </div>

                <div className="bulk-digest-strategy-block">
                  <div className="bulk-digest-concurrency-line">
                    <div className="field-label">并发方式</div>
                    <div className="bulk-digest-segmented" role="group" aria-label="摘要并发方式">
                      <button
                        type="button"
                        className={digestPrefsDraft.maxConcurrency <= 0 ? "bulk-digest-segment-active" : ""}
                        disabled={busy}
                        aria-pressed={digestPrefsDraft.maxConcurrency <= 0}
                        aria-label="自动"
                        aria-describedby="bulk-digest-auto-concurrency-tip"
                        onClick={() => setDigestPrefsDraft({ ...digestPrefsDraft, maxConcurrency: 0 })}
                      >
                        自动
                        <span id="bulk-digest-auto-concurrency-tip" className="bulk-digest-auto-tooltip" role="tooltip">
                          自动模式会结合可用 API 数量和网络配置决定并发。
                        </span>
                      </button>
                      <button
                        type="button"
                        className={digestPrefsDraft.maxConcurrency > 0 ? "bulk-digest-segment-active" : ""}
                        disabled={busy}
                        aria-pressed={digestPrefsDraft.maxConcurrency > 0}
                        onClick={() => setDigestPrefsDraft({ ...digestPrefsDraft, maxConcurrency: Math.max(1, digestPrefsDraft.maxConcurrency) })}
                      >
                        手动
                      </button>
                    </div>
                    {digestPrefsDraft.maxConcurrency > 0 ? (
                      <input
                        className="bulk-digest-concurrency-input"
                        type="number"
                        min={1}
                        max={50}
                        value={digestPrefsDraft.maxConcurrency}
                        disabled={busy}
                        aria-label="手动并发数"
                        onChange={(e) => {
                          const value = Number(e.currentTarget.value || "1");
                          setDigestPrefsDraft({
                            ...digestPrefsDraft,
                            maxConcurrency: Number.isFinite(value) ? Math.min(50, Math.max(1, Math.floor(value))) : 1,
                          });
                        }}
                        />
                    ) : null}
                  </div>
                </div>

                <div className="bulk-digest-strategy-divider" />

                <div className="bulk-digest-autotune-heading">
                  <div>
                    <div className="bulk-digest-strategy-title">自动调节请求间隔</div>
                    <div className="small">遇到限流或超时时自动放慢，并记住稳定间隔。</div>
                  </div>
                  <label className="toggle">
                    <input
                      type="checkbox"
                      checked={autoTuneDraft.enabled}
                      disabled={busy}
                      onChange={(e) => setAutoTuneDraft((previous) => ({ ...previous, enabled: e.currentTarget.checked }))}
                    />
                    开启
                  </label>
                </div>

                <details className="bulk-digest-advanced">
                  <summary>请求间隔探测</summary>
                  <div className="bulk-digest-advanced-body">
                    <div className="field">
                      <div className="field-label">探测范围</div>
                      <div className="bulk-digest-range-buttons" role="group" aria-label="探测范围">
                        <button
                          type="button"
                          className={autoTuneDraft.mode === "all" ? "bulk-digest-segment-active" : ""}
                          disabled={busy || !autoTuneDraft.enabled}
                          aria-pressed={autoTuneDraft.mode === "all"}
                          onClick={() => setAutoTuneDraft((previous) => ({ ...previous, mode: "all" }))}
                        >
                          全部 API
                        </button>
                        <button
                          type="button"
                          className={autoTuneDraft.mode === "allowlist" ? "bulk-digest-segment-active" : ""}
                          disabled={busy || !autoTuneDraft.enabled}
                          aria-pressed={autoTuneDraft.mode === "allowlist"}
                          onClick={() => setAutoTuneDraft((previous) => ({ ...previous, mode: "allowlist" }))}
                        >
                          仅指定 API
                        </button>
                      </div>
                    </div>

                    {autoTuneDraft.enabled && autoTuneDraft.mode === "allowlist" ? (
                      <div className="bulk-digest-tune-list">
                        {summarizeProviders.map((provider) => {
                          const checked = autoTuneDraft.providerIds.includes(provider.id);
                          return (
                            <label key={`tune-${provider.id}`} className="toggle">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={busy}
                                onChange={(e) => {
                                  const next = new Set(autoTuneDraft.providerIds);
                                  if (e.currentTarget.checked) next.add(provider.id);
                                  else next.delete(provider.id);
                                  setAutoTuneDraft((previous) => ({ ...previous, providerIds: Array.from(next) }));
                                }}
                              />
                              {provider.name}
                            </label>
                          );
                        })}
                      </div>
                    ) : null}

                    <div className="row bulk-digest-advanced-actions">
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={busy || !autoTuneDraft.enabled || (autotuneStatus?.running ?? false) || summarizeProviders.length === 0}
                        onClick={async () => {
                          setErr("");
                          setStatus("");
                          setAutotuneOpen(true);
                          try {
                            const providerIds =
                              autoTuneDraft.enabled && autoTuneDraft.mode === "allowlist" ? autoTuneDraft.providerIds : [];
                            await api.aiSetConfig({
                              summarizeAutoTuneEnabled: autoTuneDraft.enabled,
                              summarizeAutoTuneProviderIds: providerIds,
                            });
                            const nextStatus = await api.aiSummarizeAutotuneStart();
                            setAutotuneStatus(nextStatus);
                            setStatus("已启动稳定性探测");
                          } catch (e) {
                            setErr(asErrorMessage(e));
                          }
                        }}
                        title="探测并保存更稳定的请求间隔"
                      >
                        {autotuneStatus?.finishedAt ? "重新探测" : "开始探测"}
                        {autotuneStatus?.running ? <span className="spinner" /> : null}
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={busy || !(autotuneStatus?.running ?? false)}
                        onClick={async () => {
                          setErr("");
                          try {
                            setAutotuneStatus(await api.aiSummarizeAutotuneStop());
                          } catch (e) {
                            setErr(asErrorMessage(e));
                          }
                        }}
                      >
                        停止
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={busy || !autotuneStatus}
                        onClick={() => setAutotuneOpen(true)}
                      >
                        查看结果
                      </button>
                    </div>

                    {autotuneStatus ? (
                      <div className="small" title={autotuneStatus.message || ""}>
                        {autotuneStatus.running
                          ? `正在探测 ${autotuneStatus.done}/${autotuneStatus.queued}`
                          : autotuneStatus.finishedAt
                            ? `上次完成 ${autotuneStatus.done}/${autotuneStatus.queued}`
                            : "尚未运行"}
                      </div>
                    ) : null}
                    {autotuneStatus?.message ? <div className="small">{autotuneStatus.message}</div> : null}
                  </div>
                </details>
              </section>
            </div>
          </div>

          <div className="panel bulk-settings-section bulk-settings-advanced">
            <div className="panel-title">高级设置（搜索）</div>
            <div className="small">说明：默认保存在本机（localStorage）。</div>
            <div style={{ height: 10 }} />

            <div className="field">
              <div className="field-label">搜索结果上限（limit）</div>
              <input
                type="number"
                value={advPrefsDraft.searchLimit}
                disabled={busy}
                onChange={(e) => {
                  const v = Number(e.currentTarget.value || "0");
                  const next = Number.isFinite(v) ? Math.floor(v) : 200;
                  setAdvPrefsDraft((prev) => ({ ...prev, searchLimit: next }));
                }}
                min={20}
                max={200}
                step={10}
              />
              <div className="small" style={{ marginTop: 6 }}>
                建议：多库搜索保持 100~200；更小更快，更大更全。后端上限为 200。
              </div>
            </div>

            <div className="field">
              <div className="field-label">关键词增强引擎（Tantivy）</div>
              <label className="toggle" title="默认关闭；开启后可在搜索页使用 Tantivy，并手动构建索引。">
                <input
                  type="checkbox"
                  checked={advPrefsDraft.enableTantivyKeywordEngine}
                  disabled={busy || !boot?.capabilities?.tantivy}
                  onChange={(e) =>
                    setAdvPrefsDraft((prev) => ({ ...prev, enableTantivyKeywordEngine: e.currentTarget.checked }))
                  }
                />
                启用（默认关闭）
              </label>
              {boot?.capabilities?.tantivy ? (
                <div className="small" style={{ marginTop: 6 }}>
                  说明：索引文件会额外写到 <span className="mono">app_data_dir/search_indexes/tantivy/&lt;libraryId&gt;</span>（每库一份）。
                </div>
              ) : (
                <div className="small" style={{ marginTop: 6 }}>
                  当前后端未启用 Tantivy。若需要，请用 <span className="mono">tauri dev -f tantivy</span>（或发布版启用相应 feature）重新编译。
                </div>
              )}
            </div>

            <div className="field">
              <div className="field-label">关键词增强引擎（Meilisearch sidecar，可选）</div>
              <label className="toggle" title="默认关闭；开启后可在搜索页使用 Meilisearch（需手动启动服务 + 构建索引）。">
                <input
                  type="checkbox"
                  checked={advPrefsDraft.enableMeilisearchKeywordEngine}
                  disabled={busy}
                  onChange={(e) =>
                    setAdvPrefsDraft((prev) => ({ ...prev, enableMeilisearchKeywordEngine: e.currentTarget.checked }))
                  }
                />
                启用（默认关闭）
              </label>

              <div className="row" style={{ flexWrap: "wrap", gap: 8, marginTop: 8, alignItems: "center" }}>
                <button
                  className="btn-secondary"
                  disabled={busy || meiliInstalling}
                  onClick={async () => {
                    setMeiliInstalling(true);
                    setErr("");
                    setMeiliMsg("");
                    try {
                      const r: MeiliInstallResult = await api.meiliInstallIfNeeded();
                      setMeiliMsg(r.installed ? `已安装：${r.version || r.tag || "(unknown)"}` : "未安装");
                      await refreshMeiliStatus();
                    } catch (e2) {
                      setErr(asErrorMessage(e2));
                    } finally {
                      setMeiliInstalling(false);
                    }
                  }}
                  title="从 Meilisearch 官方 GitHub Releases 下载对应平台二进制（开源）"
                >
                  {meiliInstalling ? "安装中…" : "安装"}
                  {meiliInstalling ? <span className="spinner" style={{ marginLeft: 6 }} /> : null}
                </button>

                <button
                  className="btn-secondary"
                  disabled={busy || meiliStarting}
                  onClick={async () => {
                    setMeiliStarting(true);
                    setErr("");
                    setMeiliMsg("");
                    try {
                      const st = await api.meiliStart();
                      setMeiliStatus(st);
                      setMeiliMsg(st.running ? `已启动：${st.effectiveUrl || "(unknown)"}` : "启动状态未知（请看日志）");
                    } catch (e2) {
                      setErr(asErrorMessage(e2));
                    } finally {
                      setMeiliStarting(false);
                    }
                  }}
                  title="启动 Meilisearch（本地 127.0.0.1，默认端口 7700，冲突会自动换端口）"
                >
                  {meiliStarting ? "启动中…" : "启动"}
                  {meiliStarting ? <span className="spinner" style={{ marginLeft: 6 }} /> : null}
                </button>

                <button
                  className="btn-secondary"
                  disabled={busy || meiliStopping || !(meiliStatus?.running ?? false)}
                  onClick={async () => {
                    setMeiliStopping(true);
                    setErr("");
                    setMeiliMsg("");
                    try {
                      const st = await api.meiliStop();
                      setMeiliStatus(st);
                      setMeiliMsg("已停止");
                    } catch (e2) {
                      setErr(asErrorMessage(e2));
                    } finally {
                      setMeiliStopping(false);
                    }
                  }}
                  title="停止 Meilisearch（仅能停止应用托管的进程）"
                >
                  {meiliStopping ? "停止中…" : "停止"}
                  {meiliStopping ? <span className="spinner" style={{ marginLeft: 6 }} /> : null}
                </button>

                <button className="btn-secondary" disabled={busy} onClick={() => void refreshMeiliStatus()} title="刷新状态">
                  刷新
                </button>

                {meiliStatus ? (
                  <span className="pill" title={meiliStatus.logPath || ""}>
                    {meiliStatus.running ? "运行中" : "未运行"} {meiliStatus.effectiveUrl ? `| ${meiliStatus.effectiveUrl}` : ""}
                  </span>
                ) : null}
              </div>

              <div className="small" style={{ marginTop: 6 }}>
                说明：启用后，搜索页的“关键词引擎”会出现 <span className="mono">增强（Meilisearch）</span>。索引会写到{" "}
                <span className="mono">app_data_dir/meilisearch/</span>（服务端数据目录）。
              </div>
              {meiliMsg ? (
                <div className="small" style={{ marginTop: 6 }}>
                  {meiliMsg}
                </div>
              ) : null}
            </div>
          </div>

          <div className="panel bulk-settings-section bulk-settings-save">
            <div className="panel-title">保存</div>
            <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
              <div className="small">
                批量打开：{bulkOpenPrefsSummary(bulkOpenPrefsDraft)}；导出：{bulkExportLabelSummary(bulkExportPrefsDraft)}；摘要：{digestPrefsSummary(digestPrefsDraft)}
              </div>
              <button
                disabled={busy || !dirty}
                onClick={async () => {
                  setBusy(true);
                  setErr("");
                  setStatus("");
                  try {
                    setBulkOpenPrefs(bulkOpenPrefsDraft);
                    saveBulkOpenPrefs(bulkOpenPrefsDraft);
                    setBulkExportPrefs(bulkExportPrefsDraft);
                    saveBulkExportPrefs(bulkExportPrefsDraft);
                    setDigestPrefs(digestPrefsDraft);
                    saveDigestPrefs(digestPrefsDraft);
                    setAdvPrefs(advPrefsDraft);
                    saveAdvancedPrefs(advPrefsDraft);

                    const tuneIds =
                      autoTuneDraft.enabled && autoTuneDraft.mode === "allowlist" ? autoTuneDraft.providerIds : [];
                    await api.aiSetConfig({ summarizeAutoTuneEnabled: autoTuneDraft.enabled, summarizeAutoTuneProviderIds: tuneIds });
                    await refreshBootstrap();

                    // Notify other windows via storage event.
                    try {
                      localStorage.setItem("zys:bulk-settings:savedAt", String(Date.now()));
                      localStorage.setItem("zys:advanced-prefs:savedAt", String(Date.now()));
                    } catch {
                      // ignore
                    }
                    setStatus("已保存");
                  } catch (e2) {
                    setErr(asErrorMessage(e2));
                  } finally {
                    setBusy(false);
                  }
                }}
                title="保存到本机配置（localStorage + app store）"
              >
                {busy ? "保存中…" : "保存"}
                {busy ? <span className="spinner" style={{ marginLeft: 6 }} /> : null}
              </button>
            </div>
          </div>

          <div className="bulk-settings-spacer" />

          <div className="statusbar" style={{ position: "sticky", bottom: 0, background: "transparent", padding: 0 }}>
            <div className="statusbar-left">
              {busy ? <span className="pill">处理中…</span> : null}
              {status ? <span className="pill pill-ok">{status}</span> : null}
              {err ? <span className="pill pill-err">{err}</span> : null}
            </div>
          </div>
        </section>
      </div>

      {modelPickerOpen ? (
        <div className="modal-backdrop" onClick={() => !busy && !modelPickerLoading && setModelPickerOpen(false)}>
          <div className="modal modal-wide bulk-settings-model-picker" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">选择模型</div>
            <div className="modal-body">
              <div className="small">
                Provider：{modelPickerProvider?.name || "（未选择）"}
                {modelPickerProvider ? (
                  <span className="mono" style={{ marginLeft: 8, color: "#6b7280" }}>
                    {modelPickerProvider.id}
                  </span>
                ) : null}
              </div>
              <div style={{ height: 10 }} />

              <div className="field">
                <div className="field-label">模型（可手动填写）</div>
                <input
                  value={modelPickerDraft}
                  disabled={busy || modelPickerLoading}
                  onChange={(e) => setModelPickerDraft(e.currentTarget.value)}
                  placeholder="例如：glm-4.7-flash / gpt-4o-mini / deepseek-chat ..."
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <div className="small" style={{ marginTop: 6 }}>
                  说明：留空=不覆盖（回到 Provider 默认模型）。部分 Provider 支持自动拉取 models（见下方按钮）。
                </div>
              </div>

              <div className="field">
                <div className="field-label">models 下拉</div>
                <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  <select
                    value={modelPickerDraft}
                    disabled={busy || modelPickerLoading || modelPickerModels.length === 0}
                    onChange={(e) => setModelPickerDraft(e.currentTarget.value)}
                    title={modelPickerModels.length ? `已加载 ${modelPickerModels.length} 个模型` : "尚未加载 models"}
                  >
                    {modelPickerModels.length === 0 ? <option value={modelPickerDraft}>（未加载 models）</option> : null}
                    {modelPickerModels.length > 0 ? (
                      <>
                        <optgroup label="推荐（默认只显示这组）">
                          {modelPickerRecommended.map((m) => (
                            <option key={`rec:${m}`} value={m}>
                              {m}
                            </option>
                          ))}
                        </optgroup>
                        {modelPickerShowAll ? (
                          <optgroup label="全部">
                            {modelPickerModels.map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                          </optgroup>
                        ) : null}
                      </>
                    ) : null}
                  </select>
                  <label className="toggle" style={{ marginLeft: 4 }}>
                    <input
                      type="checkbox"
                      checked={modelPickerShowAll}
                      disabled={busy || modelPickerLoading || modelPickerModels.length === 0}
                      onChange={(e) => setModelPickerShowAll(e.currentTarget.checked)}
                    />
                    显示全部
                  </label>
                  <button
                    className="btn-secondary"
                    type="button"
                    disabled={busy || modelPickerLoading || !modelPickerProvider}
                    onClick={async () => {
                      if (!modelPickerProvider) return;
                      setModelPickerLoading(true);
                      setModelPickerErr("");
                      setModelPickerMsg("");
                      try {
                        const list = await api.aiSummarizeProviderModels(modelPickerProvider.id);
                        const norm = normModelList(list);
                        setModelPickerModels(norm);
                        const rec = (() => {
                          const uniq = normModelList(norm);
                          if (uniq.length === 0) return "";
                          // Use the same heuristic as modelPickerRecommended[0].
                          const scored = [...uniq];
                          const score = (id: string) => {
                            const s = (id || "").toLowerCase();
                            let v = 1000;
                            const bonus: Array<[string, number]> = [
                              ["flash", -400],
                              ["mini", -350],
                              ["lite", -320],
                              ["small", -280],
                              ["turbo", -180],
                              ["fast", -150],
                              ["instruct", -90],
                            ];
                            for (const [k, d] of bonus) if (s.includes(k)) v += d;
                            const penalty: Array<[string, number]> = [
                              ["pro", 80],
                              ["max", 120],
                              ["ultra", 160],
                              ["large", 140],
                            ];
                            for (const [k, d] of penalty) if (s.includes(k)) v += d;
                            v += Math.min(120, Math.floor(s.length / 2));
                            return v;
                          };
                          scored.sort((a, b) => score(a) - score(b));
                          return scored[0] || "";
                        })();
                        if (rec && (!modelPickerDraft.trim() || !norm.includes(modelPickerDraft.trim()))) {
                          setModelPickerDraft(rec);
                        }
                        setModelPickerMsg(`已获取 ${norm.length} 个模型${rec ? `；已推荐：${rec}` : ""}`);
                      } catch (e2) {
                        setModelPickerErr(asErrorMessage(e2));
                      } finally {
                        setModelPickerLoading(false);
                      }
                    }}
                    title="从该 Provider 拉取可用模型列表（如果 API 支持 /models）。"
                  >
                    {modelPickerLoading ? "刷新中…" : "刷新 models"}
                    {modelPickerLoading ? <span className="spinner" style={{ marginLeft: 6 }} /> : null}
                  </button>
                </div>
              </div>

              {modelPickerMsg ? <div className="pill pill-ok">{modelPickerMsg}</div> : null}
              {modelPickerErr ? <div className="pill pill-err">{modelPickerErr}</div> : null}
            </div>

            <div className="modal-actions">
              <button className="modal-cancel" disabled={busy || modelPickerLoading} onClick={() => setModelPickerOpen(false)}>
                关闭
              </button>
              <button
                className="modal-ok"
                type="button"
                disabled={busy || modelPickerLoading || !modelPickerProvider}
                onClick={async () => {
                  if (!modelPickerProvider) return;
                  setModelPickerLoading(true);
                  setModelPickerErr("");
                  setModelPickerMsg("");
                  try {
                    await api.aiSetSummarizeModelOverride(modelPickerProvider.id, modelPickerDraft.trim());
                    const list = await api.aiSummarizeProviders();
                    setSummarizeProviders(list);
                    setSummarizeSmoke({});
                    setModelPickerMsg("已保存模型设置");
                    setModelPickerOpen(false);
                  } catch (e2) {
                    setModelPickerErr(asErrorMessage(e2));
                  } finally {
                    setModelPickerLoading(false);
                  }
                }}
                title="保存后会影响摘要/AI 助手默认模型（不写入 secrets，仅写入应用配置）。"
              >
                保存
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {autotuneOpen ? (
        <div className="modal-backdrop" onClick={() => !(autotuneStatus?.running ?? false) && setAutotuneOpen(false)}>
          <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">自适应探测（摘要 Provider）</div>
            <div className="modal-body">
              <div className="row" style={{ justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                <div className="small">
                  {autotuneStatus
                    ? autotuneStatus.running
                      ? `运行中：${autotuneStatus.done}/${autotuneStatus.queued}`
                      : `完成：${autotuneStatus.done}/${autotuneStatus.queued}`
                    : "未获取到状态"}
                  {autotuneStatus?.currentProvider ? <span style={{ marginLeft: 8 }}>当前：{autotuneStatus.currentProvider}</span> : null}
                </div>
                <div className="row" style={{ gap: 8, alignItems: "center" }}>
                  <button
                    className="btn-secondary"
                    disabled={busy || !(autotuneStatus?.running ?? false)}
                    onClick={async () => {
                      setErr("");
                      try {
                        const st = await api.aiSummarizeAutotuneStop();
                        setAutotuneStatus(st);
                      } catch (e2) {
                        setErr(asErrorMessage(e2));
                      }
                    }}
                  >
                    停止
                  </button>
                  <button
                    className="btn-secondary"
                    disabled={busy || (autotuneStatus?.running ?? false)}
                    onClick={() => setAutotuneOpen(false)}
                    title="ESC 也可以关闭（仅在非运行中）"
                  >
                    关闭
                  </button>
                </div>
              </div>

              {autotuneStatus?.message ? (
                <div className="small" style={{ marginTop: 8 }}>
                  {autotuneStatus.message}
                </div>
              ) : null}

              <div style={{ height: 10 }} />
              <div className="small">说明：探测会对每个 Provider 进行多次 ping，尽量找到更稳的 minIntervalMs，并写入“记忆”。</div>
              <div style={{ height: 10 }} />

              <div className="table" style={{ width: "100%" }}>
                <div className="table-row table-head">
                  <div className="table-cell">Provider</div>
                  <div className="table-cell">模型</div>
                  <div className="table-cell">best(ms)</div>
                  <div className="table-cell">最近状态</div>
                </div>
                {(autotuneStatus?.items ?? []).map((it) => (
                  <div key={it.providerId} className="table-row">
                    <div className="table-cell" title={it.providerId}>
                      <div className="mono" style={{ fontSize: 12, color: "#6b7280" }}>
                        {it.providerId}
                      </div>
                      <div>{it.providerName}</div>
                    </div>
                    <div className="table-cell">
                      <div className="mono" style={{ fontSize: 12, color: "#6b7280" }}>
                        floor={it.floorMinIntervalMs}
                      </div>
                      <div>{it.model || "（默认）"}</div>
                    </div>
                    <div className="table-cell">
                      {it.bestMinIntervalMs ? <span className="pill pill-ok">{it.bestMinIntervalMs}</span> : <span className="pill">—</span>}
                    </div>
                    <div className="table-cell" title={it.lastErr || ""}>
                      {it.lastErrClass ? (
                        it.lastErrClass === "ok" ? (
                          <span className="pill pill-ok">OK {it.lastElapsedMs}ms</span>
                        ) : (
                          <span className="pill pill-err">
                            {it.lastErrClass} · {it.lastElapsedMs}ms
                          </span>
                        )
                      ) : (
                        <span className="pill">—</span>
                      )}
                      {it.done ? <span className="pill" style={{ marginLeft: 6 }}>done</span> : null}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

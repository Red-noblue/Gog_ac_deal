// 本视图承载桌面端的搜索、导入和跨模块导航工作区。
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { WebviewWindow, getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { NavRail } from "../components/NavRail";
import { TutorialEmptyState } from "../components/TutorialEmptyState";
import {
  IconActivity,
  IconBot,
  IconChevronLeft,
  IconCube,
  IconImport,
  IconKey,
  IconLayoutColumns,
  IconNebula,
  IconNetwork,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconTrash,
  IconUser,
} from "../components/icons";
import { asErrorMessage } from "../lib/errors";
import { AiView } from "./AiView";
import { LicenseView } from "./LicenseView";
import { NetworkView } from "./NetworkView";
import { VectorView } from "./VectorView";
import { MyView, type MySection } from "./MyView";
import {
  bulkOpenPrefsSummary,
  guessPlatformKind,
  loadBulkOpenPrefs,
  loadOpenPrefs,
  openExternal,
  openExternalBulkMany,
  openInternalViewer,
  openPrefsSummary,
  saveBulkOpenPrefs,
  saveOpenPrefs,
  type BulkOpenPrefs,
  type OpenPrefs,
} from "../lib/open";
import { bulkExportLabelSummary, loadBulkExportPrefs, saveBulkExportPrefs, type BulkExportPrefs } from "../lib/bulkExport";
import { digestPrefsSummary, loadDigestPrefs, saveDigestPrefs, type DigestPrefs } from "../lib/digestPrefs";
import { api } from "../lib/tauri";
import type {
  BootstrapResponse,
  DetectedBrowser,
  DigestJob,
  DigestMonitorSnapshot,
  DigestProviderMonitor,
  DigestStatus,
  GeminiFetchStatus,
  ImportResult,
  LibraryInfo,
  SearchHit,
  SummarizeProviderInfo,
  SummarizeProviderSmokeItem,
} from "../lib/types";
import { charLen, truncateText } from "../lib/text";
import { appendOpsLog } from "../lib/opsLog";
import { loadAdvancedPrefs, type AdvancedPrefs } from "../lib/advancedPrefs";
import { TUTORIALS, type TutorialId } from "../lib/tutorials";
import {
  DEFAULT_WORKSPACE_LAYOUT,
  WORKSPACE_LIMITS,
  cloneDefaultPresets,
  createWorkspacePresetId,
  loadActiveWorkspacePresetId,
  loadWorkspaceLayout,
  loadWorkspacePresets,
  normalizeWorkspaceLayout,
  saveActiveWorkspacePresetId,
  saveWorkspaceLayout,
  saveWorkspacePresets,
  type WorkspaceLayout,
  type WorkspaceLayoutPreset,
} from "../lib/workspaceLayout";

const RESULT_TITLE_MAX = 60;
const DETAIL_TITLE_MAX = 90;
const DETAIL_URL_MAX = 80;
const DETAIL_PAYLOAD_KEY = "zys_detail_payload_v1";
const MAIN_PAGE_KEY = "zys_main_page_v1";
const SEARCH_MODE_KEY = "zys_search_mode_v1";
const KEYWORD_ENGINE_KEY = "zys_keyword_engine_v1";
const KEYWORD_TOKENIZER_KEY = "zys_keyword_tokenizer_v1";
type MainPage = "search" | "import" | "assistant" | "vector" | "network" | "universe" | "license" | "my";
type SearchMode = "fts" | "vector";
type KeywordEngine = "fts" | "tantivy" | "meili";

type ResponsiveTier = "wide" | "medium" | "compact";
type CompactPane = "libraries" | "content";
type LockedWorkspaceColumn = "library" | "results" | null;

function splitTags(value: string) {
  return Array.from(new Set(value.split(",").map((tag) => tag.trim()).filter(Boolean)));
}

function joinTags(tags: string[]) {
  return tags.map((tag) => tag.trim()).filter(Boolean).join(",");
}

const LazyUniverseView = lazy(() => import("./UniverseView").then((m) => ({ default: m.UniverseView })));

type BulkPick = {
  key: string;
  id: number;
  url: string;
  title: string;
  libraryId: string;
  libraryName: string;
  account: string;
  createdText: string;
  scrapedAt: string;
  notes: string;
  tags: string;
  favorite: boolean;
  bodyStatus: string;
  bodyFetchedAt: string;
  bodyError: string;
  digestStatus: string;
  digestFetchedAt: string;
  digestError: string;
};

type LibMenuState = {
  lib: LibraryInfo;
  x: number;
  y: number;
};

type ConfirmState =
  | null
  | {
      kind: "simple";
      title: string;
      message: string;
      confirmText: string;
      danger?: boolean;
      action: () => void | Promise<void>;
    }
  | {
      kind: "libraryDelete";
      library: LibraryInfo;
      enterToHardDelete: boolean;
    };

export function MainView() {
  const [boot, setBoot] = useState<BootstrapResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string>("");
  const [err, setErr] = useState<string>("");
  const [geminiFetch, setGeminiFetch] = useState<GeminiFetchStatus | null>(null);
  const [bodyFetchPrepOpen, setBodyFetchPrepOpen] = useState(false);
  const [bodyFetchMode, setBodyFetchMode] = useState<"missing" | "force">("missing");
  const [digestPrepOpen, setDigestPrepOpen] = useState(false);
  const [digestMode, setDigestMode] = useState<"missing" | "force">("missing");
  const [digestStatus, setDigestStatus] = useState<DigestStatus | null>(null);
  const [digestMonitor, setDigestMonitor] = useState<DigestMonitorSnapshot | null>(null);
  const [digestMonitorOpen, setDigestMonitorOpen] = useState(false);
  const [digestProbeEnabled, setDigestProbeEnabled] = useState(false);
  const [digestProbeBatchSize, setDigestProbeBatchSize] = useState(12);
  const [digestProbeAuto, setDigestProbeAuto] = useState(true);
  const [digestProbeOpen, setDigestProbeOpen] = useState(false);
  const [digestProbePickedProviders, setDigestProbePickedProviders] = useState<string[]>([]);
  const [digestProbeCtx, setDigestProbeCtx] = useState<null | {
    stage: "probe_running" | "await_user";
    allJobs: DigestJob[];
    cursor: number;
    batchSize: number;
    auto: boolean;
    consumed: Record<string, boolean>;
    // Aggregated provider stats across probe rounds (since each digest run resets the monitor).
    providers: Record<string, DigestProviderMonitor>;
    lastStartedAt: string;
    lastMessage: string;
  }>(null);
  const [autoPipeline, setAutoPipeline] = useState<null | {
    mode: "selected" | "libraries";
    stage: "fetch" | "digest";
    libraryIds: string[];
    jobs: { libraryId: string; rowId: number }[];
  }>(null);

  const [openPrefs, setOpenPrefs] = useState<OpenPrefs>(() => loadOpenPrefs());
  const [openPrefsOpen, setOpenPrefsOpen] = useState(false);
  const [openPrefsDraft, setOpenPrefsDraft] = useState<OpenPrefs>(() => loadOpenPrefs());
  const [detectedBrowsers, setDetectedBrowsers] = useState<DetectedBrowser[]>([]);
  const [detectingBrowsers, setDetectingBrowsers] = useState(false);

  const [bulkOpenPrefs, setBulkOpenPrefs] = useState<BulkOpenPrefs>(() => loadBulkOpenPrefs());
  const [bulkOpenPrefsOpen, setBulkOpenPrefsOpen] = useState(false);
  const [bulkOpenPrefsDraft, setBulkOpenPrefsDraft] = useState<BulkOpenPrefs>(() => loadBulkOpenPrefs());
  const [bulkExportPrefs, setBulkExportPrefs] = useState<BulkExportPrefs>(() => loadBulkExportPrefs());
  const [bulkExportPrefsDraft, setBulkExportPrefsDraft] = useState<BulkExportPrefs>(() => loadBulkExportPrefs());
  const [digestPrefs, setDigestPrefs] = useState<DigestPrefs>(() => loadDigestPrefs());
  const [digestPrefsDraft, setDigestPrefsDraft] = useState<DigestPrefs>(() => loadDigestPrefs());
  const [advPrefs, setAdvPrefs] = useState<AdvancedPrefs>(() => loadAdvancedPrefs());
  const [summarizeProviders, setSummarizeProviders] = useState<SummarizeProviderInfo[]>([]);
  const [loadingSummarizeProviders, setLoadingSummarizeProviders] = useState(false);
  const [summarizeSmoke, setSummarizeSmoke] = useState<Record<string, SummarizeProviderSmokeItem>>({});
  const [loadingSummarizeSmoke, setLoadingSummarizeSmoke] = useState(false);
  const [summarizeAutoTuneDraft, setSummarizeAutoTuneDraft] = useState<{
    enabled: boolean;
    mode: "all" | "allowlist";
    providerIds: string[];
  }>({ enabled: true, mode: "all", providerIds: [] });
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelPickerProvider, setModelPickerProvider] = useState<SummarizeProviderInfo | null>(null);
  const [modelPickerModels, setModelPickerModels] = useState<string[]>([]);
  const [modelPickerLoading, setModelPickerLoading] = useState(false);
  const [modelPickerDraft, setModelPickerDraft] = useState("");
  const [modelPickerMsg, setModelPickerMsg] = useState("");
  const [modelPickerErr, setModelPickerErr] = useState("");

  const [page, setPage] = useState<MainPage>("search");
  const [mySection, setMySection] = useState<MySection>("home");
  const [helpTutorialId, setHelpTutorialId] = useState<TutorialId>("import");
  const [layoutMode, setLayoutMode] = useState(false);
  const [layoutPrefs, setLayoutPrefs] = useState<WorkspaceLayout>(loadWorkspaceLayout);
  const [layoutPresets, setLayoutPresets] = useState<WorkspaceLayoutPreset[]>(loadWorkspacePresets);
  const [activeLayoutPresetId, setActiveLayoutPresetId] = useState<string | null>(loadActiveWorkspacePresetId);
  const [layoutDirty, setLayoutDirty] = useState(false);
  const [lockedWorkspaceColumn, setLockedWorkspaceColumn] = useState<LockedWorkspaceColumn>(null);
  const [resizingWorkspaceColumn, setResizingWorkspaceColumn] = useState<LockedWorkspaceColumn>(null);
  const [mainContentWidth, setMainContentWidth] = useState(0);
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  const [compactPane, setCompactPane] = useState<CompactPane>("libraries");
  const [newLibraryName, setNewLibraryName] = useState("");
  const [selectedLibraryIds, setSelectedLibraryIds] = useState<string[]>([]);

  const [importLibraryId, setImportLibraryId] = useState<string>("");
  const [importFiles, setImportFiles] = useState<File[]>([]);
  const [lastImport, setLastImport] = useState<ImportResult[] | null>(null);

  const [query, setQuery] = useState("");
  const [searchMode, setSearchMode] = useState<SearchMode>(() => {
    try {
      const raw = localStorage.getItem(SEARCH_MODE_KEY);
      if (raw === "vector") return "vector";
    } catch {
      // ignore
    }
    return "fts";
  });
  const [keywordEngine, setKeywordEngine] = useState<KeywordEngine>(() => {
    try {
      const raw = (localStorage.getItem(KEYWORD_ENGINE_KEY) || "").trim();
      if (raw === "tantivy") return "tantivy";
      if (raw === "meili") return "meili";
    } catch {
      // ignore
    }
    return "fts";
  });
  const [keywordTokenizer, setKeywordTokenizer] = useState<string>(() => {
    try {
      const raw = (localStorage.getItem(KEYWORD_TOKENIZER_KEY) || "").trim();
      if (raw) return raw;
    } catch {
      // ignore
    }
    return "jieba";
  });
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [selected, setSelected] = useState<SearchHit | null>(null);
  const [detailEditing, setDetailEditing] = useState(false);
  const [detailDraft, setDetailDraft] = useState<{ tags: string; notes: string } | null>(null);
  const [newTag, setNewTag] = useState("");
  const [libraryManagementOpen, setLibraryManagementOpen] = useState(() => {
    try {
      return localStorage.getItem("zys_library_management_open_v1") === "1";
    } catch {
      return false;
    }
  });

  const [bulkOrder, setBulkOrder] = useState<string[]>([]);
  const [bulkMap, setBulkMap] = useState<Record<string, BulkPick>>({});
  const [bulkToLibraryId, setBulkToLibraryId] = useState<string>("");

  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [libMenu, setLibMenu] = useState<LibMenuState | null>(null);
  const libMenuRef = useRef<HTMLDivElement | null>(null);
  const shellMainRef = useRef<HTMLDivElement | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const prevGeminiFetchRunningRef = useRef(false);
  const prevDigestRunningRef = useRef(false);
  const prevPipelineFetchRunningRef = useRef(false);
  const prevPipelineDigestRunningRef = useRef(false);

  const activeDefaultLibrary = useMemo(() => {
    if (!boot?.defaultLibraryId) return null;
    return boot.libraries.find((l) => l.id === boot.defaultLibraryId) ?? null;
  }, [boot]);

  const bulkSelectedItems = useMemo(() => {
    return bulkOrder.map((k) => bulkMap[k]).filter(Boolean) as BulkPick[];
  }, [bulkOrder, bulkMap]);

  const tagOptions = useMemo(() => {
    const tags = hits.flatMap((hit) => splitTags(hit.tags || ""));
    return Array.from(new Set(tags)).slice(0, 32);
  }, [hits]);

  const bulkBodyStats = useMemo(() => {
    const total = bulkSelectedItems.length;
    let ok = 0;
    let err = 0;
    for (const it of bulkSelectedItems) {
      const st = (it.bodyStatus || "").trim();
      const at = (it.bodyFetchedAt || "").trim();
      if (st === "ok" && at) ok += 1;
      else if (st === "error") err += 1;
    }
    const missing = Math.max(0, total - ok);
    return { total, ok, missing, err };
  }, [bulkSelectedItems]);

  const bulkDigestStats = useMemo(() => {
    const total = bulkSelectedItems.length;
    let ok = 0;
    let err = 0;
    let missingBody = 0;
    for (const it of bulkSelectedItems) {
      const bodyOk = (it.bodyStatus || "").trim() === "ok" && (it.bodyFetchedAt || "").trim();
      if (!bodyOk) missingBody += 1;
      const st = (it.digestStatus || "").trim();
      const at = (it.digestFetchedAt || "").trim();
      if (st === "ok" && at) ok += 1;
      else if (st === "error") err += 1;
    }
    const missing = Math.max(0, total - ok);
    return { total, ok, missing, err, missingBody };
  }, [bulkSelectedItems]);

  const refreshBootstrap = useCallback(async () => {
    const b = await api.bootstrap();
    setBoot(b);

    // Reconcile selection/import target with current libraries (other windows can change it).
    setSelectedLibraryIds((prev) => {
      const exists = (id: string) => b.libraries.some((l) => l.id === id);
      const kept = prev.filter(exists);
      if (kept.length > 0) return kept;
      if (b.defaultLibraryId) return [b.defaultLibraryId];
      if (b.libraries.length > 0) return [b.libraries[0].id];
      return [];
    });
    setImportLibraryId((prev) => {
      if (prev && b.libraries.some((l) => l.id === prev)) return prev;
      if (b.defaultLibraryId) return b.defaultLibraryId;
      if (b.libraries.length > 0) return b.libraries[0].id;
      return "";
    });

    setBulkToLibraryId((prev) => {
      if (prev && b.libraries.some((l) => l.id === prev)) return prev;
      if (b.defaultLibraryId) return b.defaultLibraryId;
      if (b.libraries.length > 0) return b.libraries[0].id;
      return "";
    });
  }, []);

  useEffect(() => {
    refreshBootstrap().catch((e) => setErr(asErrorMessage(e)));

    // Refresh on focus (e.g. user returns from Trash window).
    const onFocus = () => {
      refreshBootstrap().catch(() => {});
      // Other windows can update localStorage-only prefs (bulk/open/export/digest).
	      try {
	        setOpenPrefs(loadOpenPrefs());
	        setBulkOpenPrefs(loadBulkOpenPrefs());
	        setBulkExportPrefs(loadBulkExportPrefs());
	        setDigestPrefs(loadDigestPrefs());
	        setAdvPrefs(loadAdvancedPrefs());
	      } catch {
	        // ignore
	      }
	    };
    window.addEventListener("focus", onFocus);

    // Also refresh when the document becomes visible again (some window managers don't reliably fire focus).
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      refreshBootstrap().catch(() => {});
	      try {
	        setOpenPrefs(loadOpenPrefs());
	        setBulkOpenPrefs(loadBulkOpenPrefs());
	        setBulkExportPrefs(loadBulkExportPrefs());
	        setDigestPrefs(loadDigestPrefs());
	        setAdvPrefs(loadAdvancedPrefs());
	      } catch {
	        // ignore
	      }
	    };
    document.addEventListener("visibilitychange", onVisible);

    // Refresh when other windows tell us data changed.
    let unlisten: null | (() => void) = null;
    (async () => {
      try {
        const cur = getCurrentWebviewWindow();
        unlisten = await cur.listen("zys:store-changed", () => {
          refreshBootstrap().catch(() => {});
        });
      } catch {
        // ignore
      }
    })();

    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
      try {
        unlisten?.();
      } catch {
        // ignore
      }
    };
  }, [refreshBootstrap]);

  // Best-effort: detect browsers once so “账号(Profile)”选择器可以工作。
  useEffect(() => {
    api
      .systemDetectBrowsers()
      .then((list) => setDetectedBrowsers(list))
      .catch(() => {});
  }, []);

  // 批量设置弹窗打开时，自动加载一次“摘要 API 列表”（避免用户必须手动点“刷新 API”）。
  useEffect(() => {
    if (!bulkOpenPrefsOpen) return;
    if (loadingSummarizeProviders) return;
    if (summarizeProviders.length > 0) return;
    setLoadingSummarizeProviders(true);
    api
      .aiSummarizeProviders()
      .then((list) => setSummarizeProviders(list))
      .catch(() => {})
      .finally(() => setLoadingSummarizeProviders(false));
  }, [bulkOpenPrefsOpen, loadingSummarizeProviders, summarizeProviders.length]);

  // Gemini 正文抓取：启动时拉一次状态，并监听后端实时推送。
  useEffect(() => {
    api
      .geminiFetchStatus()
      .then((st) => setGeminiFetch(st))
      .catch(() => {});

    let unlisten: null | (() => void) = null;
    (async () => {
      try {
        const cur = getCurrentWebviewWindow();
        unlisten = await cur.listen<GeminiFetchStatus>("zys:gemini-fetch-status", (e) => {
          setGeminiFetch(e.payload);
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
  }, []);

  // 对话摘要生成：启动时拉一次状态，并监听后端实时推送。
  useEffect(() => {
    api
      .digestStatus()
      .then((st) => setDigestStatus(st))
      .catch(() => {});

    let unlisten: null | (() => void) = null;
    (async () => {
      try {
        const cur = getCurrentWebviewWindow();
        unlisten = await cur.listen<DigestStatus>("zys:digest-status", (e) => {
          setDigestStatus(e.payload);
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
  }, []);

  // 摘要监控：启动时拉一次快照，并监听后端实时推送（用于可视化 provider/错误/自适应间隔）。
  useEffect(() => {
    api
      .digestMonitorStatus()
      .then((st) => setDigestMonitor(st))
      .catch(() => {});

    let unlisten: null | (() => void) = null;
    (async () => {
      try {
        const cur = getCurrentWebviewWindow();
        unlisten = await cur.listen<DigestMonitorSnapshot>("zys:digest-monitor", (e) => {
          setDigestMonitor(e.payload);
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
  }, []);

  // 正文抓取完成后，自动刷新一次当前搜索结果（避免用户手动点“搜索”）。
  useEffect(() => {
    const running = !!geminiFetch?.running;
    const prev = prevGeminiFetchRunningRef.current;
    prevGeminiFetchRunningRef.current = running;
    if (!prev || running) return;
    if (busy) return;
    if (page !== "search") return;
    // Best-effort: refresh hits so bodyStatus/bodyFetchedAt 能展示出来。
    runSearch().catch(() => {});
  }, [geminiFetch?.running, busy, page]); // eslint-disable-line react-hooks/exhaustive-deps

  // 一键处理（抓取 -> 摘要）：当正文抓取结束时，自动进入摘要阶段。
  useEffect(() => {
    const pipe = autoPipeline;
    if (!pipe || pipe.stage !== "fetch") {
      prevPipelineFetchRunningRef.current = !!geminiFetch?.running;
      return;
    }
    const running = !!geminiFetch?.running;
    const prev = prevPipelineFetchRunningRef.current;
    prevPipelineFetchRunningRef.current = running;
    if (!prev || running) return;

    (async () => {
      try {
        setErr("");
        setStatus("一键处理：正文抓取完成，开始生成摘要…");
        let st: DigestStatus;
        if (pipe.mode === "selected") {
          st = await api.digestStartJobs(pipe.jobs, digestPrefs);
        } else {
          st = await api.digestStartMissingForLibraries(pipe.libraryIds, digestPrefs);
        }
        setDigestStatus(st);
        setAutoPipeline((p) => (p ? { ...p, stage: "digest" } : p));
        setStatus(`一键处理：已开始生成摘要（${st.queued} 条）`);
      } catch (e) {
        const msg = asErrorMessage(e);
        // “没有需要生成摘要/没有可生成摘要”不算错误：代表 pipeline 已经做完。
        if (msg.includes("没有") && msg.includes("摘要")) {
          setStatus(`一键处理完成：${msg}`);
          setAutoPipeline(null);
          return;
        }
        setErr(msg);
        setAutoPipeline(null);
      }
    })();
  }, [geminiFetch?.running, autoPipeline]); // eslint-disable-line react-hooks/exhaustive-deps

  // 摘要生成完成后，自动刷新一次当前搜索结果（避免用户手动点“搜索”）。
  useEffect(() => {
    const running = !!digestStatus?.running;
    const prev = prevDigestRunningRef.current;
    prevDigestRunningRef.current = running;
    if (!prev || running) return;
    // 探测阶段会连续跑多批次，不需要每批次都刷新搜索结果（避免卡顿/扰动勾选）。
    if (digestProbeCtx?.stage === "probe_running") return;
    if (busy) return;
    if (page !== "search") return;
    runSearch().catch(() => {});
  }, [digestStatus?.running, busy, page]); // eslint-disable-line react-hooks/exhaustive-deps

  // 自适应探测（结合真实摘要）：当“探测批次”跑完时，弹出结果并让用户选择下一步。
  useEffect(() => {
    const ctx = digestProbeCtx;
    if (!ctx || ctx.stage !== "probe_running") return;
    if (!digestStatus) return;
    if (digestStatus.running) return;
    if ((digestStatus.startedAt || "").trim() !== (ctx.lastStartedAt || "").trim()) return;

    // Merge provider stats for display (each digest run resets the monitor).
    const mergeProviders = (
      prev: Record<string, DigestProviderMonitor>,
      snap: DigestMonitorSnapshot | null,
    ): Record<string, DigestProviderMonitor> => {
      const out: Record<string, DigestProviderMonitor> = { ...prev };
      for (const p of snap?.providers ?? []) {
        const id = (p.providerId || "").trim();
        if (!id) continue;
        const prevP = out[id];
        if (!prevP) {
          out[id] = { ...p };
          continue;
        }
        out[id] = {
          ...prevP,
          providerName: p.providerName || prevP.providerName,
          model: p.model || prevP.model,
          ok: (prevP.ok || 0) + (p.ok || 0),
          failed: (prevP.failed || 0) + (p.failed || 0),
          retried: (prevP.retried || 0) + (p.retried || 0),
          rateLimited: (prevP.rateLimited || 0) + (p.rateLimited || 0),
          timeout: (prevP.timeout || 0) + (p.timeout || 0),
          connect: (prevP.connect || 0) + (p.connect || 0),
          other: (prevP.other || 0) + (p.other || 0),
          lastTitle: p.lastTitle || prevP.lastTitle,
          lastErrClass: p.lastErrClass || prevP.lastErrClass,
          lastErr: p.lastErr || prevP.lastErr,
          lastElapsedMs: p.lastElapsedMs || prevP.lastElapsedMs,
          // Use the latest observed minInterval (tends to move upward on 429).
          minIntervalMs: p.minIntervalMs || prevP.minIntervalMs,
        };
      }
      return out;
    };

    const nextProviders = mergeProviders(ctx.providers, digestMonitor);

    // Default selection strategy:
    // - If user explicitly picked providers in 批量设置, honor it (cost control / personal preference).
    // - Otherwise, default to providers that succeeded in the probe sample.
    const prefPicked = (digestPrefs.providerIds || [])
      .map((x) => (x || "").trim())
      .filter(Boolean)
      .filter((id) => !!nextProviders[id]);

    const defaultPicked =
      prefPicked.length > 0
        ? prefPicked
        : Object.values(nextProviders)
            .filter((p) => (p.ok || 0) > 0)
            .map((p) => p.providerId);

    const unstable = Object.values(nextProviders)
      .filter((p) => {
        const ok = (p.ok || 0) > 0;
        const hardErr =
          (p.failed || 0) > 0 ||
          (p.timeout || 0) > 0 ||
          (p.connect || 0) > 0 ||
          (p.other || 0) > 0;
        const rateLimited = (p.rateLimited || 0) > 0;
        // Pure 429 is usually recoverable by slowing down; treat it as "needs tuning".
        const hasErr = hardErr || rateLimited;
        return !ok || hasErr;
      })
      .map((p) => p.providerId);

    // 自动继续：只用“不稳定 Provider”继续跑下一批样本，直到稳定或样本用尽。
    if (ctx.auto && unstable.length > 0 && ctx.cursor < ctx.allJobs.length) {
      (async () => {
        const start = ctx.cursor;
        const end = Math.min(ctx.allJobs.length, start + ctx.batchSize);
        const nextSlice = ctx.allJobs.slice(start, end);
        if (nextSlice.length === 0) {
          setDigestProbePickedProviders((prev) => (prev.length ? prev : defaultPicked));
          setDigestProbeCtx((prev) =>
            prev
              ? {
                  ...prev,
                  stage: "await_user",
                  providers: nextProviders,
                  lastMessage: digestStatus.message || "",
                }
              : prev,
          );
          setDigestProbeOpen(true);
          return;
        }

        setBusy(true);
        setErr("");
        setStatus("");
        try {
          const nextConsumed = { ...ctx.consumed };
          for (const j of nextSlice) nextConsumed[`${j.libraryId}:${j.rowId}`] = true;
          const st = await api.digestStartJobs(nextSlice, { providerIds: unstable, maxConcurrency: 0 });
          setDigestStatus(st);
          setDigestProbeCtx((prev) =>
            prev
              ? {
                  ...prev,
                  stage: "probe_running",
                  providers: nextProviders,
                  cursor: end,
                  consumed: nextConsumed,
                  lastStartedAt: st.startedAt || "",
                  lastMessage: "",
                }
              : prev,
          );
          setStatus(`自动继续测试不稳定 Provider：样本 ${nextSlice.length} 条（${start + 1}~${end}）`);
        } catch (e) {
          setErr(asErrorMessage(e));
          setDigestProbePickedProviders((prev) => (prev.length ? prev : defaultPicked));
          setDigestProbeCtx((prev) =>
            prev
              ? {
                  ...prev,
                  stage: "await_user",
                  providers: nextProviders,
                  lastMessage: digestStatus.message || "",
                }
              : prev,
          );
          setDigestProbeOpen(true);
        } finally {
          setBusy(false);
        }
      })();
      return;
    }

    setDigestProbePickedProviders((prev) => (prev.length ? prev : defaultPicked));
    setDigestProbeCtx((prev) =>
      prev
        ? {
            ...prev,
            stage: "await_user",
            providers: nextProviders,
            lastMessage: digestStatus.message || "",
          }
        : prev,
    );
    setDigestProbeOpen(true);
  }, [digestStatus, digestMonitor, digestProbeCtx, digestPrefs.providerIds]);

  // 一键处理完成：当摘要阶段结束时，清空 pipeline 状态。
  useEffect(() => {
    const pipe = autoPipeline;
    if (!pipe || pipe.stage !== "digest") {
      prevPipelineDigestRunningRef.current = !!digestStatus?.running;
      return;
    }
    const running = !!digestStatus?.running;
    const prev = prevPipelineDigestRunningRef.current;
    prevPipelineDigestRunningRef.current = running;
    if (!prev || running) return;

    setAutoPipeline(null);
    setStatus("一键处理完成");
  }, [digestStatus?.running, autoPipeline]);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(MAIN_PAGE_KEY);
      if (
        raw === "import" ||
        raw === "search" ||
        raw === "assistant" ||
        raw === "vector" ||
        raw === "network" ||
        raw === "universe" ||
        raw === "license" ||
        raw === "my"
      ) {
        setPage(raw as MainPage);
      }
    } catch {
      // ignore
    }
  }, []);

  // Lazy-mount secondary pages to reduce startup jank.
  // Once mounted, we keep them mounted to preserve form state across navigation (user requirement).
  // Exception: "universe" is WebGL-heavy, so we mount it only when active to avoid background rendering.
  const [mountedPages, setMountedPages] = useState<Record<MainPage, boolean>>({
    search: true,
    import: true,
    assistant: false,
    vector: false,
    network: false,
    universe: false,
    license: false,
    my: false,
  });

  useEffect(() => {
    setMountedPages((prev) => {
      if (prev[page]) return prev;
      return { ...prev, [page]: true };
    });
  }, [page]);

  useEffect(() => {
    try {
      localStorage.setItem(MAIN_PAGE_KEY, page);
    } catch {
      // ignore
    }
  }, [page]);

  useEffect(() => {
    try {
      localStorage.setItem(SEARCH_MODE_KEY, searchMode);
    } catch {
      // ignore
    }
  }, [searchMode]);

  useEffect(() => {
    try {
      localStorage.setItem(KEYWORD_ENGINE_KEY, keywordEngine);
    } catch {
      // ignore
    }
  }, [keywordEngine]);

  useEffect(() => {
    try {
      localStorage.setItem(KEYWORD_TOKENIZER_KEY, keywordTokenizer);
    } catch {
      // ignore
    }
  }, [keywordTokenizer]);

  useEffect(() => {
    const element = shellMainRef.current;
    if (!element) return;
    const updateWidth = () => setMainContentWidth(element.clientWidth);
    updateWidth();
    const observer = new ResizeObserver(updateWidth);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const updateWindowWidth = () => setWindowWidth(window.innerWidth);
    updateWindowWidth();
    window.addEventListener("resize", updateWindowWidth);
    return () => window.removeEventListener("resize", updateWindowWidth);
  }, []);

  const responsiveTier: ResponsiveTier = windowWidth >= 1080 ? "wide" : windowWidth >= 720 ? "medium" : "compact";
  const canAdjustLayout = responsiveTier === "wide" && mainContentWidth >= 844;

  useEffect(() => {
    if (page !== "search" || !canAdjustLayout) setLayoutMode(false);
  }, [page, canAdjustLayout]);

  useEffect(() => {
    if (page === "search" || page === "import") setCompactPane("libraries");
  }, [page]);

  useEffect(() => {
    setDetailEditing(false);
    setDetailDraft(null);
    setNewTag("");
  }, [selected?.libraryId, selected?.id]);

  // If build doesn't include Tantivy features, force keyword engine back to FTS to avoid "silent fallback" confusion.
  useEffect(() => {
    if (!boot) return;
    if (!advPrefs.enableTantivyKeywordEngine && keywordEngine === "tantivy") {
      setKeywordEngine("fts");
    }
    if (!advPrefs.enableMeilisearchKeywordEngine && keywordEngine === "meili") {
      setKeywordEngine("fts");
    }
    if (!boot.capabilities?.tantivy && keywordEngine === "tantivy") {
      setKeywordEngine("fts");
    }
    if (!boot.capabilities?.tantivyLindera && keywordTokenizer === "lindera") {
      setKeywordTokenizer("jieba");
    }
    if (!advPrefs.enableTantivyKeywordEngine && keywordTokenizer === "lindera") {
      setKeywordTokenizer("jieba");
    }
  }, [advPrefs.enableMeilisearchKeywordEngine, advPrefs.enableTantivyKeywordEngine, boot, keywordEngine, keywordTokenizer]);

  useEffect(() => {
    if (!openPrefsOpen) return;
    setOpenPrefsDraft(openPrefs);
    setDetectingBrowsers(true);
    api
      .systemDetectBrowsers()
      .then((list) => setDetectedBrowsers(list))
      .catch(() => setDetectedBrowsers([]))
      .finally(() => setDetectingBrowsers(false));
  }, [openPrefsOpen, openPrefs]);

  useEffect(() => {
    if (!openPrefsOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!busy) setOpenPrefsOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [openPrefsOpen, busy]);

  useEffect(() => {
    if (!bulkOpenPrefsOpen) return;
    setBulkOpenPrefsDraft(bulkOpenPrefs);
    setBulkExportPrefsDraft(bulkExportPrefs);
    setDigestPrefsDraft(digestPrefs);
    setSummarizeAutoTuneDraft(() => {
      const enabled = boot?.ai?.summarizeAutoTuneEnabled ?? true;
      const ids = Array.isArray(boot?.ai?.summarizeAutoTuneProviderIds) ? (boot?.ai?.summarizeAutoTuneProviderIds as string[]) : [];
      const cleaned = ids.map((s) => (s || "").trim()).filter(Boolean);
      return {
        enabled,
        mode: cleaned.length > 0 ? "allowlist" : "all",
        providerIds: cleaned,
      };
    });
    setDetectingBrowsers(true);
    api
      .systemDetectBrowsers()
      .then((list) => setDetectedBrowsers(list))
      .catch(() => setDetectedBrowsers([]))
      .finally(() => setDetectingBrowsers(false));

    setLoadingSummarizeProviders(true);
    api
      .aiSummarizeProviders()
      .then((list) => setSummarizeProviders(list))
      .catch(() => setSummarizeProviders([]))
      .finally(() => setLoadingSummarizeProviders(false));
  }, [bulkOpenPrefsOpen, bulkOpenPrefs, bulkExportPrefs, digestPrefs, boot?.ai?.summarizeAutoTuneEnabled, boot?.ai?.summarizeAutoTuneProviderIds]);

  useEffect(() => {
    if (!bulkOpenPrefsOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!busy) setBulkOpenPrefsOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [bulkOpenPrefsOpen, busy]);

  useEffect(() => {
    if (!modelPickerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!busy) setModelPickerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [modelPickerOpen, busy]);

  useEffect(() => {
    if (!bodyFetchPrepOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (!busy) setBodyFetchPrepOpen(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [bodyFetchPrepOpen, busy]);

  useEffect(() => {
    if (!digestPrepOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (!busy) setDigestPrepOpen(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [digestPrepOpen, busy]);

  const canSearch = !!boot && boot.libraries.length > 0 && !busy;
  const canCreate = !busy;
  const canImport = !busy;

  const modelPickerRecommended = useMemo(() => {
    const list = modelPickerModels || [];
    if (list.length === 0) return [] as string[];
    const score = (id: string) => {
      const s = (id || "").toLowerCase();
      let v = 1000;
      // Prefer cheaper/faster names first (best-effort).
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
      // Avoid obvious "expensive" names by default.
      const penalty: Array<[string, number]> = [
        ["pro", 80],
        ["max", 120],
        ["ultra", 160],
        ["large", 140],
      ];
      for (const [k, d] of penalty) if (s.includes(k)) v += d;
      // Prefer shorter ids.
      v += Math.min(120, Math.floor(s.length / 2));
      return v;
    };
    const uniq = Array.from(new Set(list.map((x) => x.trim()).filter(Boolean)));
    uniq.sort((a, b) => score(a) - score(b));
    return uniq.slice(0, 12);
  }, [modelPickerModels]);

  function openProviderModelPicker(p: SummarizeProviderInfo) {
    setModelPickerProvider(p);
    setModelPickerDraft(p.model || "");
    setModelPickerModels([]);
    setModelPickerErr("");
    setModelPickerMsg("");
    setModelPickerOpen(true);
  }

  function hitKey(h: Pick<SearchHit, "libraryId" | "id">): string {
    return `${h.libraryId}:${h.id}`;
  }

  const addHitsToBulkPick = useCallback((hitsToAdd: SearchHit[]) => {
    if (!hitsToAdd || hitsToAdd.length === 0) return;

    setBulkMap((prev) => {
      const next = { ...prev };
      for (const h of hitsToAdd) {
        const k = hitKey(h);
        next[k] = {
          key: k,
          id: h.id,
          url: h.url,
          title: h.title,
          libraryId: h.libraryId,
          libraryName: h.libraryName,
          account: h.account,
          createdText: h.createdText,
          scrapedAt: h.scrapedAt,
          notes: h.notes,
          tags: h.tags,
          favorite: h.favorite,
          bodyStatus: h.bodyStatus,
          bodyFetchedAt: h.bodyFetchedAt,
          bodyError: h.bodyError,
          digestStatus: h.digestStatus,
          digestFetchedAt: h.digestFetchedAt,
          digestError: h.digestError,
        };
      }
      return next;
    });
    setBulkOrder((prev) => {
      const seen = new Set(prev);
      const next = [...prev];
      for (const h of hitsToAdd) {
        const k = hitKey(h);
        if (seen.has(k)) continue;
        seen.add(k);
        next.push(k);
      }
      return next;
    });
  }, []);

  // Cross-page integration: allow AI 助手等页面把结果“加入已选/跳转页面”。
  useEffect(() => {
    const onNavigate = (ev: Event) => {
      const e = ev as CustomEvent;
      const p = (e.detail?.page as string) || "";
      if (
        p === "search" ||
        p === "import" ||
        p === "assistant" ||
        p === "vector" ||
        p === "network" ||
        p === "universe" ||
        p === "license" ||
        p === "my"
      ) {
        setPage(p as MainPage);
      }
    };
    const onAddSelection = (ev: Event) => {
      const e = ev as CustomEvent;
      const hits = e.detail?.hits as SearchHit[] | undefined;
      if (!Array.isArray(hits) || hits.length === 0) return;
      addHitsToBulkPick(hits);
    };
    const onOpenHelp = (ev: Event) => {
      const e = ev as CustomEvent;
      const tutorialId = e.detail?.tutorialId as TutorialId | undefined;
      if (tutorialId && TUTORIALS.some((item) => item.id === tutorialId)) setHelpTutorialId(tutorialId);
      setMySection("help");
      setPage("my");
    };

    window.addEventListener("zys:navigate", onNavigate as EventListener);
    window.addEventListener("zys:selection:add", onAddSelection as EventListener);
    window.addEventListener("zys:open-help", onOpenHelp as EventListener);
    return () => {
      window.removeEventListener("zys:navigate", onNavigate as EventListener);
      window.removeEventListener("zys:selection:add", onAddSelection as EventListener);
      window.removeEventListener("zys:open-help", onOpenHelp as EventListener);
    };
  }, [addHitsToBulkPick]);

  function toggleBulkPick(h: SearchHit) {
    const k = hitKey(h);
    setBulkMap((prev) => {
      const next = { ...prev };
      if (next[k]) {
        delete next[k];
      } else {
        next[k] = {
          key: k,
          id: h.id,
          url: h.url,
          title: h.title,
          libraryId: h.libraryId,
          libraryName: h.libraryName,
          account: h.account,
          createdText: h.createdText,
          scrapedAt: h.scrapedAt,
          notes: h.notes,
          tags: h.tags,
          favorite: h.favorite,
          bodyStatus: h.bodyStatus,
          bodyFetchedAt: h.bodyFetchedAt,
          bodyError: h.bodyError,
          digestStatus: h.digestStatus,
          digestFetchedAt: h.digestFetchedAt,
          digestError: h.digestError,
        };
      }
      return next;
    });
    setBulkOrder((prev) => {
      if (prev.includes(k)) return prev.filter((x) => x !== k);
      return [...prev, k];
    });
  }

  function clearBulkPick() {
    setBulkOrder([]);
    setBulkMap({});
  }

  function pad2(n: number): string {
    return String(n).padStart(2, "0");
  }

  function nowStampLocal(): string {
    const d = new Date();
    const y = d.getFullYear();
    const m = pad2(d.getMonth() + 1);
    const day = pad2(d.getDate());
    const hh = pad2(d.getHours());
    const mm = pad2(d.getMinutes());
    const ss = pad2(d.getSeconds());
    return `${y}${m}${day}-${hh}${mm}${ss}`;
  }

  function safeFilePart(name: string): string {
    const s = (name || "").trim();
    if (!s) return "bulk";
    // Similar spirit to backend `safe_filename` (keep Unicode, replace forbidden chars).
    return s
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
      .replace(/\s+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_+/, "")
      .replace(/_+$/, "")
      .replace(/[. ]+$/, "")
      .slice(0, 80) || "bulk";
  }

  async function bulkOpenSelected() {
    const items = bulkOrder.map((k) => bulkMap[k]).filter(Boolean) as BulkPick[];
    if (items.length === 0) {
      setErr("尚未勾选任何结果（可在结果列表左侧勾选）。");
      setStatus("");
      return;
    }

    const run = async () => {
      setErr("");
      setStatus("");
      setBusy(true);
      try {
        // Always re-read to stay consistent.
        const prefs = loadBulkOpenPrefs();
        setBulkOpenPrefs(prefs);
        const urls = items.map((it) => it.url).filter(Boolean);
        setStatus(`正在打开 ${items.length} 个标签页（同一窗口）…`);
        await openExternalBulkMany(urls, prefs);

        setStatus(`已批量打开 ${items.length} 个标签页（同一窗口）（${bulkOpenPrefsSummary(prefs)}）`);
        appendOpsLog({
          ts: new Date().toISOString(),
          action: "bulk_open",
          count: items.length,
          target: bulkOpenPrefsSummary(prefs),
          ok: true,
        });
      } catch (e) {
        const msg = asErrorMessage(e);
        setErr(msg);
        appendOpsLog({
          ts: new Date().toISOString(),
          action: "bulk_open",
          count: items.length,
          target: bulkOpenPrefsSummary(loadBulkOpenPrefs()),
          ok: false,
          error: msg,
        });
      } finally {
        setBusy(false);
      }
    };

    if (items.length > 10) {
      setConfirm({
        kind: "simple",
        title: "批量打开提示",
        message: `你将打开 ${items.length} 个标签页（同一窗口）。\n标签页太多会影响浏览器体验。\n仍要继续打开吗？`,
        confirmText: "继续打开（同一窗口）",
        action: run,
      });
      return;
    }

    await run();
  }

  async function bulkExportSelected() {
    const items = bulkOrder.map((k) => bulkMap[k]).filter(Boolean) as BulkPick[];
    if (items.length === 0) {
      setErr("尚未勾选任何结果（可在结果列表左侧勾选）。");
      setStatus("");
      return;
    }

    setErr("");
    setStatus("");
    setBusy(true);
    try {
      const prefs = loadBulkExportPrefs();
      setBulkExportPrefs(prefs);

      const labelRaw = (prefs.fileLabel || "").trim();
      const req = {
        picks: items.map((it) => ({ libraryId: it.libraryId, rowId: it.id })),
        fileLabel: labelRaw || "bulk",
        options: {
          includeNotes: prefs.includeNotes,
          includeTags: prefs.includeTags,
          includeFavorite: prefs.includeFavorite,
          includeBodyText: prefs.includeBodyText,
          includeBodyJson: prefs.includeBodyJson,
          includeBodyMeta: prefs.includeBodyMeta,
          includeDigestText: prefs.includeDigestText,
          includeDigestMeta: prefs.includeDigestMeta,
          includeLibraryInfo: prefs.includeLibraryInfo,
        },
      };

      const res = await api.exportSelected(req);
      downloadTextFile(res.fileName, res.content, "application/json;charset=utf-8");
      setStatus(`已导出 ${res.count} 条：${res.fileName}`);
      appendOpsLog({
        ts: new Date().toISOString(),
        action: "bulk_export",
        count: items.length,
        target: "选中结果",
        fileName: res.fileName,
        ok: true,
      });
    } catch (e) {
      const msg = asErrorMessage(e);
      setErr(msg);
      appendOpsLog({
        ts: new Date().toISOString(),
        action: "bulk_export",
        count: items.length,
        target: "选中结果",
        ok: false,
        error: msg,
      });
    } finally {
      setBusy(false);
    }
  }

  async function geminiFetchSelectedBodies() {
    const items = bulkOrder.map((k) => bulkMap[k]).filter(Boolean) as BulkPick[];
    if (items.length === 0) {
      setErr("尚未勾选任何结果（可在结果列表左侧勾选）。");
      setStatus("");
      return;
    }
    if (geminiFetch?.running) {
      setErr("正文抓取正在进行中，请先停止或等待完成。");
      setStatus("");
      return;
    }
    setBodyFetchMode("missing");
    setBodyFetchPrepOpen(true);
  }

  async function startGeminiFetchFromPrep() {
    const items = bulkOrder.map((k) => bulkMap[k]).filter(Boolean) as BulkPick[];
    if (items.length === 0) {
      setErr("尚未勾选任何结果（可在结果列表左侧勾选）。");
      setStatus("");
      return;
    }
    if (geminiFetch?.running) {
      setErr("正文抓取正在进行中，请先停止或等待完成。");
      setStatus("");
      return;
    }

    const hasBodyOk = (it: BulkPick) => {
      const st = (it.bodyStatus || "").trim();
      const at = (it.bodyFetchedAt || "").trim();
      return st === "ok" && !!at;
    };

    const jobs =
      bodyFetchMode === "force"
        ? items.map((it) => ({ libraryId: it.libraryId, rowId: it.id, force: true }))
        : items.filter((it) => !hasBodyOk(it)).map((it) => ({ libraryId: it.libraryId, rowId: it.id, force: false }));

    if (jobs.length === 0) {
      setErr("没有需要抓取的对话：当前选择均已抓取正文。可切换为“全部重新抓取”。");
      setStatus("");
      return;
    }

    setErr("");
    setStatus("");
    setBusy(true);
    try {
      const st = await api.geminiFetchStartJobs(jobs);
      setGeminiFetch(st);
      setBodyFetchPrepOpen(false);
      setStatus(
        bodyFetchMode === "force"
          ? `已开始抓取正文：${st.queued} 条（全部重新抓取）`
          : `已开始抓取正文：${st.queued} 条（补全缺失）`,
      );
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function geminiFetchMissingBodiesForSelectedLibraries() {
    if (geminiFetch?.running) {
      setErr("正文抓取正在进行中，请先停止或等待完成。");
      setStatus("");
      return;
    }

    const ids = selectedLibraryIds.filter(Boolean);
    if (ids.length === 0) {
      setErr("未选择任何库（请在左侧“库”里勾选至少一个）。");
      setStatus("");
      return;
    }

    setErr("");
    setStatus("");
    setBusy(true);
    try {
      const st = await api.geminiFetchStartMissingForLibraries(ids);
      setGeminiFetch(st);
      setStatus(`已开始抓取正文：${st.queued} 条（缺失，选中库 ${ids.length} 个）`);
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function geminiFetchStopNow() {
    setErr("");
    setStatus("");
    setBusy(true);
    try {
      const st = await api.geminiFetchStop();
      setGeminiFetch(st);
      setStatus(st.message || "已请求停止");
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function geminiFetchOne(h: SearchHit, opts?: { force?: boolean }) {
    if (geminiFetch?.running) {
      setErr("正文抓取正在进行中，请先停止或等待完成。");
      setStatus("");
      return;
    }
    if (!h?.libraryId || !h?.id) {
      setErr("无效记录。");
      setStatus("");
      return;
    }

    setErr("");
    setStatus("");
    setBusy(true);
    try {
      const st = await api.geminiFetchStartJobs([{ libraryId: h.libraryId, rowId: h.id, force: !!opts?.force }]);
      setGeminiFetch(st);
      setStatus(opts?.force ? "已开始重新抓取正文：当前对话" : "已开始抓取正文：当前对话");
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function digestSelected() {
    const items = bulkOrder.map((k) => bulkMap[k]).filter(Boolean) as BulkPick[];
    if (items.length === 0) {
      setErr("尚未勾选任何结果（可在结果列表左侧勾选）。");
      setStatus("");
      return;
    }
    if (digestStatus?.running) {
      setErr("摘要生成正在进行中，请先停止或等待完成。");
      setStatus("");
      return;
    }

    setDigestMode("missing");
    setDigestPrepOpen(true);
  }

  async function startDigestFromPrep() {
    const items = bulkOrder.map((k) => bulkMap[k]).filter(Boolean) as BulkPick[];
    if (items.length === 0) {
      setErr("尚未勾选任何结果（可在结果列表左侧勾选）。");
      setStatus("");
      return;
    }
    if (digestStatus?.running) {
      setErr("摘要生成正在进行中，请先停止或等待完成。");
      setStatus("");
      return;
    }

    const bodyOk = (it: BulkPick) => (it.bodyStatus || "").trim() === "ok" && (it.bodyFetchedAt || "").trim();
    const digestOk = (it: BulkPick) => (it.digestStatus || "").trim() === "ok" && (it.digestFetchedAt || "").trim();

    const candidates = items.filter(bodyOk);
    if (candidates.length === 0) {
      setErr("没有可生成摘要的任务：尚未抓取正文（请先抓取正文）。");
      setStatus("");
      return;
    }

    const jobs =
      digestMode === "force"
        ? candidates.map((it) => ({ libraryId: it.libraryId, rowId: it.id, force: true }))
        : candidates.filter((it) => !digestOk(it)).map((it) => ({ libraryId: it.libraryId, rowId: it.id, force: false }));

    if (jobs.length === 0) {
      setErr("没有需要生成的摘要：当前选择均已生成摘要。可切换为“全部重新生成”。");
      setStatus("");
      return;
    }

    setErr("");
    setStatus("");
    setBusy(true);
    try {
      // 自适应探测（结合真实摘要）：先跑一个“小批次样本”，结束后弹窗让用户选择继续/再测/改 Provider。
      const wantProbe =
        digestProbeEnabled && Number.isFinite(digestProbeBatchSize) && Math.floor(digestProbeBatchSize) > 0;
      const batchSize = Math.max(1, Math.min(jobs.length, Math.floor(digestProbeBatchSize || 0)));

      if (wantProbe) {
        const probeJobs = jobs.slice(0, batchSize);

        const consumed: Record<string, boolean> = {};
        for (const j of probeJobs) consumed[`${j.libraryId}:${j.rowId}`] = true;

        const st = await api.digestStartJobs(probeJobs, digestPrefs);
        setDigestStatus(st);
        setDigestPrepOpen(false);
        setDigestProbeCtx({
          stage: "probe_running",
          allJobs: jobs,
          cursor: probeJobs.length,
          batchSize,
          auto: digestProbeAuto,
          consumed,
          providers: {},
          lastStartedAt: st.startedAt || "",
          lastMessage: "",
        });
        setStatus(`已开始自适应探测：样本 ${probeJobs.length}/${jobs.length}（完成后会弹出结果）`);
      } else {
        const st = await api.digestStartJobs(jobs, digestPrefs);
        setDigestStatus(st);
        setDigestPrepOpen(false);
        setStatus(
          digestMode === "force"
            ? `已开始生成摘要：${st.queued} 条（全部重新生成）`
            : `已开始生成摘要：${st.queued} 条（补全缺失）`,
        );
      }
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function digestMissingForSelectedLibraries() {
    if (digestStatus?.running) {
      setErr("摘要生成正在进行中，请先停止或等待完成。");
      setStatus("");
      return;
    }
    const ids = selectedLibraryIds.filter(Boolean);
    if (ids.length === 0) {
      setErr("未选择任何库（请在左侧“库”里勾选至少一个）。");
      setStatus("");
      return;
    }

    setErr("");
    setStatus("");
    setBusy(true);
    try {
      const st = await api.digestStartMissingForLibraries(ids, digestPrefs);
      setDigestStatus(st);
      setStatus(`已开始生成摘要：${st.queued} 条（缺失，选中库 ${ids.length} 个）`);
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function digestStopNow() {
    setErr("");
    setStatus("");
    setBusy(true);
    try {
      const st = await api.digestStop();
      setDigestStatus(st);
      setStatus(st.message || "已请求停止");
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function digestOne(h: SearchHit, opts?: { force?: boolean }) {
    if (digestStatus?.running) {
      setErr("摘要生成正在进行中，请先停止或等待完成。");
      setStatus("");
      return;
    }
    if (!h?.libraryId || !h?.id) {
      setErr("无效记录。");
      setStatus("");
      return;
    }

    setErr("");
    setStatus("");
    setBusy(true);
    try {
      const st = await api.digestStartJobs([{ libraryId: h.libraryId, rowId: h.id, force: !!opts?.force }], digestPrefs);
      setDigestStatus(st);
      setStatus(opts?.force ? "已开始重新生成摘要：当前对话" : "已开始生成摘要：当前对话");
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function pipelineSelectedBodiesThenDigest() {
    const items = bulkOrder.map((k) => bulkMap[k]).filter(Boolean) as BulkPick[];
    if (items.length === 0) {
      setErr("尚未勾选任何结果（可在结果列表左侧勾选）。");
      setStatus("");
      return;
    }
    if (autoPipeline) {
      setErr("一键处理正在进行中，请先停止或等待完成。");
      setStatus("");
      return;
    }
    if (geminiFetch?.running || digestStatus?.running) {
      setErr("正文抓取/摘要生成正在进行中，请先停止或等待完成。");
      setStatus("");
      return;
    }

    const jobs = items.map((it) => ({ libraryId: it.libraryId, rowId: it.id }));
    const libraryIds = Array.from(new Set(jobs.map((j) => j.libraryId)));

    setErr("");
    setStatus("");
    setBusy(true);
    try {
      setAutoPipeline({ mode: "selected", stage: "fetch", libraryIds, jobs });
      const st = await api.geminiFetchStartJobs(jobs);
      setGeminiFetch(st);
      setStatus(`一键处理：已开始抓取正文（${st.queued} 条）`);
    } catch (e) {
      const msg = asErrorMessage(e);
      // 如果正文都已抓取，则直接进入摘要阶段。
      if (msg.includes("没有") && msg.includes("抓取")) {
        try {
          const st = await api.digestStartJobs(jobs, digestPrefs);
          setDigestStatus(st);
          setAutoPipeline({ mode: "selected", stage: "digest", libraryIds, jobs });
          setStatus(`一键处理：无需抓取正文，已开始生成摘要（${st.queued} 条）`);
        } catch (e2) {
          setAutoPipeline(null);
          setErr(asErrorMessage(e2));
        }
      } else {
        setAutoPipeline(null);
        setErr(msg);
      }
    } finally {
      setBusy(false);
    }
  }

  async function pipelineMissingForSelectedLibraries() {
    if (autoPipeline) {
      setErr("一键处理正在进行中，请先停止或等待完成。");
      setStatus("");
      return;
    }
    if (geminiFetch?.running || digestStatus?.running) {
      setErr("正文抓取/摘要生成正在进行中，请先停止或等待完成。");
      setStatus("");
      return;
    }

    const ids = selectedLibraryIds.filter(Boolean);
    if (ids.length === 0) {
      setErr("未选择任何库（请在左侧“库”里勾选至少一个）。");
      setStatus("");
      return;
    }

    setErr("");
    setStatus("");
    setBusy(true);
    try {
      setAutoPipeline({ mode: "libraries", stage: "fetch", libraryIds: ids, jobs: [] });
      const st = await api.geminiFetchStartMissingForLibraries(ids);
      setGeminiFetch(st);
      setStatus(`一键处理：已开始抓取缺失正文（${st.queued} 条）`);
    } catch (e) {
      const msg = asErrorMessage(e);
      // 如果正文都已抓取，则直接进入摘要阶段。
      if (msg.includes("没有") && msg.includes("抓取")) {
        try {
          const st = await api.digestStartMissingForLibraries(ids, digestPrefs);
          setDigestStatus(st);
          setAutoPipeline({ mode: "libraries", stage: "digest", libraryIds: ids, jobs: [] });
          setStatus(`一键处理：无需抓取正文，已开始生成缺失摘要（${st.queued} 条）`);
        } catch (e2) {
          setAutoPipeline(null);
          setErr(asErrorMessage(e2));
        }
      } else {
        setAutoPipeline(null);
        setErr(msg);
      }
    } finally {
      setBusy(false);
    }
  }

  async function pipelineStopNow() {
    if (!autoPipeline) return;
    setErr("");
    setStatus("");
    setBusy(true);
    try {
      if (autoPipeline.stage === "fetch") {
        const st = await api.geminiFetchStop();
        setGeminiFetch(st);
        setStatus(st.message || "已请求停止正文抓取");
      } else {
        const st = await api.digestStop();
        setDigestStatus(st);
        setStatus(st.message || "已请求停止摘要生成");
      }
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setAutoPipeline(null);
      setBusy(false);
    }
  }

  async function bulkCopySelectedToLibrary() {
    const items = bulkOrder.map((k) => bulkMap[k]).filter(Boolean) as BulkPick[];
    if (items.length === 0) {
      setErr("尚未勾选任何结果（可在结果列表左侧勾选）。");
      setStatus("");
      return;
    }
    const targetId = bulkToLibraryId;
    if (!targetId) {
      setErr("请选择要复制到的目标库。");
      setStatus("");
      return;
    }
    const targetName = boot?.libraries.find((l) => l.id === targetId)?.name ?? "";

    setErr("");
    setStatus("");
    setBusy(true);
    try {
      const accounts = Array.from(new Set(items.map((it) => (it.account || "").trim()).filter(Boolean)));
      const account = accounts.length === 1 ? accounts[0] : "";

      const fileName = `bulk-copy.${safeFilePart(targetName || "library")}.${nowStampLocal()}.json`;
      const out = {
        kind: "gemini-public-links",
        version: 2,
        account,
        scraped_at: new Date().toISOString(),
        items: items.map((it) => {
          const title = (it.title || "").trim();
          const url = (it.url || "").trim();
          const created = (it.createdText || "").trim();
          return {
            account: (it.account || "").trim(),
            title,
            url,
            created_text: it.createdText || "",
            scraped_at: it.scrapedAt || "",
            raw_text: created ? `${title} ${url} Opens in a new window ${created}` : `${title} ${url} Opens in a new window`,
            notes: it.notes || "",
            tags: it.tags || "",
            favorite: !!it.favorite,
          };
        }),
      };

      const r = await api.importData(targetId, fileName, JSON.stringify(out, null, 2));
      setStatus(`已复制到库「${targetName || targetId}」：新增 ${r.imported}，更新 ${r.updated}，跳过 ${r.skipped}`);
      appendOpsLog({
        ts: new Date().toISOString(),
        action: "bulk_copy_to_library",
        count: items.length,
        libraryId: targetId,
        libraryName: targetName || targetId,
        fileName,
        ok: true,
      });
    } catch (e) {
      const msg = asErrorMessage(e);
      setErr(msg);
      appendOpsLog({
        ts: new Date().toISOString(),
        action: "bulk_copy_to_library",
        count: items.length,
        libraryId: targetId,
        libraryName: targetName || targetId,
        ok: false,
        error: msg,
      });
    } finally {
      setBusy(false);
    }
  }

  async function createLibrary() {
    setErr("");
    setStatus("");
    const name = newLibraryName.trim();
    if (!name) {
      setErr("库名不能为空");
      return;
    }
    setBusy(true);
    try {
      const created = await api.libraryCreate(name);
      setNewLibraryName("");
      await refreshBootstrap();
      setSelectedLibraryIds([created.id]);
      setImportLibraryId(created.id);
      setStatus(`已创建库：${created.name}`);
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function setDefaultLibrary(id: string) {
    setErr("");
    setStatus("");
    setBusy(true);
    try {
      await api.librarySetDefault(id);
      await refreshBootstrap();
      setStatus("已设为默认库");
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function deleteLibrary(id: string, hardDelete: boolean) {
    setErr("");
    setStatus("");
    setBusy(true);
    try {
      await api.libraryDelete(id, hardDelete);
      await refreshBootstrap();
      setStatus(hardDelete ? "已永久删除" : "已放入回收站");
      setSelectedLibraryIds((prev) => prev.filter((x) => x !== id));
      setSelected(null);
      setDetailEditing(false);
      setHits([]);
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function downloadTextFile(fileName: string, content: string, mime: string) {
    try {
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      throw e;
    }
  }

  async function exportLibraryJson(l: LibraryInfo) {
    setErr("");
    setStatus("");
    setBusy(true);
    try {
      const r = await api.exportLibrary(l.id);
      downloadTextFile(r.fileName, r.content, "application/json;charset=utf-8");
      setStatus(`已导出：${r.fileName}（${r.count} 条）`);
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function toggleLibrary(id: string) {
    setSelectedLibraryIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      return [...prev, id];
    });
  }

  function selectAllLibraries() {
    if (!boot) return;
    setSelectedLibraryIds(boot.libraries.map((l) => l.id));
  }

  function selectDefaultOnly() {
    if (boot?.defaultLibraryId) setSelectedLibraryIds([boot.defaultLibraryId]);
  }

  function toggleLibraryManagement() {
    setLibraryManagementOpen((previous) => {
      const next = !previous;
      try {
        localStorage.setItem("zys_library_management_open_v1", next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  }

  async function runSearch() {
    setErr("");
    setStatus("");
    setBusy(true);
    try {
      const req = {
        query,
        libraryIds: selectedLibraryIds,
        limit: advPrefs.searchLimit || 200,
        favoriteOnly,
        keywordEngine: advPrefs.enableTantivyKeywordEngine || advPrefs.enableMeilisearchKeywordEngine ? keywordEngine : "fts",
        keywordTokenizer,
      };
      const res = searchMode === "vector" ? await api.vectorSearch(req) : await api.search(req);
      setHits(res);
      setSelected(null);
      setCompactPane("content");
      setStatus(`命中 ${res.length} 条`);
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function rebuildVectorIndexForSelectedLibraries() {
    setErr("");
    setStatus("");
    if (!boot || selectedLibraryIds.length === 0) {
      setErr("请先选择至少一个库");
      return;
    }
    setBusy(true);
    try {
      let total = 0;
      for (const id of selectedLibraryIds) {
        const r = await api.vectorIndexRebuild(id);
        total += r.indexed;
        setStatus(`正在重建语义索引…（${r.libraryId}：${r.indexed} 条）`);
      }
      setStatus(`已重建语义索引：共 ${total} 条`);
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function rebuildTantivyIndexForSelectedLibraries() {
    setErr("");
    setStatus("");
    if (!boot || selectedLibraryIds.length === 0) {
      setErr("请先选择至少一个库");
      return;
    }
    if (!boot.capabilities?.tantivy) {
      setErr("当前版本未启用 Tantivy（需要后端编译 features=tantivy）");
      return;
    }
    setBusy(true);
    try {
      let total = 0;
      for (const id of selectedLibraryIds) {
        const r = await api.tantivyIndexRebuild(id, keywordTokenizer || "jieba");
        total += r.docCount || 0;
        setStatus(`正在构建关键词索引…（${r.libraryId}：${r.docCount} 条）`);
      }
      setStatus(`已构建关键词索引：共 ${total} 条`);
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function rebuildMeiliIndexForSelectedLibraries() {
    setErr("");
    setStatus("");
    if (!boot || selectedLibraryIds.length === 0) {
      setErr("请先选择至少一个库");
      return;
    }
    setBusy(true);
    try {
      let total = 0;
      for (const id of selectedLibraryIds) {
        const r = await api.meiliIndexRebuild(id);
        total += r.docCount || 0;
        setStatus(`正在构建 Meilisearch 索引…（${r.libraryId}：${r.docCount} 条）`);
      }
      setStatus(`已构建 Meilisearch 索引：共 ${total} 条`);
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  // If selected items re-appear in a later search, refresh their snapshot (notes/tags/favorite etc.)
  useEffect(() => {
    if (hits.length === 0) return;
    setBulkMap((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const h of hits) {
        const k = hitKey(h);
        const cur = next[k];
        if (!cur) continue;
        if (
          cur.url !== h.url ||
          cur.title !== h.title ||
          cur.libraryId !== h.libraryId ||
          cur.libraryName !== h.libraryName ||
          cur.account !== h.account ||
          cur.createdText !== h.createdText ||
          cur.scrapedAt !== h.scrapedAt ||
          cur.notes !== h.notes ||
          cur.tags !== h.tags ||
          cur.favorite !== h.favorite ||
          cur.bodyStatus !== h.bodyStatus ||
          cur.bodyFetchedAt !== h.bodyFetchedAt ||
          cur.bodyError !== h.bodyError ||
          cur.digestStatus !== h.digestStatus ||
          cur.digestFetchedAt !== h.digestFetchedAt ||
          cur.digestError !== h.digestError
        ) {
          next[k] = {
            key: k,
            id: h.id,
            url: h.url,
            title: h.title,
            libraryId: h.libraryId,
            libraryName: h.libraryName,
            account: h.account,
            createdText: h.createdText,
            scrapedAt: h.scrapedAt,
            notes: h.notes,
            tags: h.tags,
            favorite: h.favorite,
            bodyStatus: h.bodyStatus,
            bodyFetchedAt: h.bodyFetchedAt,
            bodyError: h.bodyError,
            digestStatus: h.digestStatus,
            digestFetchedAt: h.digestFetchedAt,
            digestError: h.digestError,
          };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [hits]);

  async function doImport() {
    setErr("");
    setStatus("");
    setLastImport(null);
    if (!importLibraryId) {
      setErr("请选择要导入的库");
      return;
    }
    if (!importFiles || importFiles.length === 0) {
      setErr("请选择 JSON/CSV 文件（可多选）");
      return;
    }
    setBusy(true);
    try {
      const results: ImportResult[] = [];
      let totalImported = 0;
      let totalUpdated = 0;
      let totalSkipped = 0;

      // Import sequentially to keep UI predictable.
      for (const f of importFiles) {
        const content = await f.text();
        const r = await api.importData(importLibraryId, f.name, content);
        results.push(r);
        totalImported += r.imported;
        totalUpdated += r.updated;
        totalSkipped += r.skipped;
      }

      setLastImport(results);
      setStatus(`导入完成：文件 ${results.length} 个，新增 ${totalImported}，更新 ${totalUpdated}，跳过 ${totalSkipped}`);
      await refreshBootstrap();
    } catch (e) {
      setErr(asErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function updateSelected(next: Partial<Pick<SearchHit, "notes" | "tags" | "favorite">>) {
    if (!selected) return false;
    const cur = selected;
    const merged: SearchHit = { ...cur, ...next };
    setSelected(merged);
    setHits((prev) => prev.map((h) => (h.libraryId === cur.libraryId && h.id === cur.id ? merged : h)));
    setStatus("");
    setErr("");
    try {
      await api.linkUpdate({
        libraryId: cur.libraryId,
        id: cur.id,
        notes: next.notes,
        tags: next.tags,
        favorite: typeof next.favorite === "boolean" ? next.favorite : undefined,
      });
      setStatus("已保存");
      return true;
    } catch (e) {
      setErr(asErrorMessage(e));
      return false;
    }
  }

  function selectSearchHit(hit: SearchHit) {
    setSelected(hit);
    setDetailEditing(false);
    setDetailDraft(null);
  }

  function toggleSelectedTag(tag: string) {
    if (!selected || !detailDraft) return;
    const tags = splitTags(detailDraft.tags || "");
    const next = tags.includes(tag) ? tags.filter((item) => item !== tag) : [...tags, tag];
    setDetailDraft({ ...detailDraft, tags: joinTags(next) });
  }

  function addSelectedTag() {
    if (!selected || !detailDraft) return;
    const tag = newTag.trim();
    if (!tag) return;
    const tags = splitTags(detailDraft.tags || "");
    if (!tags.includes(tag)) setDetailDraft({ ...detailDraft, tags: joinTags([...tags, tag]) });
    setNewTag("");
  }

  async function saveDetailEdits() {
    if (!selected || !detailDraft) return;
    const saved = await updateSelected({ tags: detailDraft.tags, notes: detailDraft.notes });
    if (saved) {
      setDetailEditing(false);
      setDetailDraft(null);
    }
  }

  useEffect(() => {
    if (!confirm) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (!busy) setConfirm(null);
        return;
      }
      if (e.key !== "Enter") return;
      if (busy) return;

      if (confirm.kind === "simple") {
        e.preventDefault();
        const action = confirm.action;
        setConfirm(null);
        void action();
        return;
      }

      if (confirm.kind === "libraryDelete") {
        e.preventDefault();
        const id = confirm.library.id;
        const hard = confirm.enterToHardDelete;
        setConfirm(null);
        void deleteLibrary(id, hard);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirm, busy]);

  useEffect(() => {
    if (!libMenu) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!busy) setLibMenu(null);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [libMenu, busy]);

  useEffect(() => {
    if (!libMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      if (libMenuRef.current && libMenuRef.current.contains(t)) return;
      // Clicking the trigger should not close the menu before onClick runs.
      if (t.closest('[data-lib-menu-trigger="1"]')) return;
      if (!busy) setLibMenu(null);
    };
    document.addEventListener("mousedown", onPointerDown, true);
    return () => document.removeEventListener("mousedown", onPointerDown, true);
  }, [libMenu, busy]);

  async function openDigestMonitorModal() {
    setDigestMonitorOpen(true);
    try {
      const snap = await api.digestMonitorStatus();
      setDigestMonitor(snap);
    } catch {
      // ignore
    }
  }

  async function openDetailWindow(hit: SearchHit) {
    try {
      localStorage.setItem(DETAIL_PAYLOAD_KEY, JSON.stringify(hit));
    } catch {
      // ignore
    }

    const label = "detail";
    const existing = await WebviewWindow.getByLabel(label);
    if (existing) {
      try {
        await existing.show();
        await existing.setFocus();
        await existing.emit("zys:detail", hit);
      } catch {
        // ignore
      }
      return;
    }

    const url = new URL(window.location.href);
    url.searchParams.set("view", "detail");
    url.searchParams.set("ts", String(Date.now()));

    const win = new WebviewWindow(label, {
      url: url.toString(),
      title: "Gemini 记录详情",
      width: 860,
      height: 720,
    });
    win.once("tauri://created", async () => {
      try {
        await win.emit("zys:detail", hit);
      } catch {
        // ignore
      }
    });
    win.once("tauri://error", (e) => setErr(`打开详情窗口失败：${asErrorMessage(e)}`));
  }

  async function openConversationDefault(hit: SearchHit) {
    if (!hit.url) return;
    setErr("");
    setStatus("");
    try {
      // Always re-read to stay consistent with other windows.
      const prefs = loadOpenPrefs();
      setOpenPrefs(prefs);

      if (prefs.mode === "external") {
        await openExternal(hit.url, prefs);
        setStatus(`已打开：${openPrefsSummary(prefs)}`);
        return;
      }

      await openInternalViewer({ url: hit.url, title: hit.title, libraryId: hit.libraryId, rowId: hit.id });
      setStatus(`已打开：${openPrefsSummary(prefs)}`);
    } catch (e) {
      setErr(asErrorMessage(e));
    }
  }

  async function detachConversation(hit: SearchHit) {
    if (!hit.url) return;
    setErr("");
    setStatus("");
    try {
      await openInternalViewer({ url: hit.url, title: hit.title, libraryId: hit.libraryId, rowId: hit.id }, { forceNewWindow: true });
      setStatus("已分离为新窗口");
    } catch (e) {
      setErr(asErrorMessage(e));
    }
  }

  async function openTrashWindow() {
    const label = "trash";
    const existing = await WebviewWindow.getByLabel(label);
    if (existing) {
      try {
        await existing.show();
        await existing.setFocus();
      } catch {
        // ignore
      }
      return;
    }

    const url = new URL(window.location.href);
    url.searchParams.set("view", "trash");
    url.searchParams.set("ts", String(Date.now()));
    const win = new WebviewWindow(label, {
      url: url.toString(),
      title: "回收站",
      width: 880,
      height: 720,
    });
    win.once("tauri://error", (e) => setErr(`打开回收站窗口失败：${asErrorMessage(e)}`));
  }

  async function openBulkSettingsWindow() {
    const label = "bulk_settings";
    const existing = await WebviewWindow.getByLabel(label);
    if (existing) {
      try {
        await existing.show();
        await existing.setFocus();
      } catch {
        // ignore
      }
      return;
    }

    const url = new URL(window.location.href);
    url.searchParams.set("view", "bulk_settings");
    url.searchParams.set("ts", String(Date.now()));
    const win2 = new WebviewWindow(label, {
      url: url.toString(),
      title: "批量设置",
      width: 980,
      height: 820,
    });
    win2.once("tauri://error", (e) => setErr(`打开批量设置窗口失败：${asErrorMessage(e)}`));
  }

  function fitWorkspaceLayout(value: WorkspaceLayout, lockedColumn: LockedWorkspaceColumn = lockedWorkspaceColumn): WorkspaceLayout {
    const workspaceWidth = workspaceRef.current?.clientWidth || mainContentWidth;
    const available = Math.max(800, workspaceWidth - 44);
    const normalized = normalizeWorkspaceLayout(value);
    let libraryWidth = normalized.libraryWidth;
    let resultsWidth = normalized.resultsWidth;
    let overflow = libraryWidth + resultsWidth + WORKSPACE_LIMITS.detailMin - available;
    const order: Array<"library" | "results"> =
      lockedColumn === "library" ? ["results", "library"] : lockedColumn === "results" ? ["library", "results"] : ["results", "library"];
    for (const kind of order) {
      if (overflow <= 0) break;
      if (kind === "library") {
        const reduction = Math.min(overflow, libraryWidth - WORKSPACE_LIMITS.libraryMin);
        libraryWidth -= reduction;
        overflow -= reduction;
      } else {
        const reduction = Math.min(overflow, resultsWidth - WORKSPACE_LIMITS.resultsMin);
        resultsWidth -= reduction;
        overflow -= reduction;
      }
    }
    return { libraryWidth: Math.round(libraryWidth), resultsWidth: Math.round(resultsWidth) };
  }

  function setActiveWorkspacePreset(id: string | null) {
    setActiveLayoutPresetId(id);
    saveActiveWorkspacePresetId(id);
  }

  function commitWorkspaceLayout(value: WorkspaceLayout, dirty = true) {
    const next = fitWorkspaceLayout(value);
    setLayoutPrefs(next);
    setLayoutDirty(dirty);
    saveWorkspaceLayout(next);
    return next;
  }

  function applyWorkspacePreset(id: string) {
    const preset = layoutPresets.find((item) => item.id === id);
    if (!preset) return;
    setActiveWorkspacePreset(id);
    commitWorkspaceLayout(preset, false);
  }

  function updateWorkspacePreset(value: WorkspaceLayoutPreset) {
    const current = layoutPresets.find((item) => item.id === value.id);
    if (!current) return;
    const normalized = normalizeWorkspaceLayout(value);
    const updated: WorkspaceLayoutPreset = {
      ...current,
      ...normalized,
      name: value.name.trim().slice(0, 24) || "未命名预设",
    };
    const next = layoutPresets.map((item) => (item.id === updated.id ? updated : item));
    setLayoutPresets(next);
    saveWorkspacePresets(next);
    if (activeLayoutPresetId === updated.id) commitWorkspaceLayout(updated, false);
  }

  function addWorkspacePreset() {
    const id = createWorkspacePresetId();
    const preset: WorkspaceLayoutPreset = {
      id,
      name: `新布局 ${layoutPresets.filter((item) => !item.builtIn).length + 1}`,
      builtIn: false,
      ...layoutPrefs,
    };
    const next = [...layoutPresets, preset];
    setLayoutPresets(next);
    saveWorkspacePresets(next);
    setActiveWorkspacePreset(id);
    setLayoutDirty(false);
    return id;
  }

  function deleteWorkspacePreset(id: string) {
    const preset = layoutPresets.find((item) => item.id === id);
    if (!preset || preset.builtIn) return;
    const next = layoutPresets.filter((item) => item.id !== id);
    setLayoutPresets(next);
    saveWorkspacePresets(next);
    if (activeLayoutPresetId === id) {
      setActiveWorkspacePreset(null);
      setLayoutDirty(true);
    }
  }

  function saveCurrentWorkspaceLayoutToPreset(id: string) {
    const preset = layoutPresets.find((item) => item.id === id);
    if (!preset) return;
    updateWorkspacePreset({ ...preset, ...layoutPrefs });
    setActiveWorkspacePreset(id);
    setLayoutDirty(false);
  }

  function resetWorkspacePresets() {
    const activeCustom = layoutPresets.find((item) => item.id === activeLayoutPresetId && !item.builtIn);
    const next = [...cloneDefaultPresets(), ...layoutPresets.filter((item) => !item.builtIn)];
    setLayoutPresets(next);
    saveWorkspacePresets(next);
    if (!activeCustom) {
      const preset = next.find((item) => item.id === activeLayoutPresetId) ?? next[0];
      setActiveWorkspacePreset(preset.id);
      commitWorkspaceLayout(preset, false);
    }
  }

  function enterLayoutMode() {
    if (!canAdjustLayout) {
      setStatus("当前窗口较窄，请先增大窗口宽度");
      return;
    }
    commitWorkspaceLayout(layoutPrefs, layoutDirty);
    setPage("search");
    setLayoutMode(true);
  }

  function resetWorkspaceLayout() {
    setActiveWorkspacePreset("balanced");
    commitWorkspaceLayout(DEFAULT_WORKSPACE_LAYOUT, false);
  }

  function adjustWorkspaceColumn(kind: "library" | "results", delta: number) {
    const next = fitWorkspaceLayout({
      ...layoutPrefs,
      [kind === "library" ? "libraryWidth" : "resultsWidth"]:
        layoutPrefs[kind === "library" ? "libraryWidth" : "resultsWidth"] + delta,
    });
    commitWorkspaceLayout(next, true);
  }

  function onWorkspaceSeparatorKeyDown(kind: "library" | "results", event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    adjustWorkspaceColumn(kind, event.key === "ArrowLeft" ? -10 : 10);
  }

  function beginWorkspaceResize(kind: "library" | "results", event: ReactPointerEvent<HTMLDivElement>) {
    if (!layoutMode || !canAdjustLayout) return;
    event.preventDefault();
    setResizingWorkspaceColumn(kind);
    const startX = event.clientX;
    const start = fitWorkspaceLayout(layoutPrefs);
    let latest = start;
    const onMove = (moveEvent: PointerEvent) => {
      const delta = moveEvent.clientX - startX;
      latest = fitWorkspaceLayout({
        ...start,
        [kind === "library" ? "libraryWidth" : "resultsWidth"]:
          start[kind === "library" ? "libraryWidth" : "resultsWidth"] + delta,
      });
      setLayoutPrefs(latest);
      setLayoutDirty(true);
    };
    const onUp = () => {
      saveWorkspaceLayout(latest);
      setResizingWorkspaceColumn(null);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
    window.addEventListener("pointercancel", onUp, { once: true });
  }

  useEffect(() => {
    if (responsiveTier !== "wide" || mainContentWidth <= 0) return;
    const preset = !layoutDirty && activeLayoutPresetId ? layoutPresets.find((item) => item.id === activeLayoutPresetId) : null;
    const source = preset ?? layoutPrefs;
    const next = fitWorkspaceLayout(source);
    if (next.libraryWidth === layoutPrefs.libraryWidth && next.resultsWidth === layoutPrefs.resultsWidth) return;
    setLayoutPrefs(next);
    saveWorkspaceLayout(next);
  }, [activeLayoutPresetId, layoutDirty, layoutPresets, mainContentWidth, responsiveTier, lockedWorkspaceColumn]);

  const navItems = useMemo(() => {
    const items = [
      {
        id: "search",
        label: "搜索",
        icon: <IconSearch />,
        active: page === "search",
        onClick: () => {
          setPage("search");
          setTimeout(() => {
            const el = document.getElementById("global-search");
            (el as HTMLInputElement | null)?.focus();
          }, 0);
        },
      },
      {
        id: "import",
        label: "导入",
        icon: <IconImport />,
        active: page === "import",
        onClick: () => {
          setPage("import");
          setTimeout(() => {
            const el = document.getElementById("import-panel");
            el?.scrollIntoView({ behavior: "smooth", block: "start" });
          }, 0);
        },
      },
      {
        id: "assistant",
        label: "AI",
        icon: <IconBot />,
        active: page === "assistant",
        onClick: () => setPage("assistant"),
      },
      {
        id: "trash",
        label: "回收站",
        icon: <IconTrash />,
        badge: boot?.trash?.length ? String(boot.trash.length) : undefined,
        onClick: () => openTrashWindow(),
      },
      {
        id: "vector",
        label: "向量",
        icon: <IconCube />,
        active: page === "vector",
        onClick: () => setPage("vector"),
      },
      {
        id: "network",
        label: "网络",
        icon: <IconNetwork />,
        active: page === "network",
        onClick: () => setPage("network"),
      },
      {
        id: "universe",
        label: "星云",
        icon: <IconNebula />,
        active: page === "universe",
        onClick: () => setPage("universe"),
      },
      {
        id: "license",
        label: "授权",
        icon: <IconKey />,
        active: page === "license",
        onClick: () => setPage("license"),
      },
      {
        id: "my",
        label: "我的",
        icon: <IconUser />,
        active: page === "my",
        onClick: () => {
          setMySection("home");
          setPage("my");
        },
      },
    ];
    return items;
  }, [boot?.trash?.length, page]);

  const isSearchImport = page === "search" || page === "import";
  const workspaceStyle = {
    "--workspace-library-width": `${layoutPrefs.libraryWidth}px`,
    "--workspace-results-width": `${layoutPrefs.resultsWidth}px`,
  } as CSSProperties;

  return (
    <div className="shell">
      <NavRail items={navItems} />

      <div className="shell-main" ref={shellMainRef}>
        <div style={{ display: isSearchImport ? "flex" : "none", flexDirection: "column", flex: 1, minHeight: 0 }}>
        <header className={`topbar ${layoutMode ? "topbar-layout-mode" : ""}`}>
          <div className="topbar-title">{page === "import" ? "Gemini 链接库（导入）" : "Gemini 链接库（搜索）"}</div>
          {page === "search" ? (
            <div className="topbar-search">
              <select
                value={searchMode}
                disabled={busy}
                onChange={(e) => {
                  const next = e.currentTarget.value as SearchMode;
                  setSearchMode(next);
                }}
                title="搜索模式"
              >
                <option value="fts">关键词</option>
                <option value="vector">语义</option>
              </select>
              {(() => {
                const showTantivy = !!(advPrefs.enableTantivyKeywordEngine && boot?.capabilities?.tantivy);
                const showMeili = !!advPrefs.enableMeilisearchKeywordEngine;
                const show = searchMode === "fts" && (showTantivy || showMeili);
                if (!show) return null;
                return (
                  <>
                    <select
                      value={keywordEngine}
                      disabled={busy || !boot}
                      onChange={(e) => setKeywordEngine(e.currentTarget.value as KeywordEngine)}
                      title="关键词引擎"
                    >
                      <option value="fts">FTS</option>
                      {showTantivy ? <option value="tantivy">增强（Tantivy）</option> : null}
                      {showMeili ? <option value="meili">增强（Meilisearch）</option> : null}
                    </select>
                    {keywordEngine === "tantivy" ? (
                      <>
                        <select
                          value={keywordTokenizer}
                          disabled={busy}
                          onChange={(e) => setKeywordTokenizer(e.currentTarget.value)}
                          title="Tantivy 分词器"
                        >
                          <option value="jieba">jieba</option>
                          {boot?.capabilities?.tantivyLindera ? <option value="lindera">lindera（cc-cedict）</option> : null}
                        </select>
                        <button
                          className="btn-secondary"
                          disabled={!boot || busy || selectedLibraryIds.length === 0}
                          onClick={rebuildTantivyIndexForSelectedLibraries}
                        >
                          构建索引
                        </button>
                      </>
                    ) : null}
                    {keywordEngine === "meili" ? (
                      <button
                        className="btn-secondary"
                        disabled={!boot || busy || selectedLibraryIds.length === 0}
                        onClick={rebuildMeiliIndexForSelectedLibraries}
                        title="构建 Meilisearch 索引（首次会自动下载/启动服务；索引较大）"
                      >
                        构建索引
                      </button>
                    ) : null}
                  </>
                );
              })()}
              <input
                id="global-search"
                value={query}
                onChange={(e) => setQuery(e.currentTarget.value)}
                placeholder={
                  searchMode === "vector"
                    ? "语义检索：优先摘要（<=1000字），否则 标题/标签/备注"
                    : "搜索标题 / 备注 / 标签（支持前缀匹配）"
                }
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && canSearch) runSearch();
                }}
              />
              <label className="toggle">
                <input type="checkbox" checked={favoriteOnly} onChange={(e) => setFavoriteOnly(e.currentTarget.checked)} />
                仅收藏
              </label>
              {searchMode === "vector" ? (
                <button
                  className="btn-secondary"
                  disabled={!boot || busy || selectedLibraryIds.length === 0}
                  onClick={rebuildVectorIndexForSelectedLibraries}
                >
                  重建索引
                </button>
              ) : null}
              <button disabled={!canSearch} onClick={runSearch}>
                搜索
              </button>
              {layoutMode ? (
                <div className="layout-mode-controls">
                  <select
                    aria-label="布局预设"
                    value={layoutDirty ? "__current__" : activeLayoutPresetId || "__current__"}
                    onChange={(event) => event.currentTarget.value !== "__current__" && applyWorkspacePreset(event.currentTarget.value)}
                  >
                    {layoutDirty ? <option value="__current__">当前调整（未保存）</option> : null}
                    {layoutPresets.map((preset) => <option key={preset.id} value={preset.id}>{preset.name}</option>)}
                  </select>
                  <select aria-label="锁定布局栏" value={lockedWorkspaceColumn || "none"} onChange={(event) => setLockedWorkspaceColumn(event.currentTarget.value === "none" ? null : event.currentTarget.value as LockedWorkspaceColumn)}>
                    <option value="none">不锁定</option>
                    <option value="library">锁定库栏</option>
                    <option value="results">锁定结果栏</option>
                  </select>
                  <span className="pill"><IconLayoutColumns size={14} />布局调整中</span>
                  <button className="btn-secondary" type="button" onClick={resetWorkspaceLayout} title="恢复默认列宽">
                    <IconRefresh size={16} />
                  </button>
                  <button type="button" onClick={() => setLayoutMode(false)}>完成</button>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="topbar-search">
              <div className="small">选择库 + 选择 JSON/CSV 文件，然后点击“导入到库”。</div>
              <button className="btn-secondary" onClick={() => setPage("search")} disabled={busy}>
                去搜索
              </button>
            </div>
          )}
        </header>

        <div
          ref={workspaceRef}
          style={workspaceStyle}
          className={`workspace workspace-tier-${responsiveTier} workspace-compact-pane-${compactPane} ${page === "search" ? "workspace-search" : ""} ${page === "import" ? "workspace-import" : ""} ${page === "search" && selected ? "workspace-detail-open" : ""} ${page === "search" && layoutMode ? "workspace-layout-editing" : ""}`}
        >
          {(page === "search" || page === "import") ? (
            <div className="compact-pane-switcher" role="tablist" aria-label="窄窗口工作区">
              <button type="button" className={compactPane === "libraries" ? "compact-pane-active" : "btn-secondary"} onClick={() => setCompactPane("libraries")}>
                {page === "search" ? "库" : "导入"}
              </button>
              <button type="button" className={compactPane === "content" ? "compact-pane-active" : "btn-secondary"} onClick={() => setCompactPane("content")}>
                {page === "search" ? "结果" : "说明"}
              </button>
            </div>
          ) : null}
          {/* Column 1: libraries + import */}
          <section className="col col-left">
            <div className="panel">
              <div className="library-panel-header">
                <div className="panel-title">库选择</div>
                <button
                  className="btn-secondary"
                  type="button"
                  aria-expanded={libraryManagementOpen}
                  aria-label={libraryManagementOpen ? "收起库管理" : "展开库管理"}
                  onClick={toggleLibraryManagement}
                >
                  {libraryManagementOpen ? "收起管理" : "库管理"}
                </button>
              </div>
              <div className="small">默认库：{activeDefaultLibrary ? activeDefaultLibrary.name : "（未设置）"}</div>
              <div className="lib-actions">
                <button disabled={!boot || boot.libraries.length === 0} onClick={selectDefaultOnly}>
                  仅默认库
                </button>
                <button disabled={!boot || boot.libraries.length === 0} onClick={selectAllLibraries}>
                  全选
                </button>
              </div>

              {libraryManagementOpen ? (
                <div className="library-management-panel">
                  <div className="row">
                    <input
                      value={newLibraryName}
                      onChange={(e) => setNewLibraryName(e.currentTarget.value)}
                      placeholder="新库名（例如：全量库 / 开发常用）"
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                    />
                    <button disabled={!canCreate} onClick={createLibrary}>
                      创建
                    </button>
                  </div>
                  <div className="small" style={{ marginBottom: 6 }}>
                    库任务：对左侧勾选的库执行“缺失正文/缺失摘要”（不影响你当前搜索结果的勾选）。
                  </div>
                  <div className="row" style={{ marginBottom: 10, flexWrap: "wrap" }}>
                    <button
                      className="btn-secondary"
                      disabled={busy || selectedLibraryIds.length === 0 || !!geminiFetch?.running || !!autoPipeline}
                      onClick={() => void geminiFetchMissingBodiesForSelectedLibraries()}
                      title="对选中库抓取“缺失正文”（要求网络/代理可访问 gemini.google.com）"
                    >
                      抓缺失正文
                    </button>
                    <button
                      className="btn-secondary"
                      disabled={busy || selectedLibraryIds.length === 0 || !!digestStatus?.running || !!autoPipeline}
                      onClick={() => void digestMissingForSelectedLibraries()}
                      title="对选中库生成“缺失摘要”（要求先抓取正文）"
                    >
                      生缺失摘要
                    </button>
                    <button
                      className="btn-secondary"
                      disabled={busy || selectedLibraryIds.length === 0 || !!autoPipeline || !!geminiFetch?.running || !!digestStatus?.running}
                      onClick={() => void pipelineMissingForSelectedLibraries()}
                      title="对选中库：先抓取缺失正文，再生成缺失摘要"
                    >
                      一键处理
                    </button>
                    {autoPipeline ? (
                      <button className="btn-secondary" disabled={busy} onClick={() => void pipelineStopNow()} title="请求停止（会在当前任务结束后停止）">
                        停止
                      </button>
                    ) : geminiFetch?.running ? (
                      <button className="btn-secondary" disabled={busy} onClick={() => void geminiFetchStopNow()} title="请求停止（会在当前任务结束后停止）">
                        停止
                      </button>
                    ) : digestStatus?.running ? (
                      <button className="btn-secondary" disabled={busy} onClick={() => void digestStopNow()} title="请求停止（会在当前任务结束后停止）">
                        停止
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}

              <div className="lib-list">
                {boot?.libraries?.map((l) => (
                  <div key={l.id} className="lib-item">
                    <label className="lib-check">
                      <input type="checkbox" checked={selectedLibraryIds.includes(l.id)} onChange={() => toggleLibrary(l.id)} />
                      <span className="lib-name">{l.name}</span>
                    </label>
                    {libraryManagementOpen ? <div className="lib-buttons">
                      <button className="btn-secondary" disabled={busy} onClick={() => void exportLibraryJson(l)} title="导出该库为 JSON（可导入到其它设备）">
                        导出
                      </button>
                      <button
                        className="btn-secondary"
                        data-lib-menu-trigger="1"
                        disabled={busy}
                        onClick={(e) => {
                          e.stopPropagation();
                          const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                          const w = 180;
                          const x = Math.min(Math.max(8, rect.right - w), window.innerWidth - w - 8);
                          const y = Math.min(rect.bottom + 6, window.innerHeight - 8);
                          setLibMenu((prev) => {
                            if (prev?.lib.id === l.id) return null;
                            return { lib: l, x, y };
                          });
                        }}
                        title="更多操作"
                      >
                        ⋯
                      </button>
                      <button
                        className="lib-delete"
                        disabled={busy}
                        onClick={() => setConfirm({ kind: "libraryDelete", library: l, enterToHardDelete: false })}
                        title="删除：默认进回收站（可还原）"
                      >
                        删除
                      </button>
                    </div> : null}
                  </div>
                ))}
                {!boot || boot.libraries.length === 0 ? <div className="empty">还没有库。先创建一个库，然后导入 JSON/CSV。</div> : null}
              </div>
            </div>

            {page === "import" ? (
              <div id="import-panel" className="panel">
                <div className="panel-title">导入</div>
                <div className="row">
                  <select value={importLibraryId} onChange={(e) => setImportLibraryId(e.currentTarget.value)} disabled={!boot || boot.libraries.length === 0}>
                    {(boot?.libraries ?? []).map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="row">
                  <input
                    type="file"
                    accept=".json,.csv"
                    multiple
                    onChange={(e) => setImportFiles(Array.from(e.currentTarget.files ?? []))}
                    disabled={!boot || boot.libraries.length === 0}
                  />
                </div>
                <div className="row">
                  <button disabled={!canImport} onClick={doImport}>
                    导入到库
                  </button>
                </div>
                {lastImport ? (
                  <div className="small">
                    {lastImport.map((r) => (
                      <div key={r.fileName}>
                        {r.fileName}：新增 {r.imported}，更新 {r.updated}，跳过 {r.skipped}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>

          {page === "search" && layoutMode ? (
            <div
              className={`workspace-resizer ${resizingWorkspaceColumn === "library" ? "workspace-resizer-active" : ""}`}
              role="separator"
              aria-label="调整库区域宽度"
              aria-orientation="vertical"
              aria-valuemin={WORKSPACE_LIMITS.libraryMin}
              aria-valuemax={WORKSPACE_LIMITS.libraryMax}
              aria-valuenow={layoutPrefs.libraryWidth}
              tabIndex={0}
              title="拖动调整库区域宽度，双击恢复默认"
              onPointerDown={(event) => beginWorkspaceResize("library", event)}
              onKeyDown={(event) => onWorkspaceSeparatorKeyDown("library", event)}
              onDoubleClick={() => commitWorkspaceLayout({ ...layoutPrefs, libraryWidth: DEFAULT_WORKSPACE_LAYOUT.libraryWidth })}
            >
              <span className="workspace-resizer-grip" />
              <span className="workspace-resizer-value">{layoutPrefs.libraryWidth}px</span>
            </div>
          ) : null}

          {page === "search" ? (
            <>
              {/* Column 2: results */}
              <section className="col col-middle">
                <div className="panel panel-fill">
                  <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
                    <div className="panel-title" style={{ marginBottom: 0 }}>
                      结果（{hits.length}）
                    </div>
                    <div className="row" style={{ gap: 8, marginBottom: 0 }}>
                      <button
                        className="btn-secondary"
                        disabled={busy}
                        onClick={() => void openDigestMonitorModal()}
                        title="摘要监控（Provider/错误/限流/自适应）"
                      >
                        <IconActivity size={16} />
                      </button>
                    </div>
                  </div>
                  {bulkOrder.length > 0 ? (
                    <div className="batch-action-bar" aria-label="批量操作">
                      <div className="batch-action-summary">已选 {bulkOrder.length} 条</div>
                      <select
                        value={bulkToLibraryId}
                        onChange={(e) => setBulkToLibraryId(e.currentTarget.value)}
                        disabled={!boot || boot.libraries.length === 0}
                        title="选择目标库（把已选中的对话复制进去）"
                      >
                        {(boot?.libraries ?? []).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                      </select>
                      <button disabled={busy || !bulkToLibraryId} onClick={() => void bulkCopySelectedToLibrary()}>复制到库</button>
                      <button className="btn-secondary" disabled={busy} onClick={() => void openBulkSettingsWindow()} title="批量设置（批量打开/批量导出/批量摘要）">
                        <IconSettings size={16} />
                      </button>
                      <button disabled={busy} onClick={() => void bulkOpenSelected()}>打开</button>
                      <button className="btn-secondary" disabled={busy} onClick={() => void bulkExportSelected()}>导出</button>
                      <button className="btn-secondary" disabled={busy || !!geminiFetch?.running} onClick={() => void geminiFetchSelectedBodies()} title="抓取已选中对话的正文">
                        抓取正文
                      </button>
                      <button className="btn-secondary" disabled={busy || !!digestStatus?.running} onClick={() => void digestSelected()} title="对已选中对话生成摘要">
                        生成摘要
                      </button>
                      <button className="btn-secondary" disabled={busy || !!autoPipeline || !!geminiFetch?.running || !!digestStatus?.running} onClick={() => void pipelineSelectedBodiesThenDigest()} title="先抓取缺失正文，再生成缺失摘要">
                        一键处理
                      </button>
                      {autoPipeline ? (
                        <button className="btn-secondary" disabled={busy} onClick={() => void pipelineStopNow()}>停止</button>
                      ) : geminiFetch?.running ? (
                        <button className="btn-secondary" disabled={busy} onClick={() => void geminiFetchStopNow()}>停止</button>
                      ) : digestStatus?.running ? (
                        <button className="btn-secondary" disabled={busy} onClick={() => void digestStopNow()}>停止</button>
                      ) : null}
                      <button className="btn-secondary batch-clear" disabled={busy} onClick={clearBulkPick}>清空</button>
                    </div>
                  ) : null}
                  {bulkOrder.length > 0 ? (
                    <div className="small batch-action-help">
                      打开：{bulkOpenPrefsSummary(bulkOpenPrefs)}；导出：文件标识={bulkExportLabelSummary(bulkExportPrefs)}；摘要：{digestPrefsSummary(digestPrefs)}
                    </div>
                  ) : null}
                  <div className="results results-fill">
                    {hits.map((h) => {
                      const raw = h.title || "(无标题)";
                      const t = truncateText(raw, RESULT_TITLE_MAX);
                      const active = selected?.libraryId === h.libraryId && selected?.id === h.id;
                      const k = hitKey(h);
                      const checked = !!bulkMap[k];
                      return (
                        <div key={`${h.libraryId}:${h.id}`} className={`hit ${active ? "hit-active" : ""}`} onClick={() => selectSearchHit(h)}>
                          <div className="hit-title">
                            <input
                              className="hit-check"
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleBulkPick(h)}
                              onClick={(e) => e.stopPropagation()}
                              title={checked ? "取消选中（用于批量打开/导出）" : "选中（用于批量打开/导出）"}
                            />
                            <span className="truncate">{t.text}</span>
                            {t.truncated ? (
                              <button
                                className="linkbtn"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openDetailWindow(h);
                                }}
                                title={`标题长度 ${charLen(raw)}，点击在新窗口查看完整内容`}
                              >
                                展开
                              </button>
                            ) : null}
                          </div>
                          <div className="hit-meta">
                            <span className="pill">{h.libraryName}</span>
                            {h.account ? <span className="pill">{h.account}</span> : null}
                            {h.bodyStatus === "ok" && h.bodyFetchedAt ? <span className="pill">正文✓</span> : null}
                            {h.bodyStatus === "error" ? <span className="pill pill-warn">正文×</span> : null}
                            {h.digestStatus === "ok" && h.digestFetchedAt ? <span className="pill">摘要✓</span> : null}
                            {h.digestStatus === "error" ? <span className="pill pill-warn">摘要×</span> : null}
                            {h.favorite ? <span className="pill pill-star">★</span> : null}
                          </div>
                        </div>
                      );
                    })}
                    {hits.length === 0 ? (
                      <TutorialEmptyState
                        tutorialId={(boot?.libraries.length ?? 0) === 0 ? "import" : "search"}
                        title={(boot?.libraries.length ?? 0) === 0 ? "先导入第一个链接库" : "开始搜索本地对话"}
                      />
                    ) : null}
                  </div>
                </div>
              </section>

              {layoutMode ? (
                <div
                  className={`workspace-resizer ${resizingWorkspaceColumn === "results" ? "workspace-resizer-active" : ""}`}
                  role="separator"
                  aria-label="调整结果区域宽度"
                  aria-orientation="vertical"
                  aria-valuemin={WORKSPACE_LIMITS.resultsMin}
                  aria-valuemax={WORKSPACE_LIMITS.resultsMax}
                  aria-valuenow={layoutPrefs.resultsWidth}
                  tabIndex={0}
                  title="拖动调整结果区域宽度，双击恢复默认"
                  onPointerDown={(event) => beginWorkspaceResize("results", event)}
                  onKeyDown={(event) => onWorkspaceSeparatorKeyDown("results", event)}
                  onDoubleClick={() => commitWorkspaceLayout({ ...layoutPrefs, resultsWidth: DEFAULT_WORKSPACE_LAYOUT.resultsWidth })}
                >
                  <span className="workspace-resizer-grip" />
                  <span className="workspace-resizer-value">{layoutPrefs.resultsWidth}px</span>
                </div>
              ) : null}

              {/* Column 3: detail */}
              <section className={`col col-right ${selected ? "col-right-open" : "col-right-empty"}`}>
                <div className="panel panel-fill">
                  <div className="detail-panel-header">
                    <div className="panel-title">详情</div>
                    <div className="detail-panel-actions">
                      {selected && !detailEditing ? <button className="btn-secondary" type="button" onClick={() => { setDetailEditing(true); setDetailDraft({ tags: selected.tags, notes: selected.notes }); }}>编辑</button> : null}
                      {selected && detailEditing ? (
                        <>
                          <button type="button" onClick={() => void saveDetailEdits()}>保存</button>
                          <button className="btn-secondary" type="button" onClick={() => { setDetailEditing(false); setDetailDraft(null); setNewTag(""); }}>取消</button>
                        </>
                      ) : null}
                      <button className="detail-close btn-secondary" type="button" onClick={() => { setSelected(null); setDetailEditing(false); }}>
                        <IconChevronLeft size={16} />
                        返回结果
                      </button>
                    </div>
                  </div>
                  {selected ? (
                    <div className="detail detail-fill">
                      <div className="detail-title">
                        {(() => {
                          const raw = selected.title || "(无标题)";
                          const t = truncateText(raw, DETAIL_TITLE_MAX);
                          return (
                            <>
                              <span className="truncate">{t.text}</span>
                              {t.truncated ? (
                                <button
                                  className="linkbtn"
                                  onClick={() => openDetailWindow(selected)}
                                  title={`标题长度 ${charLen(raw)}，点击在新窗口查看完整内容`}
                                >
                                  展开
                                </button>
                              ) : null}
                            </>
                          );
                        })()}
                      </div>
                      <div className="detail-meta">
                        <span className="pill">{selected.libraryName}</span>
                        {selected.account ? <span className="pill">{selected.account}</span> : null}
                        {selected.createdText ? <span className="pill">{selected.createdText}</span> : null}
                      </div>
                      <div className="detail-row detail-actions-row">
                    <button onClick={() => openConversationDefault(selected)} disabled={!selected.url} title={`默认打开：${openPrefsSummary(openPrefs)}`}>
                      打开
                    </button>
                    <button
                      className="btn-secondary"
                      onClick={() => void openInternalViewer({ url: selected.url, title: selected.title, libraryId: selected.libraryId, rowId: selected.id })}
                      disabled={!selected.url}
                      title="用内置阅读器打开（不受“默认打开方式”影响，可离线查看已抓取正文）"
                    >
                      阅读器
                    </button>
                    {openPrefs.mode === "internal" && openPrefs.internalReuse ? (
                      <button className="btn-secondary" onClick={() => detachConversation(selected)} title="把当前对话分离为一个独立窗口（不影响复用窗口）">
                        分离
                      </button>
                    ) : null}
                    <button className="btn-secondary" onClick={() => setOpenPrefsOpen(true)} title="设置默认打开方式（内置/外置）">
                      打开设置
                    </button>
                    <button
                      className="btn-secondary"
                      disabled={busy || !!geminiFetch?.running}
                      onClick={() => {
                        if (selected.bodyStatus === "ok" && selected.bodyFetchedAt) {
                          setConfirm({
                            kind: "simple",
                            title: "重新抓取正文？",
                            message: `该对话已有正文（${selected.bodyFetchedAt}）。\n重新抓取会覆盖旧正文（用于修复旧版本解析不完整的情况）。`,
                            confirmText: "重新抓取",
                            danger: true,
                            action: () => geminiFetchOne(selected, { force: true }),
                          });
                          return;
                        }
                        void geminiFetchOne(selected, { force: false });
                      }}
                      title="抓取当前对话的正文（用于向量检索/摘要/回看）"
                    >
                      抓取正文
                    </button>
                    <button
                      className="btn-secondary"
                      disabled={busy || !!digestStatus?.running || selected.bodyStatus !== "ok" || !selected.bodyFetchedAt}
                      onClick={() => {
                        if (selected.digestStatus === "ok" && selected.digestFetchedAt) {
                          setConfirm({
                            kind: "simple",
                            title: "重新生成摘要？",
                            message: `该对话已有摘要（${selected.digestFetchedAt}）。\n重新生成会覆盖旧摘要。`,
                            confirmText: "重新生成",
                            danger: true,
                            action: () => digestOne(selected, { force: true }),
                          });
                          return;
                        }
                        void digestOne(selected, { force: false });
                      }}
                      title="生成当前对话摘要（需要先抓取正文）"
                    >
                      生成摘要
                    </button>
                    <label className="toggle">
                      <input type="checkbox" checked={selected.favorite} onChange={(e) => updateSelected({ favorite: e.currentTarget.checked })} />
                      收藏
                    </label>
                  </div>

                      <div className="small" style={{ marginBottom: 8 }}>
                        正文：
                        {selected.bodyStatus === "ok" && selected.bodyFetchedAt ? (
                          <>已抓取（{selected.bodyFetchedAt}）</>
                        ) : selected.bodyStatus === "error" ? (
                          <>失败：{selected.bodyError || "未知错误"}</>
                        ) : (
                          <>未抓取</>
                        )}
                      </div>

                      <div className="small" style={{ marginBottom: 8 }}>
                        摘要：
                        {selected.digestStatus === "ok" && selected.digestFetchedAt ? (
                          <>已生成（{selected.digestFetchedAt}）</>
                        ) : selected.digestStatus === "error" ? (
                          <>失败：{selected.digestError || "未知错误"}</>
                        ) : (
                          <>未生成</>
                        )}
                      </div>

                      {selected.digestOneLiner ? (
                        <div className="small" style={{ marginBottom: 8 }}>
                          一句话：{selected.digestOneLiner}
                        </div>
                      ) : null}
                      {selected.digestKeywords ? (
                        <div className="small" style={{ marginBottom: 8 }}>
                          关键词：{selected.digestKeywords}
                        </div>
                      ) : null}
                      {selected.digestText ? (
                        <div className="detail-row">
                          <div className="field">
                            <div className="field-label">摘要（用于检索）</div>
                            <textarea value={selected.digestText} readOnly rows={6} spellCheck={false} />
                          </div>
                        </div>
                      ) : null}

                      <div className="detail-row">
                        <div className="field">
                          <div className="field-label">标签</div>
                          {!detailEditing ? (
                            <div className="detail-tags" aria-label="已有标签">
                              {splitTags(selected.tags || "").length > 0 ? splitTags(selected.tags || "").map((tag) => <span className="tag-chip" key={tag}>{tag}</span>) : <span className="small">暂无标签</span>}
                            </div>
                          ) : (
                            <div className="tag-editor">
                              <div className="tag-picker" aria-label="选择已有标签">
                                {tagOptions.length > 0 ? tagOptions.map((tag) => {
                                  const activeTag = splitTags(detailDraft?.tags || "").includes(tag);
                                  return <button className={`tag-chip tag-chip-button ${activeTag ? "tag-chip-active" : ""}`} type="button" key={tag} onClick={() => toggleSelectedTag(tag)}>{tag}</button>;
                                }) : <span className="small">暂无其它标签</span>}
                              </div>
                              <div className="tag-add-row">
                                <input
                                  aria-label="添加新标签"
                                  value={newTag}
                                  onChange={(event) => setNewTag(event.currentTarget.value)}
                                  onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addSelectedTag(); } }}
                                  placeholder="输入新标签"
                                />
                                <button className="btn-secondary" type="button" onClick={addSelectedTag}>+ 添加</button>
                              </div>
                              <div className="detail-tags">
                                {splitTags(detailDraft?.tags || "").map((tag) => <span className="tag-chip" key={tag}>{tag}</span>)}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="detail-row">
                        <div className="field">
                          <div className="field-label">备注</div>
                          {!detailEditing ? <div className="detail-value">{selected.notes || "暂无备注"}</div> : (
                            <textarea
                              value={detailDraft?.notes || ""}
                              onChange={(e) => {
                                const notes = e.currentTarget.value;
                                setDetailDraft((draft) => draft ? { ...draft, notes } : draft);
                              }}
                              placeholder="写一点你未来会用到的线索…"
                              rows={8}
                              autoCapitalize="off"
                              autoCorrect="off"
                              spellCheck={false}
                            />
                          )}
                        </div>
                      </div>

                  <div className="detail-row small">
                        <div className="mono">
                          {(() => {
                            const raw = selected.url || "";
                            const t = truncateText(raw, DETAIL_URL_MAX);
                            return (
                              <>
                                URL：<span className="truncate">{t.text}</span>
                                {t.truncated ? (
                                  <button className="linkbtn" onClick={() => openDetailWindow(selected)}>
                                    展开
                                  </button>
                                ) : null}
                              </>
                            );
                          })()}
                        </div>
                        {selected.scrapedAt ? <div>导出时间：{selected.scrapedAt}</div> : null}
                  </div>

                  <div className="detail-row small">默认打开：{openPrefsSummary(openPrefs)}</div>
                </div>
              ) : (
                <div className="empty">点击中间结果查看详情。</div>
              )}
            </div>
          </section>
            </>
          ) : (
            <section className="col col-import">
              <div className="panel">
                <div className="panel-title">导入说明</div>
                <div className="small">
                  <div>1) 在 Gemini /sharing 页导出 JSON（或由浏览器脚本导出）。</div>
                  <div>2) 在本页选择“导入到库”的目标库。</div>
                  <div>3) 选择 JSON/CSV 文件，点击“导入到库”。</div>
                  <div style={{ height: 8 }} />
                  <div>提示：一个库里可以混合多个账号的数据；后续搜索时可勾选多库做跨库检索。</div>
                </div>
              </div>

              <div className="panel">
                <div className="panel-title">常见问题</div>
                <div className="small">
                  <div>• 导入是“增量合并”：同一 URL 会更新标题/账号/导出时间，不会重复新增。</div>
                  <div>• 搜索支持前缀匹配：输入“美”可以命中“美赛…”。</div>
                  <div>• 详情太长：点“展开/新窗口查看”。</div>
                </div>
              </div>
            </section>
          )}
        </div>

        <footer className="statusbar">
          <div className="statusbar-left">
            {busy ? <span className="pill">处理中…</span> : null}
            {status ? <span className="pill pill-ok">{status}</span> : null}
            {err ? <span className="pill pill-err">{err}</span> : null}
          </div>
          <div className="statusbar-center">
            {(() => {
              const parts: string[] = [];
              if (geminiFetch?.running || digestStatus?.running || autoPipeline) {
                const bodyProg = geminiFetch?.running ? `${geminiFetch.done}/${geminiFetch.queued}` : "—";
                const digProg = digestStatus?.running ? `${digestStatus.done}/${digestStatus.queued}` : "—";
                parts.push(`已选任务：正文 ${bodyProg}；摘要 ${digProg}`);
                if (geminiFetch?.running) {
                  const cur = (geminiFetch.currentTitle || "").trim();
                  if (cur) parts.push(`当前：${cur}`);
                  const msg = (geminiFetch.message || "").trim();
                  // 仅作为辅助信息，避免重复显示过长提示。
                  if (msg && !msg.startsWith("抓取中：")) parts.push(msg);
                }
                if (autoPipeline) parts.push(`一键处理：${autoPipeline.stage === "fetch" ? "抓取正文中…" : "生成摘要中…"}`);
              } else {
                if (geminiFetch?.message) parts.push(`正文：${geminiFetch.message}`);
                if (digestStatus?.message) parts.push(`摘要：${digestStatus.message}`);
              }

              const full = parts.filter(Boolean).join(" | ").trim();
              if (!full) return null;
              const t = truncateText(full, 220);
              const hasErr = full.includes("失败") || full.includes("error") || full.includes("HTTP 4") || full.includes("HTTP 5");
              const hasWarn = full.includes("跳过") || full.includes("提示") || full.includes("FAIL");
              const cls = hasErr ? "pill pill-err" : hasWarn ? "pill pill-warn" : "pill pill-ok";
              return (
                <span className={cls} title={t.truncated ? full : ""}>
                  {t.text}
                </span>
              );
            })()}
          </div>
        </footer>

        {digestMonitorOpen ? (
          <div className="modal-backdrop" onClick={() => !busy && setDigestMonitorOpen(false)}>
            <div className="modal modal-wide digest-monitor-modal" onClick={(e) => e.stopPropagation()}>
              <div className="modal-title">摘要监控</div>
              <div className="modal-body">
                <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                  <div className="small">
                    {digestStatus?.running
                      ? `运行中：${digestStatus.done}/${digestStatus.queued}（ok=${digestStatus.ok} failed=${digestStatus.failed} retry/skip 见事件）`
                      : "未在运行（可在结果面板点“生成摘要/一键处理”启动）"}
                  </div>
                  <div className="row" style={{ gap: 8, marginBottom: 0 }}>
                    <button
                      className="btn-secondary"
                      disabled={busy}
                      onClick={async () => {
                        setErr("");
                        try {
                          const snap = await api.digestMonitorStatus();
                          setDigestMonitor(snap);
                        } catch (e2) {
                          setErr(asErrorMessage(e2));
                        }
                      }}
                      title="拉取一次最新快照"
                    >
                      刷新
                    </button>
                  </div>
                </div>

                <div style={{ height: 10 }} />

                {!digestMonitor ? (
                  <div className="empty">暂无监控数据。</div>
                ) : (
                  <div className="digest-monitor-grid">
                    <section className="digest-monitor-section">
                      <div className="small" style={{ fontWeight: 800, marginBottom: 6 }}>
                        Provider 概览（{digestMonitor.providers.length}）
                      </div>
                      {digestMonitor.providers.length === 0 ? (
                        <div className="small">暂无统计（开始生成摘要后会出现）。</div>
                      ) : (
                        <div className="row" style={{ flexDirection: "column", gap: 6 }}>
                          {digestMonitor.providers.map((p) => {
                            const warn = p.failed > 0 || p.rateLimited > 0 || p.timeout > 0 || p.connect > 0 || p.other > 0;
                            const cls = warn ? "pill pill-warn" : "pill pill-ok";
                            return (
                              <div key={p.providerId} className="card" style={{ padding: 10 }}>
                                <div className="row" style={{ justifyContent: "space-between", gap: 10, alignItems: "center" }}>
                                  <div style={{ flex: 1, minWidth: 0 }}>
                                    <div className="small" style={{ fontWeight: 800 }}>
                                      {p.providerName}{" "}
                                      <span className="mono" style={{ color: "#6b7280" }}>
                                        {p.providerId}
                                      </span>
                                    </div>
                                    <div className="small" style={{ color: "#6b7280" }}>
                                      model={p.model || "-"} · minIntervalMs={p.minIntervalMs} · last={p.lastElapsedMs}ms
                                    </div>
                                    {p.lastErr ? (
                                      <div
                                        className="small"
                                        style={{
                                          color: (p.lastErrClass || "").trim() === "log" ? "#6b7280" : "#b45309",
                                          marginTop: 4,
                                        }}
                                      >
                                        最近：{p.lastTitle ? `${p.lastTitle} | ` : ""}
                                        {p.lastErrClass} {p.lastErr}
                                      </div>
                                    ) : null}
                                  </div>
                                  <div className="row" style={{ gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
                                    <span className={cls}>OK {p.ok}</span>
                                    <span className={p.failed > 0 ? "pill pill-err" : "pill"}>FAIL {p.failed}</span>
                                    <span className={p.retried > 0 ? "pill pill-warn" : "pill"}>RETRY {p.retried}</span>
                                    <span className={p.rateLimited > 0 ? "pill pill-warn" : "pill"}>429 {p.rateLimited}</span>
                                    <span className={p.timeout > 0 ? "pill pill-warn" : "pill"}>timeout {p.timeout}</span>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </section>

                    <section className="digest-monitor-section">
                      <div className="small" style={{ fontWeight: 800, marginBottom: 6 }}>
                        最近事件（{digestMonitor.events.length}，只显示最后 200 条）
                      </div>
                      {digestMonitor.events.length === 0 ? (
                        <div className="small">暂无事件。</div>
                      ) : (
                        <div className="mono small digest-monitor-events">
                          {digestMonitor.events
                            .slice(-200)
                            .reverse()
                            .map((ev, idx) => {
                              const tag = ev.kind.toUpperCase();
                              const t = (ev.title || "").trim();
                              const title = t.length > 120 ? `${t.slice(0, 120)}…` : t;
                              const cls = (ev.errClass || "").trim();
                              const er = (ev.err || "").trim();
                              const extra = cls || er ? ` | ${cls}${er ? ` | ${er}` : ""}` : "";
                              return (
                                <div key={idx} title={ev.title}>
                                  [{tag}] {ev.providerName} · {title} · {ev.elapsedMs}ms{extra}
                                </div>
                              );
                            })}
                        </div>
                      )}
                    </section>
                  </div>
                )}
              </div>

              <div className="modal-actions">
                <button className="modal-cancel" disabled={busy} onClick={() => setDigestMonitorOpen(false)}>
                  关闭
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {bodyFetchPrepOpen ? (
          <div className="modal-backdrop" onClick={() => !busy && setBodyFetchPrepOpen(false)}>
            <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
              <div className="modal-title">正文抓取</div>
              <div className="modal-body">
                <div className="small">
                  已选 {bulkBodyStats.total} 条：已有正文 {bulkBodyStats.ok} 条，缺失/失败 {bulkBodyStats.missing} 条。
                </div>
                <div className="small" style={{ color: "#6b7280", marginTop: 4 }}>
                  网络绑定：{(() => {
                    const pid = (boot?.network?.bindings?.geminiFetchProfileId || "").trim();
                    const name = boot?.network?.profiles?.find((p) => p.id === pid)?.name || "";
                    return pid ? `${name || pid}（${pid}）` : "（未知）";
                  })()}
                </div>

                <div style={{ height: 10 }} />

                <div className="field">
                  <div className="field-label">模式</div>
                  <label className="toggle">
                    <input
                      type="radio"
                      name="body-fetch-mode"
                      checked={bodyFetchMode === "missing"}
                      onChange={() => setBodyFetchMode("missing")}
                      disabled={busy}
                    />
                    只补全缺失（不覆盖已有正文） · 将执行 {bulkBodyStats.missing} 条
                  </label>
                  <div style={{ height: 6 }} />
                  <label className="toggle">
                    <input
                      type="radio"
                      name="body-fetch-mode"
                      checked={bodyFetchMode === "force"}
                      onChange={() => setBodyFetchMode("force")}
                      disabled={busy}
                    />
                    全部重新抓取（覆盖已有正文） · 将执行 {bulkBodyStats.total} 条
                  </label>
                </div>

                <div style={{ height: 10 }} />
                <div className="small" style={{ fontWeight: 800, marginBottom: 6 }}>
                  已选列表（最多显示 80 条）
                </div>
                <div className="mono small" style={{ maxHeight: 320, overflow: "auto", whiteSpace: "pre-wrap" }}>
                  {bulkSelectedItems.slice(0, 80).map((it) => {
                    const st = (it.bodyStatus || "").trim();
                    const at = (it.bodyFetchedAt || "").trim();
                    const tag = st === "ok" && at ? "OK" : st === "error" ? "ERR" : "MISS";
                    const title = (it.title || "(无标题)").trim();
                    const shown = title.length > 90 ? `${title.slice(0, 90)}…` : title;
                    return (
                      <div key={it.key} title={title}>
                        [{tag}] {shown}
                      </div>
                    );
                  })}
                  {bulkSelectedItems.length > 80 ? <div>…（其余 {bulkSelectedItems.length - 80} 条未显示）</div> : null}
                </div>
              </div>

              <div className="modal-actions">
                <button className="modal-cancel" disabled={busy} onClick={() => setBodyFetchPrepOpen(false)}>
                  取消
                </button>
                <button
                  className="modal-ok"
                  disabled={busy || !!geminiFetch?.running || bulkBodyStats.total === 0}
                  onClick={() => void startGeminiFetchFromPrep()}
                >
                  开始抓取
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {digestPrepOpen ? (
          <div className="modal-backdrop" onClick={() => !busy && setDigestPrepOpen(false)}>
            <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
              <div className="modal-title">摘要生成</div>
              <div className="modal-body">
                <div className="small">
                  已选 {bulkDigestStats.total} 条：已有摘要 {bulkDigestStats.ok} 条，缺失/失败 {bulkDigestStats.missing} 条。
                </div>
                <div className="small" style={{ color: "#6b7280", marginTop: 4 }}>
                  说明：生成摘要需要先抓取正文；当前有 {bulkDigestStats.missingBody} 条未抓取正文（会自动跳过，不会纳入本次任务）。
                </div>
                <div className="small" style={{ color: "#6b7280", marginTop: 4 }}>
                  摘要设置：{digestPrefsSummary(digestPrefs)}（可在“批量设置”里调整 Provider/并发/自适应）
                </div>

                <div style={{ height: 10 }} />

                <div className="field">
                  <div className="field-label">自适应探测（样本）</div>
                  <div className="small" style={{ color: "#6b7280" }}>
                    说明：先跑一个“小批次样本”（真实摘要），用来观察不同 Provider 的稳定性，并把更稳的间隔写入“记忆”。样本完成后会弹窗让你选择继续/再测/改 Provider。
                  </div>
                  <div style={{ height: 8 }} />
                  <div className="row" style={{ gap: 10, flexWrap: "wrap", alignItems: "center" }}>
                    <label className="toggle">
                      <input
                        type="checkbox"
                        checked={digestProbeEnabled}
                        onChange={(e) => setDigestProbeEnabled(e.currentTarget.checked)}
                        disabled={busy}
                      />
                      开启
                    </label>
                    <label
                      className="toggle"
                      title="样本跑完后，如果还有不稳定 Provider，将自动继续用下一批样本只测试不稳定的，直到稳定或样本用尽。"
                    >
                      <input
                        type="checkbox"
                        checked={digestProbeAuto}
                        onChange={(e) => setDigestProbeAuto(e.currentTarget.checked)}
                        disabled={busy || !digestProbeEnabled}
                      />
                      自动继续测试不稳定
                    </label>
                    <div className="field inline" style={{ margin: 0 }}>
                      <div className="field-label">样本数</div>
                      <input
                        type="number"
                        min={1}
                        max={bulkDigestStats.total}
                        value={digestProbeBatchSize}
                        disabled={busy || !digestProbeEnabled}
                        onChange={(e) => {
                          const n = Number(e.currentTarget.value || "0");
                          setDigestProbeBatchSize(Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 12);
                        }}
                        title="样本跑完会停下来弹窗；后续是否继续由你决定。"
                      />
                    </div>
                    <span
                      className="pill"
                      title="若样本数 >= 本次任务数：会把全部任务当作样本跑完，并弹出结果（此时没有“剩余任务”）。"
                    >
                      建议 8~30
                    </span>
                  </div>
                </div>

                <div style={{ height: 10 }} />

                <div className="field">
                  <div className="field-label">模式</div>
                  <label className="toggle">
                    <input
                      type="radio"
                      name="digest-mode"
                      checked={digestMode === "missing"}
                      onChange={() => setDigestMode("missing")}
                      disabled={busy}
                    />
                    只补全缺失（不覆盖已有摘要）
                  </label>
                  <div style={{ height: 6 }} />
                  <label className="toggle">
                    <input
                      type="radio"
                      name="digest-mode"
                      checked={digestMode === "force"}
                      onChange={() => setDigestMode("force")}
                      disabled={busy}
                    />
                    全部重新生成（覆盖已有摘要）
                  </label>
                </div>

                <div style={{ height: 10 }} />

                <div className="small" style={{ fontWeight: 800, marginBottom: 6 }}>
                  已选列表（最多显示 80 条）
                </div>
                <div className="mono small" style={{ maxHeight: 320, overflow: "auto", whiteSpace: "pre-wrap" }}>
                  {bulkSelectedItems.slice(0, 80).map((it) => {
                    const bodyOk = (it.bodyStatus || "").trim() === "ok" && (it.bodyFetchedAt || "").trim();
                    const st = (it.digestStatus || "").trim();
                    const at = (it.digestFetchedAt || "").trim();
                    const tag = !bodyOk ? "NO_BODY" : st === "ok" && at ? "OK" : st === "error" ? "ERR" : "MISS";
                    const title = (it.title || "(无标题)").trim();
                    const shown = title.length > 90 ? `${title.slice(0, 90)}…` : title;
                    return (
                      <div key={it.key} title={title}>
                        [{tag}] {shown}
                      </div>
                    );
                  })}
                  {bulkSelectedItems.length > 80 ? <div>…（其余 {bulkSelectedItems.length - 80} 条未显示）</div> : null}
                </div>
              </div>

              <div className="modal-actions">
                <button className="modal-cancel" disabled={busy} onClick={() => setDigestPrepOpen(false)}>
                  取消
                </button>
                <button
                  className="modal-ok"
                  disabled={busy || !!digestStatus?.running || bulkDigestStats.total === 0}
                  onClick={() => void startDigestFromPrep()}
                >
                  开始生成
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {digestProbeOpen && digestProbeCtx ? (
          <div className="modal-backdrop">
            <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
              <div className="modal-title">自适应探测（摘要）</div>
              <div className="modal-body">
                <div className="small">
                  样本进度：已测试 {Math.min(digestProbeCtx.cursor, digestProbeCtx.allJobs.length)}/{digestProbeCtx.allJobs.length}。
                </div>
                {digestProbeCtx.lastMessage ? (
                  <div className="small" style={{ color: "#6b7280", marginTop: 6, whiteSpace: "pre-wrap" }}>
                    {digestProbeCtx.lastMessage}
                  </div>
                ) : null}

                <div style={{ height: 10 }} />

                <div className="small" style={{ fontWeight: 800, marginBottom: 6 }}>
                  选择用于“继续完成剩余任务”的 Provider
                </div>
                <div className="small" style={{ color: "#6b7280" }}>
                  提示：本轮探测已把更稳的间隔写入“记忆”（后续批量更稳）。你可以按“成本/速度”选择 Provider：仅 429 的通常只是需要放慢（用时间换花费）。
                </div>
                <div style={{ height: 10 }} />

                <div className="row" style={{ flexWrap: "wrap", gap: 10 }}>
                  {Object.values(digestProbeCtx.providers)
                    .slice()
                    .sort((a, b) => (a.providerName || "").localeCompare(b.providerName || ""))
                    .map((p) => {
                      const ok = (p.ok || 0) > 0;
                      const hardErr =
                        (p.failed || 0) > 0 ||
                        (p.timeout || 0) > 0 ||
                        (p.connect || 0) > 0 ||
                        (p.other || 0) > 0;
                      const rateLimited = (p.rateLimited || 0) > 0;
                      // Pure 429 typically means "slow down", not "broken".
                      const level = ok && !hardErr && !rateLimited ? "ok" : ok || rateLimited ? "warn" : hardErr ? "err" : "unknown";
                      const pillClass = level === "ok" ? "pill pill-ok" : level === "err" ? "pill pill-err" : level === "warn" ? "pill pill-warn" : "pill";
                      const checked = digestProbePickedProviders.includes(p.providerId);
                      const title = [
                        p.providerId,
                        `ok=${p.ok} fail=${p.failed} retry=${p.retried}`,
                        `429=${p.rateLimited} timeout=${p.timeout} connect=${p.connect} other=${p.other}`,
                        `minIntervalMs=${p.minIntervalMs}`,
                      ].join(" | ");
                      return (
                        <label key={p.providerId} className="toggle" title={title}>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={busy}
                            onChange={(e) => {
                              const next = new Set(digestProbePickedProviders);
                              if (e.currentTarget.checked) next.add(p.providerId);
                              else next.delete(p.providerId);
                              setDigestProbePickedProviders(Array.from(next));
                            }}
                          />
                          {p.providerName}
                          <span className={pillClass} style={{ marginLeft: 6 }}>
                            {level === "ok" ? "稳定" : level === "warn" ? "可用/需放慢" : level === "err" ? "不稳定" : "未测试"}
                          </span>
                          {p.minIntervalMs ? (
                            <span className="pill" style={{ marginLeft: 6 }} title="运行时自适应后的当前间隔">
                              {p.minIntervalMs}ms
                            </span>
                          ) : null}
                          <span className="mono small" style={{ marginLeft: 6, color: "#6b7280" }}>
                            ok={p.ok} 429={p.rateLimited} t={p.timeout}
                          </span>
                        </label>
                      );
                    })}
                </div>
              </div>

              <div className="modal-actions">
                <button
                  className="modal-cancel"
                  disabled={busy}
                  onClick={() => {
                    setDigestProbeOpen(false);
                    setDigestProbeCtx(null);
                    setDigestProbePickedProviders([]);
                    setStatus("已取消自适应探测流程");
                  }}
                >
                  取消
                </button>
                <button
                  className="btn-secondary"
                  disabled={
                    busy ||
                    !!digestStatus?.running ||
                    !digestProbeCtx ||
                    Object.values(digestProbeCtx.providers).filter((p) => {
                      const ok = (p.ok || 0) > 0;
                      const hasErr =
                        (p.failed || 0) > 0 ||
                        (p.rateLimited || 0) > 0 ||
                        (p.timeout || 0) > 0 ||
                        (p.connect || 0) > 0 ||
                        (p.other || 0) > 0;
                      return !ok || hasErr;
                    }).length === 0 ||
                    digestProbeCtx.cursor >= digestProbeCtx.allJobs.length
                  }
                  onClick={async () => {
                    const ctx = digestProbeCtx;
                    if (!ctx) return;
                    if (digestStatus?.running) {
                      setErr("摘要生成正在进行中，请先停止或等待完成。");
                      return;
                    }

                    const unstable = Object.values(ctx.providers)
                      .filter((p) => {
                        const ok = (p.ok || 0) > 0;
                        const hasErr =
                          (p.failed || 0) > 0 ||
                          (p.rateLimited || 0) > 0 ||
                          (p.timeout || 0) > 0 ||
                          (p.connect || 0) > 0 ||
                          (p.other || 0) > 0;
                        return !ok || hasErr;
                      })
                      .map((p) => p.providerId);

                    if (unstable.length === 0) {
                      setStatus("所有 Provider 都已稳定，无需继续测试。");
                      return;
                    }

                    const start = ctx.cursor;
                    const end = Math.min(ctx.allJobs.length, start + ctx.batchSize);
                    const nextSlice = ctx.allJobs.slice(start, end);
                    if (nextSlice.length === 0) {
                      setStatus("没有更多样本可用于继续测试。");
                      return;
                    }

                    setBusy(true);
                    setErr("");
                    setStatus("");
                    try {
                      // 标记这些样本为“已用于探测”：后续继续运行时，会把它们的 force 设为 false，避免重复覆盖成功的摘要。
                      const nextConsumed = { ...ctx.consumed };
                      for (const j of nextSlice) nextConsumed[`${j.libraryId}:${j.rowId}`] = true;

                      const st = await api.digestStartJobs(nextSlice, { providerIds: unstable, maxConcurrency: 0 });
                      setDigestStatus(st);
                      setDigestProbeCtx({
                        ...ctx,
                        stage: "probe_running",
                        cursor: end,
                        consumed: nextConsumed,
                        lastStartedAt: st.startedAt || "",
                        lastMessage: "",
                      });
                      setDigestProbeOpen(false);
                      setStatus(`继续测试不稳定 Provider：样本 ${nextSlice.length} 条（${start + 1}~${end}）`);
                    } catch (e) {
                      setErr(asErrorMessage(e));
                    } finally {
                      setBusy(false);
                    }
                  }}
                  title="仅用“不稳定”的 Provider 再跑一批样本，避免反复浪费稳定 Provider 的配额。"
                >
                  继续测试不稳定
                </button>
                <button
                  className="modal-ok"
                  disabled={busy || !!digestStatus?.running || digestProbePickedProviders.length === 0}
                  onClick={async () => {
                    const ctx = digestProbeCtx;
                    if (!ctx) return;
                    if (digestStatus?.running) {
                      setErr("摘要生成正在进行中，请先停止或等待完成。");
                      return;
                    }
                    setBusy(true);
                    setErr("");
                    setStatus("");
                    try {
                      // 继续运行时：对“已用于探测”的 job，把 force 设为 false，避免重复覆盖成功摘要；
                      // 对 force 模式下“探测失败”的 job（digest_status=error），force=false 仍会被再次处理。
                      const jobsForContinue: DigestJob[] = ctx.allJobs.map((j) => {
                        const k = `${j.libraryId}:${j.rowId}`;
                        if (ctx.consumed[k]) return { ...j, force: false };
                        return j;
                      });
                      const remaining = await api.digestFilterJobs(jobsForContinue);
                      if (remaining.length === 0) {
                        setStatus("无需继续：已无可生成摘要的任务。");
                        setDigestProbeCtx(null);
                        setDigestProbePickedProviders([]);
                        setDigestProbeOpen(false);
                        return;
                      }
                      const st = await api.digestStartJobs(remaining, {
                        providerIds: digestProbePickedProviders,
                        maxConcurrency: digestPrefs.maxConcurrency,
                      });
                      setDigestStatus(st);
                      setDigestProbeCtx(null);
                      setDigestProbePickedProviders([]);
                      setDigestProbeOpen(false);
                      setStatus(`已继续生成摘要：${st.queued} 条（已按你选择的 Provider 运行）`);
                    } catch (e) {
                      setErr(asErrorMessage(e));
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  继续完成剩余任务
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {confirm ? (
          <div className="modal-backdrop" onClick={() => !busy && setConfirm(null)}>
            <div className="modal" onClick={(e) => e.stopPropagation()}>
              {confirm.kind === "simple" ? (
                <>
                  <div className="modal-title">{confirm.title}</div>
                  <div className="modal-body">
                    {confirm.message.split("\n").map((line, i) => (
                      <div key={i}>{line}</div>
                    ))}
                  </div>
                  <div className="modal-actions">
                    <button className="modal-cancel" disabled={busy} onClick={() => setConfirm(null)}>
                      取消
                    </button>
                    <button
                      className={`modal-ok ${confirm.danger ? "modal-danger" : ""}`}
                      disabled={busy}
                      onClick={async () => {
                        const action = confirm.action;
                        setConfirm(null);
                        await action();
                      }}
                    >
                      {confirm.confirmText}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="modal-title">删除库：{confirm.library.name}</div>
                  <div className="modal-body">
                    <div className="small">默认：进回收站（可还原）。</div>
                    <div className="small">危险：永久删除（不可恢复）。</div>
                    <div style={{ height: 8 }} />
                    <label className="toggle">
                      <input
                        type="checkbox"
                        checked={confirm.enterToHardDelete}
                        onChange={(e) =>
                          setConfirm({
                            kind: "libraryDelete",
                            library: confirm.library,
                            enterToHardDelete: e.currentTarget.checked,
                          })
                        }
                      />
                      勾选后：回车默认永久删除（危险）
                    </label>
                    <div className="small">提示：未勾选时，按回车默认“进回收站”。</div>
                  </div>
                  <div className="modal-actions">
                    <button className="modal-cancel" disabled={busy} onClick={() => setConfirm(null)}>
                      取消
                    </button>
                    <button
                      className="modal-ok"
                      disabled={busy}
                      onClick={async () => {
                        const id = confirm.library.id;
                        setConfirm(null);
                        await deleteLibrary(id, false);
                      }}
                    >
                      进回收站
                    </button>
                    <button
                      className="modal-ok modal-danger"
                      disabled={busy}
                      onClick={async () => {
                        const id = confirm.library.id;
                        setConfirm(null);
                        await deleteLibrary(id, true);
                      }}
                    >
                      永久删除
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        ) : null}

        {libMenu ? (
          <div
            ref={libMenuRef}
            className="popover-menu"
            style={{ position: "fixed", top: libMenu.y, left: libMenu.x, width: 180, zIndex: 9999 }}
          >
            <button
              className="popover-item"
              disabled={busy}
              onClick={async () => {
                const id = libMenu.lib.id;
                setLibMenu(null);
                await setDefaultLibrary(id);
              }}
            >
              设为默认
            </button>
            <button
              className="popover-item"
              disabled={busy}
              onClick={async () => {
                const cur = libMenu.lib;
                setLibMenu(null);
                await exportLibraryJson(cur);
              }}
            >
              导出…
            </button>
            <button
              className="popover-item popover-danger"
              disabled={busy}
              onClick={() => {
                const cur = libMenu.lib;
                setLibMenu(null);
                setConfirm({ kind: "libraryDelete", library: cur, enterToHardDelete: false });
              }}
            >
              删除…
            </button>
          </div>
        ) : null}

        {openPrefsOpen ? (
          <div className="modal-backdrop" onClick={() => !busy && setOpenPrefsOpen(false)}>
            <div className="modal" onClick={(e) => e.stopPropagation()}>
              <div className="modal-title">打开设置</div>
              <div className="modal-body">
                <div className="small">说明：这里控制“打开”按钮的默认行为。</div>
                <div style={{ height: 10 }} />

                <div className="field">
                  <div className="field-label">默认打开方式</div>
                  <label className="toggle">
                    <input
                      type="radio"
                      name="open-mode"
                      checked={openPrefsDraft.mode === "internal"}
                      onChange={() => setOpenPrefsDraft({ ...openPrefsDraft, mode: "internal" })}
                      disabled={busy}
                    />
                    内置阅读器（应用内打开）
                  </label>
                  <div style={{ height: 6 }} />
                  <label className="toggle">
                    <input
                      type="radio"
                      name="open-mode"
                      checked={openPrefsDraft.mode === "external"}
                      onChange={() => setOpenPrefsDraft({ ...openPrefsDraft, mode: "external" })}
                      disabled={busy}
                    />
                    外置浏览器（系统/指定浏览器）
                  </label>
                </div>

                <div style={{ height: 10 }} />

                {openPrefsDraft.mode === "internal" ? (
                  <div className="field">
                    <div className="field-label">内置阅读器</div>
                    <label className="toggle">
                      <input
                        type="checkbox"
                        checked={openPrefsDraft.internalReuse}
                        onChange={(e) => setOpenPrefsDraft({ ...openPrefsDraft, internalReuse: e.currentTarget.checked })}
                        disabled={busy}
                      />
                      复用同一个阅读器窗口（推荐）
                    </label>
                    <div className="small">开启后：后续打开会复用同一个窗口；如需单独窗口可点“分离”。</div>
                  </div>
                ) : (
                  <div className="field">
                    <div className="field-label">外置浏览器</div>
                    <div className="row" style={{ marginBottom: 6 }}>
                      <select
                        value={(() => {
                          const kind = openPrefsDraft.externalKind || "system";
                          const target = (openPrefsDraft.externalTarget || "").trim();
                          if (kind === "system" || !target) return kind === "system" ? "system::" : "custom::";
                          const hit = detectedBrowsers.find((b) => b.kind === kind && b.target === target);
                          return hit ? `${kind}::${target}` : "custom::";
                        })()}
                        disabled={busy}
                        onChange={(e) => {
                          const v = e.currentTarget.value;
                          if (v === "system::") {
                            setOpenPrefsDraft({ ...openPrefsDraft, externalKind: "system", externalTarget: "", externalProfileDirectory: "" });
                            return;
                          }
                          if (v === "custom::") {
                            setOpenPrefsDraft({ ...openPrefsDraft, externalKind: guessPlatformKind(), externalTarget: "", externalProfileDirectory: "" });
                            return;
                          }
                          const [kind, target] = v.split("::");
                          const picked = detectedBrowsers.find((b) => b.kind === kind && b.target === target);
                          const prof = picked?.supportsProfiles ? picked.profiles.find((p) => p.isDefault)?.id ?? "" : "";
                          setOpenPrefsDraft({
                            ...openPrefsDraft,
                            externalKind: kind,
                            externalTarget: target,
                            externalProfileDirectory: prof,
                          });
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
                        title="重新检测本机浏览器"
                      >
                        {detectingBrowsers ? "检测中…" : "刷新检测"}
                      </button>
                    </div>

                    {openPrefsDraft.externalKind !== "system" && !openPrefsDraft.externalTarget.trim() ? (
                      <div style={{ marginBottom: 8 }}>
                        <input
                          value={openPrefsDraft.externalTarget}
                          onChange={(e) => setOpenPrefsDraft({ ...openPrefsDraft, externalTarget: e.currentTarget.value })}
                          placeholder="手动输入：mac 填应用名（例如 Google Chrome）；Windows 填 exe 路径；Linux 填命令名"
                          disabled={busy}
                          autoCapitalize="off"
                          autoCorrect="off"
                          spellCheck={false}
                        />
                      </div>
                    ) : null}

                    {(openPrefsDraft.externalKind === "system" || !openPrefsDraft.externalTarget.trim()) ? (
                      <div className="small" style={{ marginBottom: 6 }}>
                        提示：如果你要“选择 Chrome 用户(Profile)”，请在上面把浏览器从“系统默认浏览器”切换为“Google Chrome / Chromium / Edge / Brave”等具体浏览器。
                      </div>
                    ) : null}

                    {(() => {
                      const picked = detectedBrowsers.find(
                        (b) => b.kind === openPrefsDraft.externalKind && b.target === openPrefsDraft.externalTarget,
                      );
                      if (!picked?.supportsProfiles) return null;
                      return (
                        <div className="row" style={{ marginBottom: 6 }}>
                          <div className="field inline">
                            <div className="field-label">Chrome 用户（Profile）</div>
                            <select
                              value={openPrefsDraft.externalProfileDirectory}
                              disabled={busy}
                              onChange={(e) => setOpenPrefsDraft({ ...openPrefsDraft, externalProfileDirectory: e.currentTarget.value })}
                            >
                              <option value="">不指定（Chrome 默认）</option>
                              {picked.profiles.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name} ({p.id}){p.isDefault ? " - 默认" : ""}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>
                      );
                    })()}

                    <div className="small">
                      说明：这里选择的是 Chrome 的“用户/Profile”（用于隔离 Cookie/登录态）。URL 本身不能强制指定某个 Google 账号。
                    </div>
                  </div>
                )}
              </div>

              <div className="modal-actions">
                <button className="modal-cancel" disabled={busy} onClick={() => setOpenPrefsOpen(false)}>
                  取消
                </button>
                <button
                  className="modal-ok"
                  disabled={busy}
                  onClick={() => {
                    setOpenPrefs(openPrefsDraft);
                    saveOpenPrefs(openPrefsDraft);
                    setOpenPrefsOpen(false);
                    setStatus("已保存打开设置");
                    setErr("");
                  }}
                >
                  保存
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {bulkOpenPrefsOpen ? (
          <div className="modal-backdrop" onClick={() => !busy && setBulkOpenPrefsOpen(false)}>
            <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
              <div className="modal-title">批量设置</div>
              <div className="modal-body">
                <div className="small">说明：这里配置“批量打开 / 批量导出”的行为（与单个打开分开）。</div>
                <div style={{ height: 10 }} />

                <div className="field">
                  <div className="field-label">批量打开：外置浏览器</div>
                  <div className="row" style={{ marginBottom: 6 }}>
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
                      title="重新检测本机浏览器"
                    >
                      {detectingBrowsers ? "检测中…" : "刷新检测"}
                    </button>
                  </div>

                  {bulkOpenPrefsDraft.externalKind !== "system" && !bulkOpenPrefsDraft.externalTarget.trim() ? (
                    <div style={{ marginBottom: 8 }}>
                      <input
                        value={bulkOpenPrefsDraft.externalTarget}
                        onChange={(e) => setBulkOpenPrefsDraft({ ...bulkOpenPrefsDraft, externalTarget: e.currentTarget.value })}
                        placeholder="手动输入：mac 填应用名（例如 Google Chrome）；Windows 填 exe 路径；Linux 填命令名"
                        disabled={busy}
                        autoCapitalize="off"
                        autoCorrect="off"
                        spellCheck={false}
                      />
                    </div>
                  ) : null}

                  {(bulkOpenPrefsDraft.externalKind === "system" || !bulkOpenPrefsDraft.externalTarget.trim()) ? (
                    <div className="small" style={{ marginBottom: 6 }}>
                      提示：如果你要“选择 Chrome 用户(Profile)”，请把浏览器从“系统默认浏览器”切换为“Google Chrome”等具体浏览器。
                    </div>
                  ) : null}

                  {(() => {
                    const picked = detectedBrowsers.find(
                      (b) => b.kind === bulkOpenPrefsDraft.externalKind && b.target === bulkOpenPrefsDraft.externalTarget,
                    );
                    if (!picked?.supportsProfiles) return null;
                    return (
                      <div className="row" style={{ marginBottom: 6 }}>
                        <div className="field inline">
                          <div className="field-label">Chrome 用户（Profile）</div>
                          <select
                            value={bulkOpenPrefsDraft.externalProfileDirectory}
                            disabled={busy}
                            onChange={(e) =>
                              setBulkOpenPrefsDraft({ ...bulkOpenPrefsDraft, externalProfileDirectory: e.currentTarget.value })
                            }
                          >
                            <option value="">不指定（Chrome 默认）</option>
                            {picked.profiles.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.name} ({p.id}){p.isDefault ? " - 默认" : ""}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    );
                  })()}

                  <div className="small">当前：{bulkOpenPrefsSummary(bulkOpenPrefsDraft)}</div>
                </div>

                <div style={{ height: 12 }} />

                <div className="field">
                  <div className="field-label">批量导出</div>
                  <div className="small">说明：导出“已选”记录为接近 gemini-public-links 的 JSON，可在其它设备导入。</div>
                  <div style={{ height: 8 }} />
                  <div className="field">
                    <div className="field-label">文件标识（可空=自动）</div>
                    <input
                      value={bulkExportPrefsDraft.fileLabel}
                      onChange={(e) => setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, fileLabel: e.currentTarget.value })}
                      placeholder="例如：bulk / try1 / 全量库"
                      disabled={busy}
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                    />
                    <div className="small">导出文件名：gemini-public-links.&lt;标识&gt;.&lt;时间&gt;.json</div>
                  </div>
                  <div style={{ height: 10 }} />
                  <div className="small">可选项（勾选后会写入导出的 JSON；未勾选则不导出这些字段）</div>
                  <div className="row" style={{ flexWrap: "wrap", gap: 10 }}>
                    <label className="toggle">
                      <input
                        type="checkbox"
                        checked={bulkExportPrefsDraft.includeNotes}
                        onChange={(e) => setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeNotes: e.currentTarget.checked })}
                        disabled={busy}
                      />
                      备注
                    </label>
                    <label className="toggle">
                      <input
                        type="checkbox"
                        checked={bulkExportPrefsDraft.includeTags}
                        onChange={(e) => setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeTags: e.currentTarget.checked })}
                        disabled={busy}
                      />
                      标签
                    </label>
                    <label className="toggle">
                      <input
                        type="checkbox"
                        checked={bulkExportPrefsDraft.includeFavorite}
                        onChange={(e) => setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeFavorite: e.currentTarget.checked })}
                        disabled={busy}
                      />
                      收藏
                    </label>
                    <label className="toggle">
                      <input
                        type="checkbox"
                        checked={bulkExportPrefsDraft.includeLibraryInfo}
                        onChange={(e) =>
                          setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeLibraryInfo: e.currentTarget.checked })
                        }
                        disabled={busy}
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
                        onChange={(e) =>
                          setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeBodyMeta: e.currentTarget.checked })
                        }
                        disabled={busy}
                      />
                      正文元信息
                    </label>
                    <label className="toggle">
                      <input
                        type="checkbox"
                        checked={bulkExportPrefsDraft.includeBodyText}
                        onChange={(e) =>
                          setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeBodyText: e.currentTarget.checked })
                        }
                        disabled={busy}
                      />
                      正文全文
                    </label>
                    <label className="toggle">
                      <input
                        type="checkbox"
                        checked={bulkExportPrefsDraft.includeBodyJson}
                        onChange={(e) =>
                          setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeBodyJson: e.currentTarget.checked })
                        }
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
                        onChange={(e) =>
                          setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeDigestMeta: e.currentTarget.checked })
                        }
                        disabled={busy}
                      />
                      摘要元信息
                    </label>
                    <label className="toggle">
                      <input
                        type="checkbox"
                        checked={bulkExportPrefsDraft.includeDigestText}
                        onChange={(e) =>
                          setBulkExportPrefsDraft({ ...bulkExportPrefsDraft, includeDigestText: e.currentTarget.checked })
                        }
                        disabled={busy}
                      />
                      摘要内容（1000字/关键词）
                    </label>
                  </div>
                  <div className="small" style={{ marginTop: 6 }}>
                    提示：导出“正文全文/结构化”会显著增大文件体积；摘要字段通常较小，适合跨设备同步与检索。
                  </div>
                </div>

                <div className="field">
                  <div className="field-label">批量摘要</div>
                  <div className="small">
                    说明：这里配置“生成摘要”的 API 池（可多选）与并发数。摘要输出难度低，适合用多 API 并行提速；但仍可能受账号/IP 限流影响。
                  </div>
                  <div style={{ height: 8 }} />
                  <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                    <div className="field inline">
                      <div className="field-label">并发</div>
                      <input
                        type="number"
                        min={0}
                        max={50}
                        value={digestPrefsDraft.maxConcurrency}
                        disabled={busy}
                        onChange={(e) => {
                          const n = Number(e.currentTarget.value || "0");
                          setDigestPrefsDraft({ ...digestPrefsDraft, maxConcurrency: Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0 });
                        }}
                        title="0 表示自动（按可用 API 数 + 网络 Profile 的 maxConcurrency）"
                      />
                    </div>
                    <button
                      className="btn-secondary"
                      disabled={busy || loadingSummarizeProviders}
                      onClick={async () => {
                        setLoadingSummarizeProviders(true);
                        setErr("");
                        try {
                          const list = await api.aiSummarizeProviders();
                          setSummarizeProviders(list);
                          setSummarizeSmoke({});
                          setStatus(`已加载 ${list.length} 个摘要 API`);
                        } catch (e2) {
                          setErr(asErrorMessage(e2));
                        } finally {
                          setLoadingSummarizeProviders(false);
                        }
                      }}
                    title="从 secrets/ai.secrets.local.json 读取摘要 API 列表"
                  >
                    {loadingSummarizeProviders ? "加载中…" : "刷新 API"}
                  </button>
                    <button
                      className="btn-secondary"
                      disabled={busy || loadingSummarizeSmoke || summarizeProviders.length === 0}
                      onClick={async () => {
                        setLoadingSummarizeSmoke(true);
                        setErr("");
                        try {
                          const list = await api.aiSummarizeProvidersSmoke();
                          const map: Record<string, SummarizeProviderSmokeItem> = {};
                          for (const it of list) map[it.id] = it;
                          setSummarizeSmoke(map);
                          const okN = list.filter((x) => x.ok).length;
                          setStatus(`API 测试完成：OK ${okN} / ${list.length}`);
                        } catch (e2) {
                          setErr(asErrorMessage(e2));
                        } finally {
                          setLoadingSummarizeSmoke(false);
                        }
                      }}
                      title="对每个摘要 API 进行一次最小探测（ping），用于判断是否可用/是否限流。"
                    >
                      {loadingSummarizeSmoke ? "测试中…" : "测试 API"}
                    </button>
                  </div>
                  <div className="small" style={{ marginTop: 6 }}>
                    当前：{digestPrefsSummary(digestPrefsDraft)}（API 不勾选=默认用全部可用）
                  </div>
                  <div style={{ height: 8 }} />
                  {summarizeProviders.length === 0 ? (
                    <div className="small">
                      未检测到可用摘要 API。请检查：
                      <br />- secrets/ai.secrets.local.json（bigmodel.apiKeys / openaiCompat 等）
                      <br />
                      然后点“刷新 API”。
                    </div>
                  ) : (
                    <div className="row" style={{ flexWrap: "wrap", gap: 10 }}>
                      {summarizeProviders.map((p) => {
                        const checked = digestPrefsDraft.providerIds.includes(p.id);
                        const smoke = summarizeSmoke[p.id];
                        const pill = smoke ? (
                          <span
                            className={smoke.ok ? "pill pill-ok" : "pill pill-err"}
                            style={{ marginLeft: 6 }}
                            title={
                              smoke.ok
                                ? `OK | ${smoke.elapsedMs}ms | 建议 minIntervalMs=${smoke.suggestMinIntervalMs}`
                                : `${smoke.errClass} | ${smoke.elapsedMs}ms | 建议 minIntervalMs=${smoke.suggestMinIntervalMs} | ${smoke.err || "未知错误"}`
                            }
                          >
                            {smoke.ok ? `OK ${smoke.elapsedMs}ms` : `FAIL ${smoke.errClass}·${smoke.suggestMinIntervalMs}ms`}
                          </span>
                        ) : null;
                        return (
                          <label key={p.id} className="toggle" title={`${p.kind} | ${p.baseUrl} | ${p.model}`}>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={busy}
                              onChange={(e) => {
                                const next = new Set(digestPrefsDraft.providerIds);
                                if (e.currentTarget.checked) next.add(p.id);
                                else next.delete(p.id);
                                setDigestPrefsDraft({ ...digestPrefsDraft, providerIds: Array.from(next) });
                              }}
                            />
                            {p.name}
                            <button
                              className="linkbtn"
                              type="button"
                              disabled={busy}
                              onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                openProviderModelPicker(p);
                              }}
                              title="选择/覆盖该 Provider 的默认模型（不改 key）"
                            >
                              模型…
                            </button>
                            {pill}
                          </label>
                        );
                      })}
                    </div>
                  )}

                  <div style={{ height: 10 }} />
                  <div className="field" style={{ margin: 0 }}>
                    <div className="field-label">自适应限流（记忆）</div>
                    <div className="small">
                      说明：运行中会自动对 429/timeout 做 backoff；“记忆”表示把探测到的合适间隔保存下来，下次批量更稳。
                    </div>
                    <div style={{ height: 8 }} />
                    <div className="row" style={{ gap: 10, flexWrap: "wrap", alignItems: "center" }}>
                      <label className="toggle">
                        <input
                          type="checkbox"
                          checked={summarizeAutoTuneDraft.enabled}
                          disabled={busy}
                          onChange={(e) =>
                            setSummarizeAutoTuneDraft((prev) => ({ ...prev, enabled: e.currentTarget.checked }))
                          }
                        />
                        开启（推荐）
                      </label>

                      <div className="field inline" style={{ margin: 0 }}>
                        <div className="field-label">范围</div>
                        <select
                          value={summarizeAutoTuneDraft.mode}
                          disabled={busy || !summarizeAutoTuneDraft.enabled}
                          onChange={(e) => {
                            const v = e.currentTarget.value as "all" | "allowlist";
                            setSummarizeAutoTuneDraft((prev) => ({ ...prev, mode: v }));
                          }}
                        >
                          <option value="all">全部 Provider</option>
                          <option value="allowlist">仅指定 Provider</option>
                        </select>
                      </div>
                    </div>

                    {summarizeAutoTuneDraft.enabled && summarizeAutoTuneDraft.mode === "allowlist" ? (
                      <div style={{ marginTop: 8 }}>
                        <div className="small">提示：这里按 providerId 粒度控制（对 BigModel/Gemini/Cloudflare 的多 key，等价于“按 key”）。</div>
                        <div style={{ height: 8 }} />
                        <div className="row" style={{ flexWrap: "wrap", gap: 10 }}>
                          {summarizeProviders.map((p) => {
                            const on = summarizeAutoTuneDraft.providerIds.includes(p.id);
                            return (
                              <label key={`tune-${p.id}`} className="toggle" title={`tuning for ${p.id}`}>
                                <input
                                  type="checkbox"
                                  checked={on}
                                  disabled={busy}
                                  onChange={(e) => {
                                    const next = new Set(summarizeAutoTuneDraft.providerIds);
                                    if (e.currentTarget.checked) next.add(p.id);
                                    else next.delete(p.id);
                                    setSummarizeAutoTuneDraft((prev) => ({ ...prev, providerIds: Array.from(next) }));
                                  }}
                                />
                                {p.name}
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}
                  </div>

                  <div className="small" style={{ marginTop: 6 }}>
                    提示：如果频繁出现 429/1302，建议降低并发，或在【网络】把“AI 摘要/压缩”的 minIntervalMs 调大（比如 2000~5000）。
                  </div>
                </div>
              </div>

              <div className="modal-actions">
                <button className="modal-cancel" disabled={busy} onClick={() => setBulkOpenPrefsOpen(false)}>
                  取消
                </button>
                <button
                  className="modal-ok"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    setErr("");
                    try {
                      setBulkOpenPrefs(bulkOpenPrefsDraft);
                      saveBulkOpenPrefs(bulkOpenPrefsDraft);
                      setBulkExportPrefs(bulkExportPrefsDraft);
                      saveBulkExportPrefs(bulkExportPrefsDraft);
                      setDigestPrefs(digestPrefsDraft);
                      saveDigestPrefs(digestPrefsDraft);

                      const tuneIds =
                        summarizeAutoTuneDraft.enabled && summarizeAutoTuneDraft.mode === "allowlist"
                          ? summarizeAutoTuneDraft.providerIds
                          : [];
                      await api.aiSetConfig({
                        summarizeAutoTuneEnabled: summarizeAutoTuneDraft.enabled,
                        summarizeAutoTuneProviderIds: tuneIds,
                      });
                      await refreshBootstrap();

                      setBulkOpenPrefsOpen(false);
                      setStatus("已保存批量设置");
                    } catch (e2) {
                      setErr(asErrorMessage(e2));
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  保存
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {modelPickerOpen ? (
          <div className="modal-backdrop" onClick={() => !busy && setModelPickerOpen(false)}>
            <div className="modal" onClick={(e) => e.stopPropagation()}>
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
                          <optgroup label="推荐（更可能免费/更稳）">
                            {modelPickerRecommended.map((m) => (
                              <option key={`rec:${m}`} value={m}>
                                {m}
                              </option>
                            ))}
                          </optgroup>
                          <optgroup label="全部">
                            {modelPickerModels.map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                          </optgroup>
                        </>
                      ) : null}
                    </select>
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
                          setModelPickerModels(list);
                          const rec = (() => {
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
                            const uniq = Array.from(new Set(list.map((x) => x.trim()).filter(Boolean)));
                            uniq.sort((a, b) => score(a) - score(b));
                            return uniq[0] || "";
                          })();
                          if (rec && (!modelPickerDraft.trim() || !list.includes(modelPickerDraft.trim()))) {
                            setModelPickerDraft(rec);
                          }
                          setModelPickerMsg(`已获取 ${list.length} 个模型${rec ? `；已推荐：${rec}` : ""}`);
                        } catch (e2) {
                          setModelPickerErr(asErrorMessage(e2));
                        } finally {
                          setModelPickerLoading(false);
                        }
                      }}
                      title="从该 Provider 拉取可用模型列表（如果 API 支持 /models）。"
                    >
                      {modelPickerLoading ? "刷新中…" : "刷新 models"}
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
                  className="btn-secondary"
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
        </div>

        {mountedPages.assistant ? (
          <div style={{ display: page === "assistant" ? "flex" : "none", flex: 1, minHeight: 0 }}>
            <AiView embedded />
          </div>
        ) : null}
        {mountedPages.vector ? (
          <div style={{ display: page === "vector" ? "flex" : "none", flex: 1, minHeight: 0 }}>
            <VectorView embedded />
          </div>
        ) : null}
        {mountedPages.network ? (
          <div style={{ display: page === "network" ? "flex" : "none", flex: 1, minHeight: 0 }}>
            <NetworkView embedded />
          </div>
        ) : null}
        {page === "universe" ? (
          <div style={{ display: page === "universe" ? "flex" : "none", flex: 1, minHeight: 0 }}>
            <Suspense fallback={<div className="empty">加载中…</div>}>
              <LazyUniverseView embedded libraryIds={selectedLibraryIds} defaultLibraryId={boot?.defaultLibraryId ?? null} />
            </Suspense>
          </div>
        ) : null}
        {mountedPages.license ? (
          <div style={{ display: page === "license" ? "flex" : "none", flex: 1, minHeight: 0 }}>
            <LicenseView embedded />
          </div>
        ) : null}
        {mountedPages.my ? (
          <div style={{ display: page === "my" ? "flex" : "none", flex: 1, minHeight: 0 }}>
            <MyView
              embedded
              section={mySection}
              tutorialId={helpTutorialId}
              layoutMode={layoutMode}
              canAdjustLayout={canAdjustLayout}
              libraryWidth={layoutPrefs.libraryWidth}
              resultsWidth={layoutPrefs.resultsWidth}
              layoutPresets={layoutPresets}
              activeLayoutPresetId={activeLayoutPresetId}
              layoutDirty={layoutDirty}
              onSectionChange={setMySection}
              onTutorialChange={setHelpTutorialId}
              onEnterLayoutMode={enterLayoutMode}
              onResetLayout={resetWorkspaceLayout}
              onApplyLayoutPreset={applyWorkspacePreset}
              onUpdateLayoutPreset={updateWorkspacePreset}
              onAddLayoutPreset={addWorkspacePreset}
              onDeleteLayoutPreset={deleteWorkspacePreset}
              onSaveCurrentLayoutToPreset={saveCurrentWorkspaceLayoutToPreset}
              onResetLayoutPresets={resetWorkspacePresets}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

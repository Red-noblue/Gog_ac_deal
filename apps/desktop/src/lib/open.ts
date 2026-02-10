import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { api } from "./tauri";
import type { OpenUrlRequest } from "./types";

export type OpenMode = "internal" | "external";

export type OpenPrefs = {
  mode: OpenMode;
  /** When internal: reuse one viewer window (otherwise open a new viewer window every time). */
  internalReuse: boolean;
  /** When external: how to open on current platform. "system" means system default. */
  externalKind: string;
  /** When external: app name / exe path / cmd name. Empty when externalKind="system". */
  externalTarget: string;
  /** When external: Chromium profile directory (e.g. "Profile 1"). Optional. */
  externalProfileDirectory: string;
};

// 批量打开：只支持“外置浏览器”（因为一次打开很多页时，内置阅读器不太适合）。
// 注意：它的设置与单个打开分开存储，允许用户分别配置。
export type BulkOpenPrefs = {
  externalKind: string; // "system" | "mac_app" | "win_exe" | "linux_cmd"
  externalTarget: string;
  externalProfileDirectory: string;
};

export type ViewerPayload = {
  url: string;
  title?: string;
  // Optional: when provided, Viewer 可以直接从库里读取“离线正文/摘要”，不依赖网络/系统代理。
  libraryId?: string;
  rowId?: number;
};

const OPEN_PREFS_KEY = "zys_open_prefs_v1";
const BULK_OPEN_PREFS_KEY = "zys_bulk_open_prefs_v1";
const VIEWER_PAYLOAD_KEY_PREFIX = "zys_viewer_payload_v1_";

export function loadOpenPrefs(): OpenPrefs {
  try {
    const raw = localStorage.getItem(OPEN_PREFS_KEY);
    if (!raw) throw new Error("missing");
    const v = JSON.parse(raw) as Partial<OpenPrefs>;
    const mode: OpenMode = v.mode === "external" ? "external" : "internal";
    // Backward compatibility: old versions used `externalOpenWith` (string).
    const legacyOpenWith = (v as any).externalOpenWith;
    const hasLegacy = typeof legacyOpenWith === "string" && legacyOpenWith.trim().length > 0;

    return {
      mode,
      internalReuse: typeof v.internalReuse === "boolean" ? v.internalReuse : true,
      externalKind: typeof v.externalKind === "string" ? v.externalKind : hasLegacy ? guessPlatformKind() : "system",
      externalTarget: typeof v.externalTarget === "string" ? v.externalTarget : hasLegacy ? legacyOpenWith : "",
      externalProfileDirectory: typeof v.externalProfileDirectory === "string" ? v.externalProfileDirectory : "",
    };
  } catch {
    return { mode: "internal", internalReuse: true, externalKind: "system", externalTarget: "", externalProfileDirectory: "" };
  }
}

export function saveOpenPrefs(p: OpenPrefs) {
  try {
    localStorage.setItem(OPEN_PREFS_KEY, JSON.stringify(p));
  } catch {
    // ignore
  }
}

export function loadBulkOpenPrefs(): BulkOpenPrefs {
  try {
    const raw = localStorage.getItem(BULK_OPEN_PREFS_KEY);
    if (!raw) throw new Error("missing");
    const v = JSON.parse(raw) as Partial<BulkOpenPrefs>;
    return {
      externalKind: typeof v.externalKind === "string" ? v.externalKind : "system",
      externalTarget: typeof v.externalTarget === "string" ? v.externalTarget : "",
      externalProfileDirectory: typeof v.externalProfileDirectory === "string" ? v.externalProfileDirectory : "",
    };
  } catch {
    // 首次使用时：默认跟随“单个打开”的外置设置（如果有的话），否则走系统默认浏览器。
    const p = loadOpenPrefs();
    if (p.mode === "external") {
      return {
        externalKind: p.externalKind || "system",
        externalTarget: p.externalTarget || "",
        externalProfileDirectory: p.externalProfileDirectory || "",
      };
    }
    return { externalKind: "system", externalTarget: "", externalProfileDirectory: "" };
  }
}

export function saveBulkOpenPrefs(p: BulkOpenPrefs) {
  try {
    localStorage.setItem(BULK_OPEN_PREFS_KEY, JSON.stringify(p));
  } catch {
    // ignore
  }
}

export function openPrefsSummary(p: OpenPrefs): string {
  if (p.mode === "internal") return p.internalReuse ? "内置阅读器（复用窗口）" : "内置阅读器（每次新开窗口）";
  if (p.externalKind === "system" || !p.externalTarget.trim()) return "外置浏览器（系统默认）";
  const prof = p.externalProfileDirectory.trim() ? `，Profile=${p.externalProfileDirectory.trim()}` : "";
  return `外置浏览器（${p.externalTarget.trim()}${prof}）`;
}

export function bulkOpenPrefsSummary(p: BulkOpenPrefs): string {
  if (p.externalKind === "system" || !p.externalTarget.trim()) return "系统默认浏览器";
  const prof = p.externalProfileDirectory.trim() ? `，Profile=${p.externalProfileDirectory.trim()}` : "";
  return `${p.externalTarget.trim()}${prof}`;
}

export function viewerPayloadKey(windowLabel: string): string {
  return `${VIEWER_PAYLOAD_KEY_PREFIX}${windowLabel}`;
}

export function saveViewerPayload(windowLabel: string, payload: ViewerPayload) {
  try {
    localStorage.setItem(viewerPayloadKey(windowLabel), JSON.stringify(payload));
  } catch {
    // ignore
  }
}

export function loadViewerPayload(windowLabel: string): ViewerPayload | null {
  try {
    const raw = localStorage.getItem(viewerPayloadKey(windowLabel));
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<ViewerPayload>;
    if (!v.url || typeof v.url !== "string") return null;
    return {
      url: v.url,
      title: typeof v.title === "string" ? v.title : undefined,
      libraryId: typeof v.libraryId === "string" ? v.libraryId : undefined,
      rowId: typeof v.rowId === "number" ? v.rowId : undefined,
    };
  } catch {
    return null;
  }
}

export async function openExternal(url: string, prefs?: OpenPrefs) {
  const p = prefs ?? loadOpenPrefs();
  const req: OpenUrlRequest = {
    url,
    kind: p.externalKind && p.externalKind !== "system" && p.externalTarget.trim() ? p.externalKind : "system",
    target: p.externalTarget.trim() ? p.externalTarget.trim() : undefined,
    profileDirectory: p.externalProfileDirectory.trim() ? p.externalProfileDirectory.trim() : undefined,
    newWindow: true,
  };
  await api.systemOpenUrl(req);
}

export async function openExternalBulk(url: string, prefs?: BulkOpenPrefs) {
  const p = prefs ?? loadBulkOpenPrefs();
  const req: OpenUrlRequest = {
    url,
    kind: p.externalKind && p.externalKind !== "system" && p.externalTarget.trim() ? p.externalKind : "system",
    target: p.externalTarget.trim() ? p.externalTarget.trim() : undefined,
    profileDirectory: p.externalProfileDirectory.trim() ? p.externalProfileDirectory.trim() : undefined,
    newWindow: true,
  };
  await api.systemOpenUrl(req);
}

export async function openExternalBulkMany(urls: string[], prefs?: BulkOpenPrefs) {
  const p = prefs ?? loadBulkOpenPrefs();
  const req = {
    urls,
    kind: p.externalKind && p.externalKind !== "system" && p.externalTarget.trim() ? p.externalKind : "system",
    target: p.externalTarget.trim() ? p.externalTarget.trim() : undefined,
    profileDirectory: p.externalProfileDirectory.trim() ? p.externalProfileDirectory.trim() : undefined,
    newWindow: true, // one window, many tabs (best-effort; backend handles per-OS behavior)
  };
  await api.systemOpenUrls(req);
}

function viewerAppUrl(): string {
  const u = new URL(window.location.href);
  u.searchParams.set("view", "viewer");
  u.searchParams.set("ts", String(Date.now()));
  return u.toString();
}

export async function openInternalViewer(payload: ViewerPayload, opts?: { forceNewWindow?: boolean }) {
  const prefs = loadOpenPrefs();
  const forceNew = !!opts?.forceNewWindow;

  const label = forceNew || !prefs.internalReuse ? `viewer-${Date.now()}` : "viewer";
  saveViewerPayload(label, payload);

  const existing = await WebviewWindow.getByLabel(label);
  if (existing) {
    try {
      await existing.show();
      await existing.setFocus();
      await existing.emit("zys:viewer-load", payload);
    } catch {
      // ignore
    }
    return;
  }

  const win = new WebviewWindow(label, {
    url: viewerAppUrl(),
    title: "对话阅读器",
    width: 1100,
    height: 820,
  });

  win.once("tauri://created", async () => {
    try {
      await win.emit("zys:viewer-load", payload);
    } catch {
      // ignore
    }
  });
}

export async function openByDefault(payload: ViewerPayload) {
  const prefs = loadOpenPrefs();
  if (prefs.mode === "external") {
    await openExternal(payload.url, prefs);
    return;
  }
  await openInternalViewer(payload);
}

export function guessPlatformKind(): string {
  const ua = navigator.userAgent || "";
  if (/Windows/i.test(ua)) return "win_exe";
  if (/Mac OS X|Macintosh/i.test(ua)) return "mac_app";
  return "linux_cmd";
}

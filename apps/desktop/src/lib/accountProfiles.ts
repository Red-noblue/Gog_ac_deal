import type { OpenPrefs } from "./open";

// Gemini 账号(label) -> 浏览器 Profile 的映射（用于“指定账号打开”）。
//
// 设计说明：
// - URL 本身无法指定 Google 账号；只能通过浏览器 Profile/用户数据目录隔离 Cookie 实现。
// - 我们把“Gemini 导出记录里的 account 字段”映射到 “Chromium profile directory（Default / Profile 1 …）”。
// - 三态：
//   - 未设置映射：跟随“全局打开设置”里的 Profile（openPrefs.externalProfileDirectory）
//   - 映射为 ""：强制“不指定 Profile”（让浏览器自行决定默认 Profile）
//   - 映射为 "Profile 1"：强制使用指定 Profile

type StoreV1 = {
  version: 1;
  // key: `${kind}::${target}`
  maps: Record<string, Record<string, string>>;
};

const KEY = "zys_account_profile_maps_v1";

function norm(s: string | undefined | null): string {
  return (s ?? "").trim();
}

function browserKey(kind: string, target: string): string {
  return `${norm(kind) || "system"}::${norm(target)}`;
}

function loadStore(): StoreV1 {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { version: 1, maps: {} };
    const v = JSON.parse(raw) as Partial<StoreV1>;
    if (v.version !== 1 || !v.maps || typeof v.maps !== "object") return { version: 1, maps: {} };
    return { version: 1, maps: v.maps as StoreV1["maps"] };
  } catch {
    return { version: 1, maps: {} };
  }
}

function saveStore(st: StoreV1) {
  try {
    localStorage.setItem(KEY, JSON.stringify(st));
  } catch {
    // ignore
  }
}

export type AccountProfileChoice = { kind: "inherit" } | { kind: "override"; profileDirectory: string };

export function loadAccountProfileMap(kind: string, target: string): Record<string, string> {
  const k = norm(kind);
  const t = norm(target);
  if (!k || k === "system" || !t) return {};
  const st = loadStore();
  return st.maps[browserKey(k, t)] ?? {};
}

export function getAccountProfileChoice(prefs: Pick<OpenPrefs, "externalKind" | "externalTarget">, account: string): AccountProfileChoice {
  const kind = norm(prefs.externalKind);
  const target = norm(prefs.externalTarget);
  const acc = norm(account);
  if (!acc || !kind || kind === "system" || !target) return { kind: "inherit" };

  const map = loadAccountProfileMap(kind, target);
  if (!Object.prototype.hasOwnProperty.call(map, acc)) return { kind: "inherit" };
  return { kind: "override", profileDirectory: map[acc] ?? "" };
}

export function setAccountProfileChoice(
  prefs: Pick<OpenPrefs, "externalKind" | "externalTarget">,
  account: string,
  choice: AccountProfileChoice,
): Record<string, string> {
  const kind = norm(prefs.externalKind);
  const target = norm(prefs.externalTarget);
  const acc = norm(account);
  if (!acc || !kind || kind === "system" || !target) return {};

  const st = loadStore();
  const key = browserKey(kind, target);
  const map = { ...(st.maps[key] ?? {}) };
  if (choice.kind === "inherit") {
    delete map[acc];
  } else {
    map[acc] = norm(choice.profileDirectory); // empty string means "force none"
  }
  st.maps[key] = map;
  saveStore(st);
  return map;
}

export function clearAccountProfileMap(prefs: Pick<OpenPrefs, "externalKind" | "externalTarget">) {
  const kind = norm(prefs.externalKind);
  const target = norm(prefs.externalTarget);
  if (!kind || kind === "system" || !target) return;
  const st = loadStore();
  delete st.maps[browserKey(kind, target)];
  saveStore(st);
}

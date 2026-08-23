// Licensing client helpers (backend URL + license key + device fingerprint + API wrappers).

import { isTauri } from "@tauri-apps/api/core";
import { api } from "./tauri";

export type LicensePrefs = {
  baseUrl: string;
};

export type LicenseEntitlement = null | {
  plan: string;
  status: string;
  currentPeriodEnd: string | null;
  graceUntil: string | null;
};

export type LicenseSlotsResponse = {
  serverTime: string;
  entitlement: LicenseEntitlement;
  slots: Array<{
    slotNo: number;
    deviceId: string | null;
    deviceName: string | null;
    platform: string | null;
    lastCheckinAt: string | null;
    lastChangedAt: string | null;
    nextChangeAt: string | null;
  }>;
};

export type LicenseBindResponse = {
  ticket: string;
  expiresAt: string;
  graceUntil: string;
  inGrace: boolean;
  slotNo: number;
  deviceId: string;
  nextChangeAt: string | null;
};

export type LicenseUnbindResponse = {
  ok: boolean;
  inGrace: boolean;
  nextChangeAt: string | null;
};

export type LicenseCheckinResponse = {
  ticket: string;
  expiresAt: string;
  graceUntil: string;
  inGrace: boolean;
};

export type PaymentInfoResponse = {
  buyUrl: string | null;
  providers?: string[];
  providerLabels?: Record<string, string>;
  xunhu?: { channels: string[] };
  products?: Array<{
    id: string;
    title: string;
    totalFee: string;
    currency: string;
    periodDays: number | null;
  }>;
  create?: { provider?: string | null; path: string; requiredFields: string[] };
  order?: { path: string; requiredFields: string[] };
  claim: { path: string; requiredFields: string[] };
};

export type PaymentClaimResponse = {
  ok: boolean;
  customerId: string;
  licenseKey: string;
  licenseKeyLast4: string;
  entitlement: LicenseEntitlement;
};

export type PaymentCreateResponse = {
  ok: boolean;
  provider: string;
  channel: string;
  productId: string;
  totalFee: string;
  currency: string;
  orderId: string;
  syncKey?: string;
  pay: { qr: string | null; payUrl: string | null };
  expiresAt?: string;
  claim: { provider: string; orderId: string; path: string };
};

export type PaymentOrderResponse = {
  ok: boolean;
  provider: string;
  orderId: string;
  status: string; // pending/paid/refunded
  createdAt: string;
  paidAt: string | null;
  claimedAt: string | null;
  claimCount: number;
  productId: string | null;
  periodDays: number | null;
  canClaim: boolean;
};

const PREFS_KEY = "zys_license_prefs_v1";
const LICENSE_KEY_KEY = "zys_license_key_v1";
const FINGERPRINT_KEY = "zys_device_fingerprint_v1";
const TICKET_KEY = "zys_license_ticket_v1";
const TICKET_JWKS_CACHE_KEY = "zys_license_ticket_jwks_cache_v1";

const DEFAULT_BASE_URL = import.meta.env.DEV ? "http://127.0.0.1:8787" : "";

function emitClientEvent(name: string) {
  try {
    window.dispatchEvent(new Event(name));
  } catch {
    // ignore
  }
}

export function loadLicensePrefs(): LicensePrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { baseUrl: DEFAULT_BASE_URL };
    const v = JSON.parse(raw) as Partial<LicensePrefs>;
    return { baseUrl: String(v.baseUrl || DEFAULT_BASE_URL) };
  } catch {
    return { baseUrl: DEFAULT_BASE_URL };
  }
}

export function saveLicensePrefs(p: LicensePrefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    // ignore
  }
}

export function loadLicenseKey(): string {
  try {
    return (localStorage.getItem(LICENSE_KEY_KEY) || "").trim();
  } catch {
    return "";
  }
}

export function saveLicenseKey(k: string) {
  try {
    localStorage.setItem(LICENSE_KEY_KEY, (k || "").trim());
  } catch {
    // ignore
  }
}

export function loadOrCreateFingerprint(): string {
  try {
    const existing = (localStorage.getItem(FINGERPRINT_KEY) || "").trim();
    if (existing) return existing;
    const fp = crypto.randomUUID();
    localStorage.setItem(FINGERPRINT_KEY, fp);
    return fp;
  } catch {
    // Worst-case fallback: volatile fingerprint.
    return crypto.randomUUID();
  }
}

export function loadTicket(): string {
  try {
    return (localStorage.getItem(TICKET_KEY) || "").trim();
  } catch {
    return "";
  }
}

export function saveTicket(ticket: string) {
  try {
    localStorage.setItem(TICKET_KEY, (ticket || "").trim());
    emitClientEvent("zys:license-ticket-changed");
  } catch {
    // ignore
  }
}

type JwksCache = { fetchedAt: number; jwks: { keys: JsonWebKey[] } };

function loadJwksCache(): JwksCache | null {
  try {
    const raw = (localStorage.getItem(TICKET_JWKS_CACHE_KEY) || "").trim();
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<JwksCache>;
    if (!v || typeof v !== "object") return null;
    const fetchedAt = Number((v as any).fetchedAt || 0);
    const jwks = (v as any).jwks;
    if (!fetchedAt || !jwks || !Array.isArray(jwks.keys)) return null;
    return { fetchedAt, jwks } as JwksCache;
  } catch {
    return null;
  }
}

function saveJwksCache(cache: JwksCache) {
  try {
    localStorage.setItem(TICKET_JWKS_CACHE_KEY, JSON.stringify(cache));
    emitClientEvent("zys:license-jwks-changed");
  } catch {
    // ignore
  }
}

function base64UrlToBytes(s: string): Uint8Array {
  const norm = (s || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.length % 4 === 0 ? norm : norm + "=".repeat(4 - (norm.length % 4));
  const bin = atob(pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function utf8Decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function safeJsonParse<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export type LocalTicketStatus =
  | {
      ok: true;
      verified: boolean | null; // null means "not verified (no cached JWKS)"
      claims: {
        sub: string;
        plan: "pro" | "free";
        slot: number;
        deviceId: string;
        fp: string;
        iat: string;
        exp: string;
        graceUntil: string;
      };
      nowIso: string;
      expiresAtMs: number;
      graceUntilMs: number;
      expired: boolean;
      inGrace: boolean;
    }
  | {
      ok: false;
      verified: boolean | null;
      error: string;
    };

function parseTicket(ticket: string): null | {
  header: { alg?: string; typ?: string; kid?: string };
  payload: any;
  signingInput: string;
  sigBytes: Uint8Array;
} {
  const raw = (ticket || "").trim();
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  const header = safeJsonParse<any>(utf8Decode(base64UrlToBytes(h))) || {};
  const payload = safeJsonParse<any>(utf8Decode(base64UrlToBytes(p)));
  if (!payload) return null;
  return { header, payload, signingInput: `${h}.${p}`, sigBytes: base64UrlToBytes(s) };
}

async function verifyTicketEs256(ticket: string, jwks: { keys: JsonWebKey[] }): Promise<boolean> {
  const parsed = parseTicket(ticket);
  if (!parsed) return false;
  const { header, signingInput, sigBytes } = parsed;
  const kid = String(header.kid || "");
  const alg = String(header.alg || "");
  if (alg && alg !== "ES256") return false;

  const key = jwks.keys.find((k) => String((k as any).kid || "") === kid) || jwks.keys[0];
  if (!key) return false;

  const cryptoKey = await crypto.subtle.importKey("jwk", key, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    cryptoKey,
    sigBytes,
    new TextEncoder().encode(signingInput)
  );
  return !!ok;
}

export function loadLocalTicketStatus(): LocalTicketStatus {
  const ticket = loadTicket();
  const parsed = parseTicket(ticket);
  if (!parsed) return { ok: false, verified: null, error: "本地没有票据（请先绑定/续签）" };

  const c = parsed.payload as any;
  const expMs = Date.parse(String(c.exp || ""));
  const graceMs = Date.parse(String(c.graceUntil || ""));
  if (!expMs || !graceMs) return { ok: false, verified: null, error: "票据字段不完整（exp/graceUntil）" };

  const nowIso = new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const expired = nowMs > expMs;
  const inGrace = expired && nowMs <= graceMs;

  return {
    ok: true,
    verified: null,
    claims: {
      sub: String(c.sub || ""),
      plan: (String(c.plan || "free") as any) === "pro" ? "pro" : "free",
      slot: Number(c.slot || 0),
      deviceId: String(c.deviceId || ""),
      fp: String(c.fp || ""),
      iat: String(c.iat || ""),
      exp: String(c.exp || ""),
      graceUntil: String(c.graceUntil || ""),
    },
    nowIso,
    expiresAtMs: expMs,
    graceUntilMs: graceMs,
    expired,
    inGrace,
  };
}

async function apiFetchJson<T>(
  prefs: LicensePrefs,
  licenseKey: string,
  path: string,
  opts?: { method?: string; body?: unknown }
): Promise<T> {
  const baseUrl = (prefs.baseUrl || "").replace(/\/+$/, "");
  if (!baseUrl) throw new Error("未设置后端地址（baseUrl）");
  if (!licenseKey) throw new Error("未填写 license key");

  const method = opts?.method || "GET";

  // In Tauri, route through Rust so we can honor per-module proxy profiles (manual/system/direct).
  if (isTauri()) {
    return await api.licenseFetchJson<T>({
      baseUrl,
      path,
      method,
      licenseKey,
      body: opts?.body,
    });
  }

  // Web/dev fallback: use browser fetch.
  const body = opts?.body ? JSON.stringify(opts.body) : undefined;
  const resp = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-license-key": licenseKey,
    },
    body,
  });

  const data = (await resp.json().catch(() => ({}))) as any;
  if (!resp.ok) {
    const msg = String(data?.error || `HTTP ${resp.status}`);
    const meta = data?.meta ? ` | meta=${JSON.stringify(data.meta)}` : "";
    throw new Error(`${msg}${meta}`);
  }
  return data as T;
}

async function apiFetchJsonNoAuth<T>(
  prefs: LicensePrefs,
  path: string,
  opts?: { method?: string; body?: unknown }
): Promise<T> {
  const baseUrl = (prefs.baseUrl || "").replace(/\/+$/, "");
  if (!baseUrl) throw new Error("未设置后端地址（baseUrl）");

  const method = opts?.method || "GET";

  // In Tauri, route through Rust so we can honor per-module proxy profiles (manual/system/direct).
  if (isTauri()) {
    return await api.licenseFetchJson<T>({
      baseUrl,
      path,
      method,
      body: opts?.body,
    });
  }

  // Web/dev fallback: use browser fetch.
  const body = opts?.body ? JSON.stringify(opts.body) : undefined;
  const resp = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
    },
    body,
  });

  const data = (await resp.json().catch(() => ({}))) as any;
  if (!resp.ok) {
    const msg = String(data?.error || `HTTP ${resp.status}`);
    const meta = data?.meta ? ` | meta=${JSON.stringify(data.meta)}` : "";
    throw new Error(`${msg}${meta}`);
  }
  return data as T;
}

export const licenseApi = {
  health: (prefs: LicensePrefs) => apiFetchJsonNoAuth<{ ok?: boolean }>(prefs, "/health"),
  jwks: (prefs: LicensePrefs) => apiFetchJsonNoAuth<{ keys: JsonWebKey[] }>(prefs, "/.well-known/jwks.json"),
  slots: (prefs: LicensePrefs, licenseKey: string) => apiFetchJson<LicenseSlotsResponse>(prefs, licenseKey, "/v1/license/slots"),
  bind: (prefs: LicensePrefs, licenseKey: string, req: { slotNo: number; fingerprint: string; deviceName: string; platform?: string }) =>
    apiFetchJson<LicenseBindResponse>(prefs, licenseKey, "/v1/license/bind", { method: "POST", body: req }),
  unbind: (prefs: LicensePrefs, licenseKey: string, req: { slotNo: number }) =>
    apiFetchJson<LicenseUnbindResponse>(prefs, licenseKey, "/v1/license/unbind", { method: "POST", body: req }),
  checkin: (prefs: LicensePrefs, licenseKey: string, req: { fingerprint: string }) =>
    apiFetchJson<LicenseCheckinResponse>(prefs, licenseKey, "/v1/license/checkin", { method: "POST", body: req }),
  paymentInfo: (prefs: LicensePrefs) => apiFetchJsonNoAuth<PaymentInfoResponse>(prefs, "/v1/payment/info"),
  paymentCreate: (prefs: LicensePrefs, req: { provider: string; channel: string; productId: string; email?: string }) =>
    apiFetchJsonNoAuth<PaymentCreateResponse>(prefs, "/v1/payment/create", { method: "POST", body: req }),
  paymentOrder: (prefs: LicensePrefs, req: { provider: string; orderId: string; sync?: boolean; syncKey?: string }) => {
    const qp = new URLSearchParams();
    qp.set("provider", req.provider);
    qp.set("orderId", req.orderId);
    if (req.sync) qp.set("sync", "1");
    if (req.syncKey) qp.set("syncKey", req.syncKey);
    return apiFetchJsonNoAuth<PaymentOrderResponse>(prefs, `/v1/payment/order?${qp.toString()}`);
  },
  paymentClaim: (prefs: LicensePrefs, req: { provider: string; orderId: string; email?: string; syncKey?: string }) =>
    apiFetchJsonNoAuth<PaymentClaimResponse>(prefs, "/v1/payment/claim", { method: "POST", body: req }),
};

export async function refreshJwksCache(prefs: LicensePrefs): Promise<void> {
  const jwks = await licenseApi.jwks(prefs);
  saveJwksCache({ fetchedAt: Date.now(), jwks });
}

export async function verifyLocalTicketWithCache(): Promise<LocalTicketStatus> {
  const base = loadLocalTicketStatus();
  if (!base.ok) return base;

  const cache = loadJwksCache();
  if (!cache) return base; // verified stays null

  try {
    const ticket = loadTicket();
    const ok = await verifyTicketEs256(ticket, cache.jwks);
    return { ...base, verified: ok };
  } catch {
    return { ...base, verified: false };
  }
}

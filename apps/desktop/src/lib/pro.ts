// Pro gate helpers (V1).
// - Source of truth: local ticket (JWS) + offline signature verification using cached JWKS.
// - Goal: avoid hard-requiring server auth for every high-value feature while still having a strong
//   "proof of Pro" when the public key cache is available.

import {
  loadLicensePrefs,
  loadLocalTicketStatus,
  refreshJwksCache,
  verifyLocalTicketWithCache,
  type LocalTicketStatus,
} from "./license";

export type ProGate = {
  allowed: boolean;
  reason: string;
  ticket: LocalTicketStatus;
};

export function evaluateProGate(ticket: LocalTicketStatus): ProGate {
  if (!ticket.ok) {
    return { allowed: false, reason: `未解锁 Pro：${ticket.error}`, ticket };
  }

  if (ticket.claims.plan !== "pro") {
    return { allowed: false, reason: `当前票据不是 Pro（plan=${ticket.claims.plan}）`, ticket };
  }

  if (ticket.expired && !ticket.inGrace) {
    return { allowed: false, reason: "本地票据已过期：请联网 check-in 续签", ticket };
  }

  if (ticket.verified === null) {
    return { allowed: false, reason: "本地票据未验签：请在“授权”页刷新一次以缓存公钥（JWKS）", ticket };
  }

  if (ticket.verified === false) {
    return { allowed: false, reason: "本地票据验签失败：票据可能被篡改（建议重新绑定/续签）", ticket };
  }

  return { allowed: true, reason: ticket.inGrace ? "Pro（宽限期）" : "Pro", ticket };
}

export function loadProGateSync(): ProGate {
  return evaluateProGate(loadLocalTicketStatus());
}

export async function refreshProGate(): Promise<ProGate> {
  // Best-effort: refresh JWKS cache so verification can succeed offline later.
  try {
    const prefs = loadLicensePrefs();
    if ((prefs.baseUrl || "").trim()) {
      await refreshJwksCache(prefs);
    }
  } catch {
    // ignore
  }

  try {
    const v = await verifyLocalTicketWithCache();
    return evaluateProGate(v);
  } catch {
    return evaluateProGate(loadLocalTicketStatus());
  }
}

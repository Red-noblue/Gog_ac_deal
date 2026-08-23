export type DigestPrefs = {
  /** Picked provider IDs (from `ai_summarize_providers`). Empty => use all available. */
  providerIds: string[];
  /** 0 => auto (min(available, networkProfile.maxConcurrency)) */
  maxConcurrency: number;
};

const KEY = "zys_digest_prefs_v1";

export function loadDigestPrefs(): DigestPrefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) throw new Error("missing");
    const v = JSON.parse(raw) as Partial<DigestPrefs>;
    const ids = Array.isArray(v.providerIds) ? v.providerIds.filter((x) => typeof x === "string") : [];
    return {
      providerIds: ids,
      maxConcurrency: typeof v.maxConcurrency === "number" ? v.maxConcurrency : 0,
    };
  } catch {
    return { providerIds: [], maxConcurrency: 0 };
  }
}

export function saveDigestPrefs(p: DigestPrefs) {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    // ignore
  }
}

export function digestPrefsSummary(p: DigestPrefs): string {
  const n = p.providerIds?.length ?? 0;
  const conc = p.maxConcurrency && p.maxConcurrency > 0 ? String(p.maxConcurrency) : "自动";
  return `API=${n > 0 ? n : "全部"}；并发=${conc}`;
}


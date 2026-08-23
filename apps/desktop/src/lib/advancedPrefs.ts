// 高级设置（localStorage）
//
// 说明：
// - 这类设置是“体验/实验”类偏好，不属于库数据；默认保存在本机 localStorage。
// - 未来如果需要跨设备同步，再考虑迁移到后端 AppStore 或导出/导入。

export type AdvancedPrefs = {
  // 默认关闭：用户手动在高级设置中开启后，搜索页才显示 Tantivy 关键词引擎选项。
  enableTantivyKeywordEngine: boolean;
  // 默认关闭：用户手动在高级设置中开启后，搜索页才显示 Meilisearch 关键词引擎选项（需额外启动/构建索引）。
  enableMeilisearchKeywordEngine: boolean;
  // 搜索结果上限（跨库合并后截断）。默认 200（与后端 clamp 对齐）。
  searchLimit: number;
};

const KEY = "zys_advanced_prefs_v1";

const DEFAULT: AdvancedPrefs = {
  enableTantivyKeywordEngine: false,
  enableMeilisearchKeywordEngine: false,
  searchLimit: 200,
};

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}

export function loadAdvancedPrefs(): AdvancedPrefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULT };
    const obj = JSON.parse(raw) as Partial<AdvancedPrefs>;
    return {
      enableTantivyKeywordEngine: !!obj.enableTantivyKeywordEngine,
      enableMeilisearchKeywordEngine: !!obj.enableMeilisearchKeywordEngine,
      searchLimit: clampInt(obj.searchLimit, 20, 200, DEFAULT.searchLimit),
    };
  } catch {
    return { ...DEFAULT };
  }
}

export function saveAdvancedPrefs(p: AdvancedPrefs) {
  const next: AdvancedPrefs = {
    enableTantivyKeywordEngine: !!p.enableTantivyKeywordEngine,
    enableMeilisearchKeywordEngine: !!p.enableMeilisearchKeywordEngine,
    searchLimit: clampInt(p.searchLimit, 20, 200, DEFAULT.searchLimit),
  };
  localStorage.setItem(KEY, JSON.stringify(next));
}

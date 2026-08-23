// 本模块维护搜索工作区栏宽、可编辑布局预设和本机持久化格式。
export type WorkspaceLayout = {
  libraryWidth: number;
  resultsWidth: number;
};

export type WorkspaceLayoutPreset = WorkspaceLayout & {
  id: string;
  name: string;
  builtIn: boolean;
};

export const WORKSPACE_LAYOUT_KEY = "zys_workspace_layout_v1";
export const WORKSPACE_PRESETS_KEY = "zys_workspace_layout_presets_v1";
export const WORKSPACE_ACTIVE_PRESET_KEY = "zys_workspace_layout_active_preset_v1";

export const WORKSPACE_LIMITS = {
  libraryMin: 220,
  libraryMax: 460,
  resultsMin: 280,
  resultsMax: 680,
  detailMin: 300,
} as const;

export const DEFAULT_WORKSPACE_LAYOUT: WorkspaceLayout = { libraryWidth: 320, resultsWidth: 400 };

export const DEFAULT_WORKSPACE_PRESETS: WorkspaceLayoutPreset[] = [
  { id: "balanced", name: "均衡", libraryWidth: 320, resultsWidth: 400, builtIn: true },
  { id: "results", name: "结果优先", libraryWidth: 260, resultsWidth: 540, builtIn: true },
  { id: "reading", name: "阅读优先", libraryWidth: 250, resultsWidth: 320, builtIn: true },
  { id: "custom", name: "我的布局", libraryWidth: 340, resultsWidth: 440, builtIn: true },
];

export function clampLayoutNumber(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function normalizeWorkspaceLayout(value: Partial<WorkspaceLayout>): WorkspaceLayout {
  return {
    libraryWidth: clampLayoutNumber(Number(value.libraryWidth) || DEFAULT_WORKSPACE_LAYOUT.libraryWidth, WORKSPACE_LIMITS.libraryMin, WORKSPACE_LIMITS.libraryMax),
    resultsWidth: clampLayoutNumber(Number(value.resultsWidth) || DEFAULT_WORKSPACE_LAYOUT.resultsWidth, WORKSPACE_LIMITS.resultsMin, WORKSPACE_LIMITS.resultsMax),
  };
}

export function loadWorkspaceLayout(): WorkspaceLayout {
  try {
    return normalizeWorkspaceLayout(JSON.parse(localStorage.getItem(WORKSPACE_LAYOUT_KEY) || "{}"));
  } catch {
    return { ...DEFAULT_WORKSPACE_LAYOUT };
  }
}

export function saveWorkspaceLayout(value: WorkspaceLayout) {
  try {
    localStorage.setItem(WORKSPACE_LAYOUT_KEY, JSON.stringify(normalizeWorkspaceLayout(value)));
  } catch {
    // ignore
  }
}

export function loadWorkspacePresets(): WorkspaceLayoutPreset[] {
  try {
    const raw = JSON.parse(localStorage.getItem(WORKSPACE_PRESETS_KEY) || "[]") as Partial<WorkspaceLayoutPreset>[];
    if (!Array.isArray(raw) || raw.length === 0) return cloneDefaultPresets();
    const presets = raw
      .filter((item) => typeof item?.id === "string" && typeof item?.name === "string")
      .map((item) => ({
        id: String(item.id),
        name: String(item.name).trim().slice(0, 24) || "未命名预设",
        builtIn: DEFAULT_WORKSPACE_PRESETS.some((preset) => preset.id === item.id),
        ...normalizeWorkspaceLayout(item),
      }));
    for (const fallback of DEFAULT_WORKSPACE_PRESETS) {
      if (!presets.some((item) => item.id === fallback.id)) presets.push({ ...fallback });
    }
    return presets;
  } catch {
    return cloneDefaultPresets();
  }
}

export function saveWorkspacePresets(value: WorkspaceLayoutPreset[]) {
  try {
    localStorage.setItem(WORKSPACE_PRESETS_KEY, JSON.stringify(value));
  } catch {
    // ignore
  }
}

export function loadActiveWorkspacePresetId() {
  try {
    return localStorage.getItem(WORKSPACE_ACTIVE_PRESET_KEY) || "balanced";
  } catch {
    return "balanced";
  }
}

export function saveActiveWorkspacePresetId(id: string | null) {
  try {
    if (id) localStorage.setItem(WORKSPACE_ACTIVE_PRESET_KEY, id);
    else localStorage.removeItem(WORKSPACE_ACTIVE_PRESET_KEY);
  } catch {
    // ignore
  }
}

export function cloneDefaultPresets() {
  return DEFAULT_WORKSPACE_PRESETS.map((preset) => ({ ...preset }));
}

export function createWorkspacePresetId() {
  return `preset-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

// UniverseView: 星云宇宙（Graph View 风格）视图（V0：先渲染 demo 引擎，后续接真实数据与配置面板）

import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { api } from "../lib/tauri";
import type { BootstrapResponse, LibraryInfo } from "../lib/types";
import {
  UNIVERSE_QUALITY_PRESETS,
  UNIVERSE_QUALITY_PRESET_ORDER,
  UNIVERSE_SCENE_PRESETS,
  UNIVERSE_SCENE_PRESET_ORDER,
  createUniverseEngine,
  type NebulaStyleMode,
  type UniverseEngine,
  type UniverseEngineConfig,
  type UniverseQualityPresetId,
  type UniverseScenePresetId,
  type UniverseScene,
  type UniverseSceneCacheV1,
} from "../../../../packages/universe-engine/src";

type DegradeStepKey = "maxPixelRatio" | "bloomDownsample" | "stars" | "points" | "bloomStrength";

type AutoDegradeStep = {
  key: DegradeStepKey;
  enabled: boolean;
  priority: number; // smaller = earlier
  min: number;
  // For maxPixelRatio / bloomStrength: subtract step.
  step?: number;
  // For stars / points: multiply by factor (<1).
  factor?: number;
};

type AutoDegradeCfg = {
  targetFps: number;
  streakMs: number;
  cooldownMs: number;
  steps: AutoDegradeStep[];
};

const AUTO_DEGRADE_CFG_KEY = "zys_universe_auto_degrade_cfg_v1";
const AUTO_DEGRADE_ENABLED_KEY = "zys_universe_auto_degrade_enabled_v1";
const UNIVERSE_PERF_PRESET_KEY = "zys_universe_perf_preset_v1";
const UNIVERSE_SCENE_PRESET_KEY = "zys_universe_scene_preset_v1";
const UNIVERSE_REBUILD_DEBOUNCE_KEY = "zys_universe_rebuild_debounce_ms_v1";
const UNIVERSE_REBUILD_CHUNK_MS_KEY = "zys_universe_rebuild_chunk_ms_v1";
const UNIVERSE_LIB_IDS_KEY = "zys_universe_library_ids_v1";
const UNIVERSE_SCENE_LIMIT_KEY = "zys_universe_scene_limit_v1";
const UNIVERSE_BG_GALAXIES_KEY = "zys_universe_bg_galaxies_v1";
const UNIVERSE_TOPICS_STRATEGY_KEY = "zys_universe_topics_strategy_v1";
const UNIVERSE_TAG_TOPIC_WEIGHT_KEY = "zys_universe_tag_topic_weight_v1";
const UNIVERSE_TAG_TOPIC_MAX_KEY = "zys_universe_tag_topic_max_v1";
const UNIVERSE_AUTO_BUILD_KEY = "zys_universe_auto_build_v1";
const UNIVERSE_AUTO_BUILD_IDLE_MS_KEY = "zys_universe_auto_build_idle_ms_v1";
const UNIVERSE_AUTO_BUILD_COOLDOWN_MS_KEY = "zys_universe_auto_build_cooldown_ms_v1";
const UNIVERSE_BUILD_THROTTLE_BUDGET_MS_KEY = "zys_universe_build_throttle_budget_ms_v1";
const UNIVERSE_BUILD_THROTTLE_CHECK_EVERY_KEY = "zys_universe_build_throttle_check_every_v1";
const UNIVERSE_BUILD_ADAPTIVE_CPU_MAX_PCT_KEY = "zys_universe_build_adaptive_cpu_max_pct_v1";
const UNIVERSE_BUILD_ADAPTIVE_CPU_HYSTERESIS_PCT_KEY = "zys_universe_build_adaptive_cpu_hysteresis_pct_v1";
const UNIVERSE_BUILD_ADAPTIVE_CPU_CHECK_EVERY_MS_KEY = "zys_universe_build_adaptive_cpu_check_every_ms_v1";
const UNIVERSE_BUILD_ADAPTIVE_CPU_SLEEP_SLICE_MS_KEY = "zys_universe_build_adaptive_cpu_sleep_slice_ms_v1";

type TopicsStrategy = "keywords_only" | "keywords_plus_tags" | "keywords_boost_tags" | "tags_only";

type UniverseBuildStatus = {
  running: boolean;
  message: string;
  startedAt: string;
  finishedAt: string;
  currentLibraryId: string;
  doneLibraries: number;
  totalLibraries: number;
};

const DEFAULT_AUTO_DEGRADE_CFG: AutoDegradeCfg = {
  // Aim for smooth interaction; users can dial up quality manually.
  targetFps: 60,
  streakMs: 900,
  cooldownMs: 700,
  steps: [
    { key: "maxPixelRatio", enabled: true, priority: 1, min: 0.85, step: 0.25 },
    // Bloom is one of the biggest GPU costs; downsample it before reducing geometry.
    { key: "bloomDownsample", enabled: true, priority: 2, min: 0.45, step: 0.1 },
    { key: "stars", enabled: true, priority: 3, min: 25_000, factor: 0.85 },
    { key: "points", enabled: true, priority: 4, min: 8_000, factor: 0.85 },
    // Allow disabling bloom entirely (sprites already glow).
    { key: "bloomStrength", enabled: true, priority: 5, min: 0.0, step: 0.15 },
  ],
};

function clamp(n: number, a: number, b: number) {
  return Math.max(a, Math.min(b, n));
}

function systemDefaultAutoDegradeCfg(): AutoDegradeCfg {
  const tier = detectPerfPresetId();
  if (tier === "ultra" || tier === "high") return DEFAULT_AUTO_DEGRADE_CFG;
  if (tier === "medium") {
    return {
      ...DEFAULT_AUTO_DEGRADE_CFG,
      targetFps: 58,
      steps: DEFAULT_AUTO_DEGRADE_CFG.steps.map((s) => {
        if (s.key === "maxPixelRatio") return { ...s, min: 0.8, step: 0.25 };
        if (s.key === "bloomDownsample") return { ...s, min: 0.4, step: 0.1 };
        if (s.key === "stars") return { ...s, min: 22_000, factor: 0.86 };
        if (s.key === "points") return { ...s, min: 7_000, factor: 0.86 };
        if (s.key === "bloomStrength") return { ...s, min: 0.0, step: 0.15 };
        return s;
      }),
    };
  }
  // low
  return {
    ...DEFAULT_AUTO_DEGRADE_CFG,
    targetFps: 55,
    streakMs: 800,
    steps: DEFAULT_AUTO_DEGRADE_CFG.steps.map((s) => {
      if (s.key === "maxPixelRatio") return { ...s, min: 0.7, step: 0.25 };
      if (s.key === "bloomDownsample") return { ...s, min: 0.35, step: 0.1 };
      if (s.key === "stars") return { ...s, min: 18_000, factor: 0.84 };
      if (s.key === "points") return { ...s, min: 6_000, factor: 0.84 };
      if (s.key === "bloomStrength") return { ...s, min: 0.0, step: 0.15 };
      return s;
    }),
  };
}

function loadAutoDegradeCfg(): AutoDegradeCfg {
  try {
    const raw = localStorage.getItem(AUTO_DEGRADE_CFG_KEY);
    if (!raw) return systemDefaultAutoDegradeCfg();
    const obj = JSON.parse(raw) as Partial<AutoDegradeCfg> | null;
    if (!obj || typeof obj !== "object") return systemDefaultAutoDegradeCfg();
    const next: AutoDegradeCfg = {
      targetFps: clamp(Number(obj.targetFps ?? DEFAULT_AUTO_DEGRADE_CFG.targetFps), 20, 120),
      streakMs: clamp(Number(obj.streakMs ?? DEFAULT_AUTO_DEGRADE_CFG.streakMs), 200, 10_000),
      cooldownMs: clamp(Number(obj.cooldownMs ?? DEFAULT_AUTO_DEGRADE_CFG.cooldownMs), 100, 10_000),
      steps: Array.isArray(obj.steps) ? (obj.steps as AutoDegradeStep[]) : DEFAULT_AUTO_DEGRADE_CFG.steps,
    };
    // Sanitize steps.
    next.steps = (next.steps || [])
      .filter((s) => s && typeof s === "object" && typeof (s as any).key === "string")
      .map((s) => {
        const key = s.key as DegradeStepKey;
        const def = DEFAULT_AUTO_DEGRADE_CFG.steps.find((x) => x.key === key) ?? DEFAULT_AUTO_DEGRADE_CFG.steps[0];
        const enabled = Boolean(s.enabled ?? def.enabled);
        const priority = clamp(Number(s.priority ?? def.priority), 1, 8);
        const min = Number.isFinite(s.min) ? Number(s.min) : def.min;
        const step = Number.isFinite(s.step) ? Number(s.step) : def.step;
        const factor = Number.isFinite(s.factor) ? Number(s.factor) : def.factor;
        return { key, enabled, priority, min, step, factor } satisfies AutoDegradeStep;
      });
    if (next.steps.length === 0) next.steps = DEFAULT_AUTO_DEGRADE_CFG.steps;
    return next;
  } catch {
    return systemDefaultAutoDegradeCfg();
  }
}

function loadAutoDegradeEnabled(): boolean {
  try {
    const raw = localStorage.getItem(AUTO_DEGRADE_ENABLED_KEY);
    if (raw === "0") return false;
    if (raw === "1") return true;
  } catch {
    // ignore
  }
  // Default ON: the scene is GPU-heavy and we prefer smooth interaction out of the box.
  return true;
}

function detectPerfPresetId(): UniverseQualityPresetId {
  // Conservative heuristic: bias to higher presets unless we detect clearly low-end hints.
  const hc = Number.isFinite(navigator.hardwareConcurrency) ? navigator.hardwareConcurrency : 0;
  const mem = Number.isFinite((navigator as any).deviceMemory) ? Number((navigator as any).deviceMemory) : 0;
  const dpr = Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 1;
  const px = window.innerWidth * window.innerHeight;

  let score = 0;
  if (mem >= 16) score += 2;
  else if (mem >= 8) score += 1;
  else if (mem > 0 && mem <= 4) score -= 1;
  else if (mem > 0 && mem <= 2) score -= 2;

  if (hc >= 12) score += 2;
  else if (hc >= 8) score += 1;
  else if (hc > 0 && hc <= 4) score -= 1;
  else if (hc > 0 && hc <= 2) score -= 2;

  // Aggressive default: don't down-rank strong CPUs just because screen is HiDPI / high-res.
  if (score <= 0) {
    if (dpr >= 2.25) score -= 1;
    if (px >= 3_400_000) score -= 1; // ~QHD+
  }

  if (score >= 2) return "ultra";
  if (score >= 0) return "high";
  if (score >= -1) return "medium";
  return "low";
}

function loadPerfPresetId(): UniverseQualityPresetId {
  try {
    const raw = localStorage.getItem(UNIVERSE_PERF_PRESET_KEY);
    if (raw === "ultra" || raw === "high" || raw === "medium" || raw === "low") return raw;
  } catch {
    // ignore
  }
  return detectPerfPresetId();
}

function loadScenePresetId(): UniverseScenePresetId {
  try {
    const raw = localStorage.getItem(UNIVERSE_SCENE_PRESET_KEY);
    if (raw && raw in UNIVERSE_SCENE_PRESETS) return raw as UniverseScenePresetId;
  } catch {
    // ignore
  }
  return "default";
}

function loadRebuildDebounceMs(): number {
  try {
    const raw = localStorage.getItem(UNIVERSE_REBUILD_DEBOUNCE_KEY);
    if (!raw) return 120;
    const v = Number(raw);
    if (!Number.isFinite(v)) return 120;
    return clamp(Math.floor(v), 0, 2000);
  } catch {
    return 120;
  }
}

function loadRebuildChunkMs(): number {
  try {
    const raw = localStorage.getItem(UNIVERSE_REBUILD_CHUNK_MS_KEY);
    if (!raw) return 0;
    const v = Number(raw);
    if (!Number.isFinite(v)) return 0;
    return clamp(Math.floor(v), 0, 50);
  } catch {
    return 0;
  }
}

function loadSceneLimit(): number {
  try {
    const raw = localStorage.getItem(UNIVERSE_SCENE_LIMIT_KEY);
    if (!raw) return 2000;
    const v = Number(raw);
    if (!Number.isFinite(v)) return 2000;
    return clamp(Math.floor(v), 100, 200_000);
  } catch {
    return 2000;
  }
}

function loadBgGalaxies(): number {
  try {
    const raw = localStorage.getItem(UNIVERSE_BG_GALAXIES_KEY);
    if (!raw) return 1;
    const v = Number(raw);
    if (!Number.isFinite(v)) return 1;
    return clamp(Math.floor(v), 1, 20);
  } catch {
    return 1;
  }
}

function loadTopicsStrategy(): TopicsStrategy {
  try {
    const raw = localStorage.getItem(UNIVERSE_TOPICS_STRATEGY_KEY);
    if (raw === "keywords_only" || raw === "keywords_plus_tags" || raw === "keywords_boost_tags" || raw === "tags_only") return raw;
  } catch {
    // ignore
  }
  // Default: include tags as topics (you confirmed tags should participate).
  return "keywords_plus_tags";
}

function loadTagTopicWeight(): number {
  try {
    const raw = localStorage.getItem(UNIVERSE_TAG_TOPIC_WEIGHT_KEY);
    if (!raw) return 0.7;
    const v = Number(raw);
    if (!Number.isFinite(v)) return 0.7;
    return clamp(v, 0, 5);
  } catch {
    return 0.7;
  }
}

function loadTagTopicMax(): number {
  try {
    const raw = localStorage.getItem(UNIVERSE_TAG_TOPIC_MAX_KEY);
    if (!raw) return 8;
    const v = Number(raw);
    if (!Number.isFinite(v)) return 8;
    return clamp(Math.floor(v), 0, 30);
  } catch {
    return 8;
  }
}

function loadAutoBuildEnabled(): boolean {
  try {
    const raw = localStorage.getItem(UNIVERSE_AUTO_BUILD_KEY);
    if (raw === "1") return true;
    if (raw === "0") return false;
  } catch {
    // ignore
  }
  // Default off: auto-build can be IO/CPU heavy on huge libraries; user can enable.
  return false;
}

function loadAutoBuildIdleMs(): number {
  try {
    const raw = localStorage.getItem(UNIVERSE_AUTO_BUILD_IDLE_MS_KEY);
    if (!raw) return 3500;
    const v = Number(raw);
    if (!Number.isFinite(v)) return 3500;
    return clamp(Math.floor(v), 500, 60_000);
  } catch {
    return 3500;
  }
}

function loadAutoBuildCooldownMs(): number {
  try {
    const raw = localStorage.getItem(UNIVERSE_AUTO_BUILD_COOLDOWN_MS_KEY);
    if (!raw) return 15_000;
    const v = Number(raw);
    if (!Number.isFinite(v)) return 15_000;
    return clamp(Math.floor(v), 0, 300_000);
  } catch {
    return 15_000;
  }
}

function detectBuildThrottleBudgetMs(): number {
  const hc = Number.isFinite(navigator.hardwareConcurrency) ? navigator.hardwareConcurrency : 0;
  const mem = Number.isFinite((navigator as any).deviceMemory) ? Number((navigator as any).deviceMemory) : 0;
  // 0..1000 = active compute ms per second (single thread). Lower => gentler.
  if (mem >= 16 || hc >= 12) return 850;
  if (mem >= 8 || hc >= 8) return 750;
  if (hc >= 4) return 650;
  return 500;
}

function loadBuildThrottleBudgetMs(): number {
  try {
    const raw = localStorage.getItem(UNIVERSE_BUILD_THROTTLE_BUDGET_MS_KEY);
    if (!raw) return detectBuildThrottleBudgetMs();
    const v = Number(raw);
    if (!Number.isFinite(v)) return detectBuildThrottleBudgetMs();
    return clamp(Math.floor(v), 0, 1000);
  } catch {
    return detectBuildThrottleBudgetMs();
  }
}

function loadBuildThrottleCheckEvery(): number {
  try {
    const raw = localStorage.getItem(UNIVERSE_BUILD_THROTTLE_CHECK_EVERY_KEY);
    if (!raw) return 200;
    const v = Number(raw);
    if (!Number.isFinite(v)) return 200;
    return clamp(Math.floor(v), 1, 10_000);
  } catch {
    return 200;
  }
}

function detectAdaptiveCpuMaxPct(): number {
  const tier = detectPerfPresetId();
  // This uses "max core usage" on the backend, so thresholds should be relatively high.
  if (tier === "ultra") return 95;
  if (tier === "high") return 93;
  if (tier === "medium") return 90;
  return 88;
}

function loadBuildAdaptiveCpuMaxPct(): number {
  try {
    const raw = localStorage.getItem(UNIVERSE_BUILD_ADAPTIVE_CPU_MAX_PCT_KEY);
    if (!raw) return detectAdaptiveCpuMaxPct();
    const v = Number(raw);
    if (!Number.isFinite(v)) return detectAdaptiveCpuMaxPct();
    return clamp(Math.floor(v), 0, 99);
  } catch {
    return detectAdaptiveCpuMaxPct();
  }
}

function loadBuildAdaptiveCpuHysteresisPct(): number {
  try {
    const raw = localStorage.getItem(UNIVERSE_BUILD_ADAPTIVE_CPU_HYSTERESIS_PCT_KEY);
    if (!raw) return 8;
    const v = Number(raw);
    if (!Number.isFinite(v)) return 8;
    return clamp(Math.floor(v), 0, 30);
  } catch {
    return 8;
  }
}

function loadBuildAdaptiveCpuCheckEveryMs(): number {
  try {
    const raw = localStorage.getItem(UNIVERSE_BUILD_ADAPTIVE_CPU_CHECK_EVERY_MS_KEY);
    if (!raw) return 600;
    const v = Number(raw);
    if (!Number.isFinite(v)) return 600;
    return clamp(Math.floor(v), 80, 10_000);
  } catch {
    return 600;
  }
}

function loadBuildAdaptiveCpuSleepSliceMs(): number {
  try {
    const raw = localStorage.getItem(UNIVERSE_BUILD_ADAPTIVE_CPU_SLEEP_SLICE_MS_KEY);
    if (!raw) return 120;
    const v = Number(raw);
    if (!Number.isFinite(v)) return 120;
    return clamp(Math.floor(v), 20, 2000);
  } catch {
    return 120;
  }
}

function randMulberry32(seed: number) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let x = t;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng: () => number) {
  // Box-Muller.
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

function makeDemoScene(nodeCount: number): UniverseScene {
  // V0：仅用于验证 `engine.setScene()` 的渲染链路（后续会替换成真实数据与离线缓存）。
  const rng = randMulberry32(20260204);
  const builtAt = new Date().toISOString();
  const centers: Array<[number, number, number]> = [
    [-90, 0, 0],
    [0, 0, 0],
    [90, 0, 0],
  ];

  const nodes: UniverseScene["nodes"] = [];
  for (let i = 0; i < nodeCount; i++) {
    const ci = Math.floor(rng() * centers.length);
    const [cx, cy, cz] = centers[ci];
    const x = cx + gaussian(rng) * 62;
    const y = cy + gaussian(rng) * 26;
    const z = cz + gaussian(rng) * 62;

    const k = 1 + Math.floor(rng() * 8);
    const topics: Array<{ key: string; weight: number }> = [];
    for (let j = 0; j < k; j++) {
      // 刻意不做归一化：用于验证渲染侧“自动归一化 + 熵计算”是否稳定。
      const w = Math.pow(rng(), 2.2) * 10 + 0.05;
      topics.push({ key: `t${j}`, weight: w });
    }

    nodes.push({
      id: String(i),
      pos: [x, y, z],
      group: `c${ci}`,
      weight: 0.2 + 0.8 * Math.pow(rng(), 0.65),
      topics,
    });
  }

  return {
    meta: { version: 1, builtAt, libraryIds: ["demo"] },
    nodes,
  };
}

function normalizeLibraryIds(ids: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids || []) {
    const id = String(raw || "").trim();
    if (!id) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  out.sort();
  return out;
}

function loadUniverseLibraryIds(suggested: string[], fallback: string[]): string[] {
  try {
    const raw = localStorage.getItem(UNIVERSE_LIB_IDS_KEY);
    if (raw) {
      const arr = JSON.parse(raw) as unknown;
      if (Array.isArray(arr)) return normalizeLibraryIds(arr.map((x) => String(x)));
    }
  } catch {
    // ignore
  }
  if (suggested.length > 0) return normalizeLibraryIds(suggested);
  return normalizeLibraryIds(fallback);
}

export function UniverseView(props: { embedded?: boolean; libraryIds?: string[]; defaultLibraryId?: string | null } = {}) {
  const embedded = !!props.embedded;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<UniverseEngine | null>(null);
  const mountedRef = useRef(true);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordStreamRef = useRef<MediaStream | null>(null);
  const recordChunksRef = useRef<BlobPart[]>([]);
  const recordDiscardRef = useRef(false);
  const lastBuildTriggerRef = useRef<"manual" | "auto" | "unknown">("unknown");
  const lastBuildThrottleBudgetRef = useRef<number>(0);
  const lastBuildCacheKeyRef = useRef<string>("");
  const buildCancelRequestedRef = useRef<boolean>(false);
  const autoLoadCacheOnceRef = useRef<string>(""); // key: normalized libraryIds join
  const autoBuildTimerRef = useRef<number | null>(null);
  const autoBuildCooldownUntilRef = useRef<number>(0);
  const lastUserInputAtRef = useRef<number>(performance.now());
  const cacheBusyRef = useRef<boolean>(false);
  const [err, setErr] = useState("");
  const [cfg, setCfg] = useState<UniverseEngineConfig | null>(null);
  const [fpsAvg, setFpsAvg] = useState<number>(0);
  const [autoDegrade, setAutoDegrade] = useState<boolean>(() => loadAutoDegradeEnabled());
  const [scene, setScene] = useState<UniverseScene | null>(null);
  const [sceneSource, setSceneSource] = useState<"none" | "demo" | "cache">("none");
  const [recording, setRecording] = useState(false);
  const [cacheMsg, setCacheMsg] = useState("");
  const [cacheErr, setCacheErr] = useState("");
  const [cacheBusy, setCacheBusy] = useState(false);
  const suggestedLibIds = normalizeLibraryIds(Array.isArray(props.libraryIds) ? props.libraryIds : []);
  const fallbackLibIds = props.defaultLibraryId ? [props.defaultLibraryId] : [];
  const [libIds, setLibIds] = useState<string[]>(() => loadUniverseLibraryIds(suggestedLibIds, fallbackLibIds));
  const [sceneLimit, setSceneLimit] = useState<number>(() => loadSceneLimit());
  const [bgGalaxies, setBgGalaxies] = useState<number>(() => loadBgGalaxies());
  const [topicsStrategy, setTopicsStrategy] = useState<TopicsStrategy>(() => loadTopicsStrategy());
  const [tagTopicWeight, setTagTopicWeight] = useState<number>(() => loadTagTopicWeight());
  const [tagTopicMax, setTagTopicMax] = useState<number>(() => loadTagTopicMax());
  const [autoBuild, setAutoBuild] = useState<boolean>(() => loadAutoBuildEnabled());
  const [autoBuildIdleMs, setAutoBuildIdleMs] = useState<number>(() => loadAutoBuildIdleMs());
  const [autoBuildCooldownMs, setAutoBuildCooldownMs] = useState<number>(() => loadAutoBuildCooldownMs());
  const [buildThrottleBudgetMs, setBuildThrottleBudgetMs] = useState<number>(() => loadBuildThrottleBudgetMs());
  const [buildThrottleCheckEvery, setBuildThrottleCheckEvery] = useState<number>(() => loadBuildThrottleCheckEvery());
  const [buildAdaptiveCpuMaxPct, setBuildAdaptiveCpuMaxPct] = useState<number>(() => loadBuildAdaptiveCpuMaxPct());
  const [buildAdaptiveCpuHysteresisPct, setBuildAdaptiveCpuHysteresisPct] = useState<number>(() => loadBuildAdaptiveCpuHysteresisPct());
  const [buildAdaptiveCpuCheckEveryMs, setBuildAdaptiveCpuCheckEveryMs] = useState<number>(() => loadBuildAdaptiveCpuCheckEveryMs());
  const [buildAdaptiveCpuSleepSliceMs, setBuildAdaptiveCpuSleepSliceMs] = useState<number>(() => loadBuildAdaptiveCpuSleepSliceMs());
  const [boot, setBoot] = useState<BootstrapResponse | null>(null);
  const [bootErr, setBootErr] = useState("");
  const autoDegradeRef = useRef(false);
  useEffect(() => {
    autoDegradeRef.current = autoDegrade;
    try {
      localStorage.setItem(AUTO_DEGRADE_ENABLED_KEY, autoDegrade ? "1" : "0");
    } catch {
      // ignore
    }
  }, [autoDegrade]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const autoBuildRef = useRef<boolean>(autoBuild);
  useEffect(() => {
    autoBuildRef.current = autoBuild;
    try {
      localStorage.setItem(UNIVERSE_AUTO_BUILD_KEY, autoBuild ? "1" : "0");
    } catch {
      // ignore
    }
  }, [autoBuild]);
  const autoBuildIdleMsRef = useRef<number>(autoBuildIdleMs);
  useEffect(() => {
    autoBuildIdleMsRef.current = autoBuildIdleMs;
    try {
      localStorage.setItem(UNIVERSE_AUTO_BUILD_IDLE_MS_KEY, String(autoBuildIdleMs));
    } catch {
      // ignore
    }
  }, [autoBuildIdleMs]);
  const autoBuildCooldownMsRef = useRef<number>(autoBuildCooldownMs);
  useEffect(() => {
    autoBuildCooldownMsRef.current = autoBuildCooldownMs;
    try {
      localStorage.setItem(UNIVERSE_AUTO_BUILD_COOLDOWN_MS_KEY, String(autoBuildCooldownMs));
    } catch {
      // ignore
    }
  }, [autoBuildCooldownMs]);

  const buildThrottleBudgetMsRef = useRef<number>(buildThrottleBudgetMs);
  useEffect(() => {
    buildThrottleBudgetMsRef.current = buildThrottleBudgetMs;
    try {
      localStorage.setItem(UNIVERSE_BUILD_THROTTLE_BUDGET_MS_KEY, String(buildThrottleBudgetMs));
    } catch {
      // ignore
    }
  }, [buildThrottleBudgetMs]);
  const buildThrottleCheckEveryRef = useRef<number>(buildThrottleCheckEvery);
  useEffect(() => {
    buildThrottleCheckEveryRef.current = buildThrottleCheckEvery;
    try {
      localStorage.setItem(UNIVERSE_BUILD_THROTTLE_CHECK_EVERY_KEY, String(buildThrottleCheckEvery));
    } catch {
      // ignore
    }
  }, [buildThrottleCheckEvery]);

  const buildAdaptiveCpuMaxPctRef = useRef<number>(buildAdaptiveCpuMaxPct);
  useEffect(() => {
    buildAdaptiveCpuMaxPctRef.current = buildAdaptiveCpuMaxPct;
    try {
      localStorage.setItem(UNIVERSE_BUILD_ADAPTIVE_CPU_MAX_PCT_KEY, String(buildAdaptiveCpuMaxPct));
    } catch {
      // ignore
    }
  }, [buildAdaptiveCpuMaxPct]);
  const buildAdaptiveCpuHysteresisPctRef = useRef<number>(buildAdaptiveCpuHysteresisPct);
  useEffect(() => {
    buildAdaptiveCpuHysteresisPctRef.current = buildAdaptiveCpuHysteresisPct;
    try {
      localStorage.setItem(UNIVERSE_BUILD_ADAPTIVE_CPU_HYSTERESIS_PCT_KEY, String(buildAdaptiveCpuHysteresisPct));
    } catch {
      // ignore
    }
  }, [buildAdaptiveCpuHysteresisPct]);
  const buildAdaptiveCpuCheckEveryMsRef = useRef<number>(buildAdaptiveCpuCheckEveryMs);
  useEffect(() => {
    buildAdaptiveCpuCheckEveryMsRef.current = buildAdaptiveCpuCheckEveryMs;
    try {
      localStorage.setItem(UNIVERSE_BUILD_ADAPTIVE_CPU_CHECK_EVERY_MS_KEY, String(buildAdaptiveCpuCheckEveryMs));
    } catch {
      // ignore
    }
  }, [buildAdaptiveCpuCheckEveryMs]);
  const buildAdaptiveCpuSleepSliceMsRef = useRef<number>(buildAdaptiveCpuSleepSliceMs);
  useEffect(() => {
    buildAdaptiveCpuSleepSliceMsRef.current = buildAdaptiveCpuSleepSliceMs;
    try {
      localStorage.setItem(UNIVERSE_BUILD_ADAPTIVE_CPU_SLEEP_SLICE_MS_KEY, String(buildAdaptiveCpuSleepSliceMs));
    } catch {
      // ignore
    }
  }, [buildAdaptiveCpuSleepSliceMs]);

  // Track user activity: we only auto-build when user is idle, to avoid stutter/IO contention.
  useEffect(() => {
    const bump = () => {
      lastUserInputAtRef.current = performance.now();
    };
    const opts: AddEventListenerOptions = { capture: true, passive: true };
    window.addEventListener("pointerdown", bump, opts);
    window.addEventListener("pointermove", bump, opts);
    window.addEventListener("keydown", bump, true);
    window.addEventListener("wheel", bump, opts);
    window.addEventListener("touchstart", bump, opts);
    return () => {
      window.removeEventListener("pointerdown", bump, opts as any);
      window.removeEventListener("pointermove", bump, opts as any);
      window.removeEventListener("keydown", bump, true);
      window.removeEventListener("wheel", bump, opts as any);
      window.removeEventListener("touchstart", bump, opts as any);
    };
  }, []);

  // Sync backend build status (supports "auto build" and cancellation).
  useEffect(() => {
    let mounted = true;
    let unlisten: null | (() => void) = null;

    listen<UniverseBuildStatus>("zys:universe-build-status", (e) => {
      if (!mounted) return;
      const st = e.payload;
      if (!st) return;
      if (typeof st.message === "string" && st.message.trim()) {
        setCacheMsg(st.message);
      }
      const running = !!st.running;
      cacheBusyRef.current = running;
      setCacheBusy(running);
    })
      .then((fn) => {
        if (!mounted) return;
        unlisten = fn;
      })
      .catch(() => {
        // ignore
      });

    // Best-effort initial sync (in case a build is already running).
    invoke<UniverseBuildStatus>("universe_scene_cache_build_status")
      .then((st) => {
        if (!mounted || !st) return;
        if (typeof st.message === "string" && st.message.trim()) {
          setCacheMsg(st.message);
        }
        const running = !!st.running;
        cacheBusyRef.current = running;
        setCacheBusy(running);
      })
      .catch(() => {
        // ignore
      });

    return () => {
      mounted = false;
      if (unlisten) {
        try {
          unlisten();
        } catch {
          // ignore
        }
        unlisten = null;
      }
    };
  }, []);

  // 本地可编辑的“自适应降级”策略（保存在 localStorage；不进库文件）。
  const [autoDegradeCfg, setAutoDegradeCfg] = useState<AutoDegradeCfg>(() => loadAutoDegradeCfg());
  const autoDegradeCfgRef = useRef<AutoDegradeCfg>(autoDegradeCfg);
  useEffect(() => {
    autoDegradeCfgRef.current = autoDegradeCfg;
    try {
      localStorage.setItem(AUTO_DEGRADE_CFG_KEY, JSON.stringify(autoDegradeCfg));
    } catch {
      // ignore
    }
  }, [autoDegradeCfg]);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [degradeHelpOpen, setDegradeHelpOpen] = useState(false);

  const [perfId, setPerfId] = useState<UniverseQualityPresetId>(() => loadPerfPresetId());
  useEffect(() => {
    try {
      localStorage.setItem(UNIVERSE_PERF_PRESET_KEY, perfId);
    } catch {
      // ignore
    }
  }, [perfId]);

  const [scenePresetId, setScenePresetId] = useState<UniverseScenePresetId>(() => loadScenePresetId());
  useEffect(() => {
    try {
      localStorage.setItem(UNIVERSE_SCENE_PRESET_KEY, scenePresetId);
    } catch {
      // ignore
    }
  }, [scenePresetId]);

  useEffect(() => {
    let mounted = true;
    setBootErr("");
    api
      .bootstrap()
      .then((b) => {
        if (!mounted) return;
        setBoot(b);

        // If user has never chosen libraries yet, fall back to default library.
        const next = b.defaultLibraryId ? [b.defaultLibraryId] : b.libraries.slice(0, 1).map((l) => l.id);
        setLibIds((prev) => (prev.length > 0 ? prev : normalizeLibraryIds(next)));
      })
      .catch((e) => {
        if (!mounted) return;
        setBootErr(e instanceof Error ? e.message : String(e));
      });
    return () => {
      mounted = false;
    };
    // Intentionally run once: user controls libIds manually afterwards.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(UNIVERSE_LIB_IDS_KEY, JSON.stringify(libIds));
    } catch {
      // ignore
    }
  }, [libIds.join("|")]);

  useEffect(() => {
    try {
      localStorage.setItem(UNIVERSE_SCENE_LIMIT_KEY, String(sceneLimit));
    } catch {
      // ignore
    }
  }, [sceneLimit]);

  useEffect(() => {
    try {
      localStorage.setItem(UNIVERSE_BG_GALAXIES_KEY, String(bgGalaxies));
    } catch {
      // ignore
    }
  }, [bgGalaxies]);

  useEffect(() => {
    try {
      localStorage.setItem(UNIVERSE_TOPICS_STRATEGY_KEY, topicsStrategy);
      localStorage.setItem(UNIVERSE_TAG_TOPIC_WEIGHT_KEY, String(tagTopicWeight));
      localStorage.setItem(UNIVERSE_TAG_TOPIC_MAX_KEY, String(tagTopicMax));
    } catch {
      // ignore
    }
  }, [topicsStrategy, tagTopicWeight, tagTopicMax]);

  const applyDegradeStepNow = () => {
    const eng = engineRef.current;
    if (!eng) return false;
    const c = eng.getConfig();
    const s = autoDegradeCfgRef.current;
    const steps = (s.steps || [])
      .filter((st) => st.enabled)
      .slice()
      .sort((a, b) => (a.priority || 99) - (b.priority || 99));
    for (const st of steps) {
      if (st.key === "maxPixelRatio") {
        const min = clamp(Number(st.min ?? 1.0), 0.5, 2.5);
        const step = clamp(Number(st.step ?? 0.25), 0.05, 0.5);
        if (c.maxPixelRatio > min + 1e-6) {
          eng.setConfig({ maxPixelRatio: Math.max(min, c.maxPixelRatio - step) });
          return true;
        }
        continue;
      }
      if (st.key === "bloomDownsample") {
        const min = clamp(Number(st.min ?? 0.65), 0.25, 1.0);
        const step = clamp(Number(st.step ?? 0.1), 0.05, 0.5);
        if (c.bloomDownsample > min + 1e-6) {
          eng.setConfig({ bloomDownsample: Math.max(min, c.bloomDownsample - step) });
          return true;
        }
        continue;
      }
      if (st.key === "stars") {
        const min = clamp(Math.floor(Number(st.min ?? 30_000)), 2_000, 300_000);
        const f = clamp(Number(st.factor ?? 0.85), 0.5, 0.99);
        if (c.stars > min) {
          eng.setConfig({ stars: Math.max(min, Math.floor(c.stars * f)) });
          return true;
        }
        continue;
      }
      if (st.key === "points") {
        const min = clamp(Math.floor(Number(st.min ?? 8_000)), 200, 200_000);
        const f = clamp(Number(st.factor ?? 0.85), 0.5, 0.99);
        if (c.points > min) {
          eng.setConfig({ points: Math.max(min, Math.floor(c.points * f)) });
          return true;
        }
        continue;
      }
      if (st.key === "bloomStrength") {
        const min = clamp(Number(st.min ?? 0.75), 0.0, 3.0);
        const step = clamp(Number(st.step ?? 0.15), 0.05, 0.5);
        if (c.bloomStrength > min + 1e-6) {
          eng.setConfig({ bloomStrength: Math.max(min, c.bloomStrength - step) });
          return true;
        }
        continue;
      }
    }
    return false;
  };

  const updateAutoDegradeCfg = (patch: Partial<AutoDegradeCfg>) => {
    setAutoDegradeCfg((prev) => ({ ...prev, ...patch }));
  };

  const updateAutoDegradeStep = (key: DegradeStepKey, patch: Partial<AutoDegradeStep>) => {
    setAutoDegradeCfg((prev) => {
      const nextSteps = (prev.steps || []).map((s) => (s.key === key ? { ...s, ...patch } : s));
      return { ...prev, steps: nextSteps };
    });
  };

  const getStep = (key: DegradeStepKey) =>
    autoDegradeCfg.steps.find((s) => s.key === key) ??
    DEFAULT_AUTO_DEGRADE_CFG.steps.find((s) => s.key === key) ??
    DEFAULT_AUTO_DEGRADE_CFG.steps[0];

  // ESC 关闭窗口（仅独立窗口模式）；嵌入主窗口时不要误关整个应用。
  useEffect(() => {
    if (embedded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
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
  }, [embedded]);

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;

    setErr("");
    const rect = wrap.getBoundingClientRect();
    try {
      const preset = UNIVERSE_QUALITY_PRESETS[perfId];
      const scenePreset = UNIVERSE_SCENE_PRESETS[scenePresetId];
      const rebuildDebounceMs = loadRebuildDebounceMs();
      const rebuildChunkMs = loadRebuildChunkMs();
      const engine = createUniverseEngine({
        canvas,
        width: rect.width || 1,
        height: rect.height || 1,
        // V0：优先用“自动/上次选择”的性能档位初始化，避免低配机器首次进入就卡顿。
        config: { ...preset.patch, ...scenePreset.patch, galaxies: bgGalaxies, rebuildDebounceMs, rebuildChunkMs },
      });
      engineRef.current = engine;
      setCfg(engine.getConfig());
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      engineRef.current = null;
      return;
    }

    const ro = new ResizeObserver(() => {
      const el = wrapRef.current;
      const eng = engineRef.current;
      if (!el || !eng) return;
      const r = el.getBoundingClientRect();
      eng.resize(r.width || 1, r.height || 1);
    });
    ro.observe(wrap);

    // FPS monitor + basic adaptive degrade (keeps UI responsive; heavy rebuilds already run in worker).
    let raf = 0;
    let last = performance.now();
    let ema = 60;
    let lastUi = 0;
    let lowMs = 0;
    let cooldownUntil = 0;

    const applyDegradeStep = () => {
      applyDegradeStepNow();
    };

    const tick = () => {
      raf = window.requestAnimationFrame(tick);
      const now = performance.now();
      const dt = Math.max(1e-3, now - last);
      last = now;
      const fps = 1000 / dt;
      ema = ema * 0.9 + fps * 0.1;

      if (now - lastUi > 250) {
        lastUi = now;
        setFpsAvg(Math.round(ema));
      }

      if (!autoDegradeRef.current) return;
      if (now < cooldownUntil) return;

      // Low FPS streak triggers a single degrade step.
      const s = autoDegradeCfgRef.current;
      const targetFps = clamp(Number(s.targetFps ?? 52), 20, 120);
      const streakMs = clamp(Number(s.streakMs ?? 1300), 200, 10_000);
      const cooldownMs = clamp(Number(s.cooldownMs ?? 900), 100, 10_000);

      if (ema < targetFps) lowMs += dt;
      else lowMs = 0;
      if (lowMs > streakMs) {
        lowMs = 0;
        cooldownUntil = now + cooldownMs; // avoid rapid oscillation
        applyDegradeStep();
        setCfg(engineRef.current?.getConfig() ?? null);
      }
    };
    raf = window.requestAnimationFrame(tick);

    return () => {
      try {
        ro.disconnect();
      } catch {
        // ignore
      }
      try {
        window.cancelAnimationFrame(raf);
      } catch {
        // ignore
      }
      try {
        const rec = recorderRef.current;
        if (rec && rec.state !== "inactive") {
          // Unmount cleanup: stop without exporting a file.
          recordDiscardRef.current = true;
          rec.stop();
        }
      } catch {
        // ignore
      }
      recorderRef.current = null;
      try {
        recordStreamRef.current?.getTracks().forEach((t) => t.stop());
      } catch {
        // ignore
      }
      recordStreamRef.current = null;
      recordChunksRef.current = [];
      recordDiscardRef.current = false;
      try {
        engineRef.current?.dispose();
      } catch {
        // ignore
      }
      engineRef.current = null;
    };
  }, []);

  useEffect(() => {
    const eng = engineRef.current;
    if (!eng) return;
    try {
      eng.setScene(scene);
    } catch {
      // ignore
    }
  }, [scene]);

  const loadSceneCache = async (): Promise<boolean> => {
    const eng = engineRef.current;
    if (!eng) return false;
    const layoutMode = eng.getConfig().galaxyMode;
    setCacheErr("");
    if (libIds.length === 0) {
      setCacheMsg("缓存：未选择库");
      return false;
    }
    setCacheMsg("缓存：读取中…");
    try {
      const cache = await invoke<UniverseSceneCacheV1 | null>("universe_scene_cache_get", {
        req: {
          libraryIds: libIds,
          limit: sceneLimit,
          topicsStrategy,
          tagTopicWeight,
          tagTopicMax,
          layoutMode,
        },
      });
      if (!cache) {
        setCacheMsg("缓存：未找到");
        return false;
      }
      setScene(cache.scene);
      setSceneSource("cache");
      setCacheMsg(`缓存：已加载（${cache.savedAt}）`);
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setCacheErr(msg);
      setCacheMsg("缓存：读取失败");
      return false;
    }
  };

  const buildDemoSceneCache = async () => {
    const eng = engineRef.current;
    if (!eng) return;
    setCacheErr("");
    if (libIds.length === 0) {
      setCacheMsg("缓存：未选择库");
      return;
    }
    if (cacheBusyRef.current) return;
    cacheBusyRef.current = true;
    setCacheBusy(true);
    setCacheMsg("缓存：生成中…");
    try {
      const cache = await invoke<UniverseSceneCacheV1>("universe_scene_cache_write_demo", {
        req: { libraryIds: libIds, nodeCount: 2000 },
      });
      setScene(cache.scene);
      setSceneSource("cache");
      setCacheMsg(`缓存：已更新（${cache.savedAt}）`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setCacheErr(msg);
      setCacheMsg("缓存：生成失败");
    } finally {
      cacheBusyRef.current = false;
      setCacheBusy(false);
      buildCancelRequestedRef.current = false;
    }
  };

  const buildSceneCacheFromLibraries = async (trigger: "manual" | "auto" = "manual") => {
    const eng = engineRef.current;
    if (!eng) return;
    const layoutMode = eng.getConfig().galaxyMode;
    setCacheErr("");
    if (libIds.length === 0) {
      setCacheMsg("缓存：未选择库");
      return;
    }
    if (cacheBusyRef.current) return;
    lastBuildCacheKeyRef.current = cacheKey();
    buildCancelRequestedRef.current = false;
    lastBuildTriggerRef.current = trigger;
    lastBuildThrottleBudgetRef.current = buildThrottleBudgetMsRef.current;
    cacheBusyRef.current = true;
    setCacheBusy(true);
    setCacheMsg("缓存：生成中…");
    try {
      const cache = await invoke<UniverseSceneCacheV1>("universe_scene_cache_build_from_libraries", {
        req: {
          libraryIds: libIds,
          limit: sceneLimit,
          topicsStrategy,
          tagTopicWeight,
          tagTopicMax,
          layoutMode,
          throttleBudgetMsPerSec: buildThrottleBudgetMsRef.current,
          throttleCheckEvery: buildThrottleCheckEveryRef.current,
          adaptiveCpuMaxPct: buildAdaptiveCpuMaxPctRef.current,
          adaptiveCpuHysteresisPct: buildAdaptiveCpuHysteresisPctRef.current,
          adaptiveCpuCheckEveryMs: buildAdaptiveCpuCheckEveryMsRef.current,
          adaptiveCpuSleepSliceMs: buildAdaptiveCpuSleepSliceMsRef.current,
        },
      });
      setScene(cache.scene);
      setSceneSource("cache");
      setCacheMsg(`缓存：已更新（${cache.savedAt}）`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.trim() === "已取消" || msg.includes("已取消")) {
        setCacheErr("");
        setCacheMsg("缓存：已取消");
      } else {
        setCacheErr(msg);
        setCacheMsg("缓存：生成失败");
      }
    } finally {
      cacheBusyRef.current = false;
      setCacheBusy(false);
    }
  };

  const stopSceneCacheBuild = async () => {
    setCacheErr("");
    setCacheMsg("缓存：已请求取消…");
    try {
      await invoke("universe_scene_cache_build_stop");
    } catch {
      // ignore
    }
  };

  const cacheKey = () => {
    const layoutMode = engineRef.current?.getConfig().galaxyMode ?? "split";
    return `${libIds.join("|")}|${sceneLimit}|${topicsStrategy}|${tagTopicWeight.toFixed(3)}|${tagTopicMax}|${layoutMode}`;
  };

  const startRecording = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!(canvas as any).captureStream || typeof (canvas as any).captureStream !== "function") {
      setCacheErr("当前环境不支持 canvas.captureStream（无法录屏）");
      return;
    }
    if (recorderRef.current && recorderRef.current.state !== "inactive") return;

    try {
      setCacheErr("");
      recordDiscardRef.current = false;
      const stream: MediaStream = (canvas as any).captureStream(60);
      recordStreamRef.current = stream;
      recordChunksRef.current = [];

      const candidates = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
      let mimeType = "";
      for (const mt of candidates) {
        try {
          if ((window as any).MediaRecorder?.isTypeSupported?.(mt)) {
            mimeType = mt;
            break;
          }
        } catch {
          // ignore
        }
      }

      const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      rec.ondataavailable = (e) => {
        try {
          if (e.data && e.data.size > 0) recordChunksRef.current.push(e.data);
        } catch {
          // ignore
        }
      };
      rec.onstop = () => {
        const discard = recordDiscardRef.current;
        recordDiscardRef.current = false;
        try {
          if (!discard) {
            const blob = new Blob(recordChunksRef.current, { type: mimeType || "video/webm" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `universe-${new Date().toISOString().replace(/[:.]/g, "-")}.webm`;
            a.click();
            window.setTimeout(() => {
              try {
                URL.revokeObjectURL(url);
              } catch {
                // ignore
              }
            }, 2000);
          }
        } catch {
          // ignore
        }
        try {
          recordStreamRef.current?.getTracks().forEach((t) => t.stop());
        } catch {
          // ignore
        }
        recordStreamRef.current = null;
        recordChunksRef.current = [];
        recorderRef.current = null;
        if (mountedRef.current) setRecording(false);
      };

      rec.start(250);
      recorderRef.current = rec;
      setRecording(true);
    } catch {
      setCacheErr("录屏启动失败（可能是 WebView 不支持 MediaRecorder）");
      try {
        recordStreamRef.current?.getTracks().forEach((t) => t.stop());
      } catch {
        // ignore
      }
      recordStreamRef.current = null;
      recordChunksRef.current = [];
      recorderRef.current = null;
      setRecording(false);
    }
  };

  const stopRecording = () => {
    try {
      recordDiscardRef.current = false;
      recorderRef.current?.stop();
    } catch {
      // ignore
    }
  };

  const scheduleAutoBuild = (key: string) => {
    if (!autoBuildRef.current) return;
    if (cacheBusyRef.current) return;
    const now = performance.now();
    if (now < autoBuildCooldownUntilRef.current) return;
    if (autoBuildTimerRef.current) {
      try {
        window.clearTimeout(autoBuildTimerRef.current);
      } catch {
        // ignore
      }
      autoBuildTimerRef.current = null;
    }
    autoBuildTimerRef.current = window.setTimeout(() => {
      autoBuildTimerRef.current = null;
      // Guard: config changed since scheduling.
      if (key !== cacheKey()) return;
      if (!autoBuildRef.current) return;
      if (cacheBusyRef.current) return;
      if (document.hidden) return;

      const idleMs = autoBuildIdleMsRef.current;
      const since = performance.now() - lastUserInputAtRef.current;
      if (since < idleMs) {
        scheduleAutoBuild(key);
        return;
      }

      // One-shot attempt; on failure we cooldown.
      buildSceneCacheFromLibraries("auto").catch(() => {
        // ignore
      });
      autoBuildCooldownUntilRef.current = performance.now() + autoBuildCooldownMsRef.current;
    }, 400);
  };

  // If build parameters change while a build is running, cancel it to avoid wasting CPU/IO
  // and writing an obsolete cache artifact.
  useEffect(() => {
    if (!cfg) return; // engine not ready yet
    if (!cacheBusyRef.current) return;
    const runningKey = lastBuildCacheKeyRef.current;
    if (!runningKey) return;
    const nowKey = cacheKey();
    if (nowKey === runningKey) return;
    if (buildCancelRequestedRef.current) return;
    buildCancelRequestedRef.current = true;
    setCacheMsg("缓存：参数已变更，已请求取消…");
    invoke("universe_scene_cache_build_stop").catch(() => {});
  }, [cfg, libIds.join("|"), sceneLimit, topicsStrategy, tagTopicWeight, tagTopicMax]);

  // Auto-load cache once per libraryIds (keeps "offline usable" without extra clicks).
  useEffect(() => {
    if (!cfg) return; // engine not ready yet
    if (libIds.length === 0) return;
    const key = cacheKey();
    if (autoLoadCacheOnceRef.current === key) return;
    autoLoadCacheOnceRef.current = key;
    (async () => {
      const ok = await loadSceneCache();
      if (!ok) scheduleAutoBuild(key);
    })().catch(() => {});
  }, [cfg, libIds.join("|"), sceneLimit, topicsStrategy, tagTopicWeight, tagTopicMax]);

  // Cleanup timers on unmount (avoid accidental background auto-build).
  useEffect(() => {
    return () => {
      if (autoBuildTimerRef.current) {
        try {
          window.clearTimeout(autoBuildTimerRef.current);
        } catch {
          // ignore
        }
        autoBuildTimerRef.current = null;
      }
      // Background build policy on leaving the view:
      // - Auto-build: always cancel (it is "opportunistic" by design).
      // - Manual build: only allow continuing when user enabled CPU soft throttling (budget 1..999).
      if (cacheBusyRef.current) {
        const trigger = lastBuildTriggerRef.current;
        const budget = Math.floor(lastBuildThrottleBudgetRef.current || 0);
        const throttled = budget > 0 && budget < 1000;
        const shouldCancel = trigger === "auto" || !throttled;
        if (shouldCancel) invoke("universe_scene_cache_build_stop").catch(() => {});
      }
    };
  }, []);

  return (
    <div className={embedded ? "app app-embedded universe-only" : "app universe-only"}>
      <header className="topbar">
        <div className="topbar-title">星云宇宙</div>
        <div className="topbar-search">
          {!embedded ? (
            <button
              className="btn-secondary"
              onClick={() => {
                try {
                  getCurrentWebviewWindow().close();
                } catch {
                  // ignore
                }
              }}
              title="ESC 也可以关闭"
              type="button"
            >
              关闭
            </button>
          ) : null}
        </div>
      </header>

      <div className="universe-only-body">
        <div className="universe-canvas-wrap" ref={wrapRef}>
          <canvas className="universe-canvas" ref={canvasRef} />

          {!err && cfg ? (
            <div className="universe-hud">
              <div className="universe-hud-row">
                <label className="universe-hud-label">
                  性能
                  <select
                    value={perfId}
                    onChange={(e) => {
                      const next = e.currentTarget.value as UniverseQualityPresetId;
                      setPerfId(next);
                      const preset = UNIVERSE_QUALITY_PRESETS[next];
                      const scenePreset = UNIVERSE_SCENE_PRESETS[scenePresetId];
                      engineRef.current?.setConfig({ ...preset.patch, ...scenePreset.patch });
                      setCfg(engineRef.current?.getConfig() ?? cfg);
                    }}
                  >
                    {UNIVERSE_QUALITY_PRESET_ORDER.map((id) => (
                      <option key={id} value={id}>
                        {UNIVERSE_QUALITY_PRESETS[id].label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="universe-hud-label">
                  风格
                  <select
                    value={cfg.style}
                    onChange={(e) => {
                      const style = e.currentTarget.value as NebulaStyleMode;
                      engineRef.current?.setConfig({ style });
                      setCfg(engineRef.current?.getConfig() ?? cfg);
                    }}
                  >
                    <option value="classic">经典</option>
                    <option value="orion">猎户座</option>
                    <option value="pillars">创生之柱</option>
                    <option value="rosette">玫瑰</option>
                    <option value="trifid">三裂</option>
                    <option value="carina">船底</option>
                    <option value="crab">蟹状</option>
                    <option value="helix">螺旋(行星状)</option>
                    <option value="veil">面纱(遗迹)</option>
                    <option value="gallery">画廊(并列)</option>
                  </select>
                </label>

                <label className="universe-hud-label">
                  场景
                  <select
                    value={scenePresetId}
                    onChange={(e) => {
                      const next = e.currentTarget.value as UniverseScenePresetId;
                      setScenePresetId(next);
                      const preset = UNIVERSE_SCENE_PRESETS[next];
                      engineRef.current?.setConfig(preset.patch);
                      setCfg(engineRef.current?.getConfig() ?? cfg);
                    }}
                  >
                    {UNIVERSE_SCENE_PRESET_ORDER.map((id) => (
                      <option key={id} value={id}>
                        {UNIVERSE_SCENE_PRESETS[id].label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="universe-hud-label" title="背景星云的团簇数量（1=更接近 demo 的“单星云”效果；>1 可做多团/画廊展示）">
                  团簇
                  <input
                    type="number"
                    min={1}
                    max={20}
                    step={1}
                    value={cfg.galaxies}
                    onChange={(e) => {
                      const raw = Number(e.currentTarget.value);
                      if (!Number.isFinite(raw)) return;
                      const v = clamp(Math.floor(raw), 1, 20);
                      setBgGalaxies(v);
                      engineRef.current?.setConfig({ galaxies: v });
                      setCfg(engineRef.current?.getConfig() ?? cfg);
                    }}
                    style={{ width: 64 }}
                  />
                </label>
              </div>

              <div className="universe-hud-row">
                <button
                  className="btn-secondary"
                  onClick={() => {
                    const next = cfg.galaxyMode === "split" ? "mix" : "split";
                    engineRef.current?.setConfig({ galaxyMode: next });
                    setCfg(engineRef.current?.getConfig() ?? cfg);
                  }}
                  type="button"
                >
                  {cfg.galaxyMode === "split" ? "分区" : "混合"}
                </button>
                <button
                  className="btn-secondary"
                  onClick={() => {
                    engineRef.current?.setConfig({ autoRotate: !cfg.autoRotate });
                    setCfg(engineRef.current?.getConfig() ?? cfg);
                  }}
                  type="button"
                >
                  {cfg.autoRotate ? "自动旋转：开" : "自动旋转：关"}
                </button>
                <button className="btn-secondary" onClick={() => setAutoDegrade((v) => !v)} type="button">
                  {autoDegrade ? "自适应：开" : "自适应：关"}
                </button>
                <button
                  className="btn-secondary"
                  onClick={() => {
                    if (sceneSource === "demo") {
                      setScene(null);
                      setSceneSource("none");
                      return;
                    }
                    setScene(makeDemoScene(2000));
                    setSceneSource("demo");
                  }}
                  type="button"
                  title="仅用于测试：叠加一层“对话点”(setScene)"
                >
                  {sceneSource === "demo" ? "对话点：开" : "对话点：关"}
                </button>
                <button className="btn-secondary" onClick={() => setAdvancedOpen((v) => !v)} type="button">
                  {advancedOpen ? "高级：开" : "高级：关"}
                </button>
                <button
                  className="btn-secondary"
                  onClick={() => {
                    if (recording) stopRecording();
                    else startRecording();
                  }}
                  type="button"
                  title="录制当前画面为 WebM（实验性；若不支持会在缓存错误里提示）"
                >
                  {recording ? "停止录屏" : "录屏"}
                </button>
                <button
                  className="btn-secondary"
                  onClick={() => {
                    const canvas = canvasRef.current;
                    if (!canvas) return;
                    try {
                      const url = canvas.toDataURL("image/png");
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = `universe-${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
                      a.click();
                    } catch {
                      // ignore
                    }
                  }}
                  type="button"
                  title="导出当前画面为 PNG（实验性；若空白可尝试开关一次风格/分辨率后再试）"
                >
                  截图
                </button>
                <span className="universe-hud-meta">
                  FPS~{fpsAvg || "-"} · points={cfg.points.toLocaleString()} · stars={cfg.stars.toLocaleString()} · galaxies={cfg.galaxies} · mode={cfg.galaxyMode} · dpr≤{cfg.maxPixelRatio.toFixed(2)}
                </span>
              </div>

              <div className="universe-hud-row">
                <button
                  className="btn-secondary"
                  onClick={() => {
                    const on = cfg.topicEntropyInfluence > 0.001;
                    engineRef.current?.setConfig({ topicEntropyInfluence: on ? 0 : 0.85 });
                    setCfg(engineRef.current?.getConfig() ?? cfg);
                  }}
                  type="button"
                  title="用“摘要/主题列表熵”驱动点的聚集/发散（当前先用模拟熵分布演示）"
                >
                  {cfg.topicEntropyInfluence > 0.001 ? "主题聚散：开" : "主题聚散：关"}
                </button>

                <label className="universe-hud-label">
                  映射
                  <select
                    value={cfg.topicEntropyCurve}
                    disabled={cfg.topicEntropyInfluence <= 0.001}
                    onChange={(e) => {
                      const v = e.currentTarget.value as UniverseEngineConfig["topicEntropyCurve"];
                      engineRef.current?.setConfig({ topicEntropyCurve: v });
                      setCfg(engineRef.current?.getConfig() ?? cfg);
                    }}
                  >
                    <option value="linear">线性</option>
                    <option value="pow">幂</option>
                    <option value="logistic">S 形</option>
                  </select>
                </label>

                {cfg.topicEntropyCurve === "pow" ? (
                  <label className="universe-hud-label" title="γ 越大：更多点更集中，少数点更发散（非线性更强）">
                    γ
                    <input
                      type="range"
                      min={0.6}
                      max={3.5}
                      step={0.1}
                      value={cfg.topicEntropyCurveGamma}
                      disabled={cfg.topicEntropyInfluence <= 0.001}
                      onChange={(e) => {
                        engineRef.current?.setConfig({ topicEntropyCurveGamma: Number(e.currentTarget.value) });
                        setCfg(engineRef.current?.getConfig() ?? cfg);
                      }}
                    />
                    <span className="universe-hud-meta">{cfg.topicEntropyCurveGamma.toFixed(1)}</span>
                  </label>
                ) : null}

                <label className="universe-hud-label" title="雾比例：越大，越多点会被采样成高熵(发散)形态">
                  雾比例
                  <input
                    type="range"
                    min={0}
                    max={0.6}
                    step={0.02}
                    value={cfg.topicEntropySimFogMix}
                    disabled={cfg.topicEntropyInfluence <= 0.001}
                    onChange={(e) => {
                      engineRef.current?.setConfig({ topicEntropySimFogMix: Number(e.currentTarget.value) });
                      setCfg(engineRef.current?.getConfig() ?? cfg);
                    }}
                  />
                  <span className="universe-hud-meta">{Math.round(cfg.topicEntropySimFogMix * 100)}%</span>
                </label>
              </div>

              <div className="universe-hud-row">
                <label className="universe-hud-label">
                  边
                  <select
                    value={cfg.edgesMode}
                    onChange={(e) => {
                      const v = e.currentTarget.value as UniverseEngineConfig["edgesMode"];
                      engineRef.current?.setConfig({ edgesMode: v });
                      setCfg(engineRef.current?.getConfig() ?? cfg);
                    }}
                    title="线段会占用额外 GPU/CPU；建议只作为辅助结构（默认按 group 近邻生成）"
                  >
                    <option value="none">无</option>
                    <option value="hover">Hover(悬停)</option>
                    <option value="topk">TopK(近邻)</option>
                    <option value="threshold">阈值(距离)</option>
                  </select>
                </label>

                {cfg.edgesMode !== "none" ? (
                  <>
                    {cfg.edgesMode === "topk" || cfg.edgesMode === "hover" ? (
                      <label className="universe-hud-label" title="每个点连接的近邻数量（越大线越多）">
                        K
                        <input
                          type="number"
                          min={1}
                          max={12}
                          step={1}
                          value={cfg.edgesTopK}
                          onChange={(e) => {
                            const raw = Number(e.currentTarget.value);
                            if (!Number.isFinite(raw)) return;
                            engineRef.current?.setConfig({ edgesTopK: Math.max(1, Math.min(12, Math.floor(raw))) });
                            setCfg(engineRef.current?.getConfig() ?? cfg);
                          }}
                        />
                      </label>
                    ) : null}
                    {cfg.edgesMode === "threshold" || cfg.edgesMode === "hover" ? (
                      <label className="universe-hud-label" title="距离阈值（越大线越多；建议配合 maxEdges 控制上限）">
                        距离
                        <input
                          type="number"
                          min={20}
                          max={600}
                          step={5}
                          value={cfg.edgesDistance}
                          onChange={(e) => {
                            const raw = Number(e.currentTarget.value);
                            if (!Number.isFinite(raw)) return;
                            engineRef.current?.setConfig({ edgesDistance: Math.max(20, Math.min(600, Math.floor(raw))) });
                            setCfg(engineRef.current?.getConfig() ?? cfg);
                          }}
                        />
                      </label>
                    ) : null}
                    <label className="universe-hud-label" title="边的透明度（0=不可见）">
                      透明
                      <input
                        type="range"
                        min={0}
                        max={0.35}
                        step={0.01}
                        value={cfg.edgesOpacity}
                        onChange={(e) => {
                          engineRef.current?.setConfig({ edgesOpacity: Number(e.currentTarget.value) });
                          setCfg(engineRef.current?.getConfig() ?? cfg);
                        }}
                      />
                      <span className="universe-hud-meta">{Math.round(cfg.edgesOpacity * 100)}%</span>
                    </label>
                    <label className="universe-hud-label" title="只在同 group 内连边（更接近语义团簇）">
                      <input
                        type="checkbox"
                        checked={cfg.edgesSameGroupOnly}
                        onChange={(e) => {
                          engineRef.current?.setConfig({ edgesSameGroupOnly: e.currentTarget.checked });
                          setCfg(engineRef.current?.getConfig() ?? cfg);
                        }}
                      />
                      同组
                    </label>
                  </>
                ) : null}
              </div>

              {advancedOpen ? (
                <div className="universe-hud-advanced">
                  <div className="universe-hud-row">
                    <span className="universe-hud-meta" title="当前用于构建/读取 scene_cache 的库 ID（暂用：选中库；无则回退默认库）">
                      库={libIds.length > 0 ? libIds.join(",") : "-"}
                    </span>
                    <button
                      className="btn-secondary"
                      disabled={cacheBusy}
                      onClick={() => loadSceneCache()}
                      type="button"
                      title="从本机离线缓存读取 scene_cache 并渲染（若不存在则提示）"
                    >
                      加载缓存
                    </button>
                    <button
                      className="btn-secondary"
                      disabled={cacheBusy}
                      onClick={() => buildSceneCacheFromLibraries("manual")}
                      type="button"
                      title="V1：基于库数据启发式构建 scene_cache（当前用 digest_keywords/tags 做粗聚类；后续接向量/聚类/布局）"
                    >
                      {cacheBusy ? "生成中…" : "生成/更新索引"}
                    </button>
                    {cacheBusy ? (
                      <button className="btn-secondary" onClick={() => stopSceneCacheBuild()} type="button" title="请求取消后台构建（会在当前批次结束后停止）">
                        取消
                      </button>
                    ) : null}
                    <button
                      className="btn-secondary"
                      disabled={cacheBusy}
                      onClick={() => buildDemoSceneCache()}
                      type="button"
                      title="调试用：写入 demo 缓存（用于验证离线链路与渲染层 setScene）"
                    >
                      写入缓存(demo)
                    </button>
                    {cacheMsg ? <span className="universe-hud-meta">{cacheMsg}</span> : null}
                  </div>
                  <div className="universe-hud-row">
                    <label className="universe-hud-label" title="开启后：当缓存不存在时，等待用户空闲一段时间后自动触发“生成/更新索引”（避免占用前台交互资源）。">
                      <input type="checkbox" checked={autoBuild} onChange={(e) => setAutoBuild(e.currentTarget.checked)} />
                      自动生成(空闲)
                    </label>
                    <label className="universe-hud-label" title="用户无操作达到该时长才会自动触发构建。">
                      空闲ms
                      <input
                        type="number"
                        min={500}
                        max={60_000}
                        step={250}
                        value={autoBuildIdleMs}
                        onChange={(e) => {
                          const raw = Number(e.currentTarget.value);
                          if (!Number.isFinite(raw)) return;
                          setAutoBuildIdleMs(clamp(Math.floor(raw), 500, 60_000));
                        }}
                      />
                    </label>
                    <label className="universe-hud-label" title="自动触发后进入冷却，避免反复生成（0=不冷却）。">
                      冷却ms
                      <input
                        type="number"
                        min={0}
                        max={300_000}
                        step={1000}
                        value={autoBuildCooldownMs}
                        onChange={(e) => {
                          const raw = Number(e.currentTarget.value);
                          if (!Number.isFinite(raw)) return;
                          setAutoBuildCooldownMs(clamp(Math.floor(raw), 0, 300_000));
                        }}
                      />
                    </label>
                  </div>
                  <div className="universe-hud-row">
                    <label className="universe-hud-label" title="后台构建的温和节流：限制“每秒可用的计算预算”。0=关闭；越小越温和但更慢。">
                      CPU预算ms/s
                      <input
                        type="number"
                        min={0}
                        max={1000}
                        step={25}
                        value={buildThrottleBudgetMs}
                        onChange={(e) => {
                          const raw = Number(e.currentTarget.value);
                          if (!Number.isFinite(raw)) return;
                          setBuildThrottleBudgetMs(clamp(Math.floor(raw), 0, 1000));
                        }}
                      />
                    </label>
                    <label className="universe-hud-label" title="每处理多少条数据检查一次是否需要 sleep（越小：节流更及时，但开销更大）。">
                      检查间隔
                      <input
                        type="number"
                        min={1}
                        max={10_000}
                        step={25}
                        value={buildThrottleCheckEvery}
                        onChange={(e) => {
                          const raw = Number(e.currentTarget.value);
                          if (!Number.isFinite(raw)) return;
                          setBuildThrottleCheckEvery(clamp(Math.floor(raw), 1, 10_000));
                        }}
                      />
                    </label>
                    <span className="universe-hud-meta">提示：默认会按设备推断一个偏“快但不太抢”的值；若希望离开页面后仍继续生成，请把 CPU 预算设为 1..999（启用软限流）。</span>
                  </div>
                  <div className="universe-hud-row">
                    <label
                      className="universe-hud-label"
                      title="V1：自适应暂停（按“单核最高占用”采样）。当任一 CPU 核心占用超过阈值时暂停构建；0=关闭。"
                    >
                      CPU阈值%
                      <input
                        type="number"
                        min={0}
                        max={99}
                        step={1}
                        value={buildAdaptiveCpuMaxPct}
                        onChange={(e) => {
                          const raw = Number(e.currentTarget.value);
                          if (!Number.isFinite(raw)) return;
                          setBuildAdaptiveCpuMaxPct(clamp(Math.floor(raw), 0, 99));
                        }}
                      />
                    </label>
                    <label className="universe-hud-label" title="滞回：恢复阈值=CPU阈值-滞回（避免暂停/恢复抖动）。">
                      滞回%
                      <input
                        type="number"
                        min={0}
                        max={30}
                        step={1}
                        value={buildAdaptiveCpuHysteresisPct}
                        onChange={(e) => {
                          const raw = Number(e.currentTarget.value);
                          if (!Number.isFinite(raw)) return;
                          setBuildAdaptiveCpuHysteresisPct(clamp(Math.floor(raw), 0, 30));
                        }}
                      />
                    </label>
                    <label className="universe-hud-label" title="采样间隔：越小更敏感，但开销更大。">
                      采样ms
                      <input
                        type="number"
                        min={80}
                        max={10_000}
                        step={50}
                        value={buildAdaptiveCpuCheckEveryMs}
                        onChange={(e) => {
                          const raw = Number(e.currentTarget.value);
                          if (!Number.isFinite(raw)) return;
                          setBuildAdaptiveCpuCheckEveryMs(clamp(Math.floor(raw), 80, 10_000));
                        }}
                      />
                    </label>
                    <label className="universe-hud-label" title="暂停切片：越小取消更快，但 wake 更频繁。">
                      暂停切片ms
                      <input
                        type="number"
                        min={20}
                        max={2000}
                        step={20}
                        value={buildAdaptiveCpuSleepSliceMs}
                        onChange={(e) => {
                          const raw = Number(e.currentTarget.value);
                          if (!Number.isFinite(raw)) return;
                          setBuildAdaptiveCpuSleepSliceMs(clamp(Math.floor(raw), 20, 2000));
                        }}
                      />
                    </label>
                    <span className="universe-hud-meta">
                      提示：更激进=阈值更高；更温和=阈值更低（推荐先配合 CPU 预算使用）。
                    </span>
                  </div>
                  <div className="universe-hud-row">
                    <label className="universe-hud-label" title="核心点=星/丝状发光/对话点：限制 zoom in 时点不会变成大光球（更易定位与交互）。">
                      核心Max(px)
                      <input
                        type="number"
                        min={2}
                        max={80}
                        step={1}
                        value={cfg.coreMaxPointSize}
                        onChange={(e) => {
                          const raw = Number(e.currentTarget.value);
                          if (!Number.isFinite(raw)) return;
                          engineRef.current?.setConfig({ coreMaxPointSize: clamp(raw, 2, 80) });
                          setCfg(engineRef.current?.getConfig() ?? cfg);
                        }}
                      />
                    </label>
                    <label className="universe-hud-label" title="核心点距离缩放：越大，近处点增长越快（更“光球”）；越小更锐利。">
                      核心Dist
                      <input
                        type="number"
                        min={80}
                        max={900}
                        step={10}
                        value={cfg.coreDistScale}
                        onChange={(e) => {
                          const raw = Number(e.currentTarget.value);
                          if (!Number.isFinite(raw)) return;
                          engineRef.current?.setConfig({ coreDistScale: clamp(raw, 80, 900) });
                          setCfg(engineRef.current?.getConfig() ?? cfg);
                        }}
                      />
                    </label>
                    <label className="universe-hud-label" title="雾点=haze/dust：越大越柔但更吃 fill-rate；越小越省。">
                      雾Max(px)
                      <input
                        type="number"
                        min={4}
                        max={160}
                        step={1}
                        value={cfg.fogMaxPointSize}
                        onChange={(e) => {
                          const raw = Number(e.currentTarget.value);
                          if (!Number.isFinite(raw)) return;
                          engineRef.current?.setConfig({ fogMaxPointSize: clamp(raw, 4, 160) });
                          setCfg(engineRef.current?.getConfig() ?? cfg);
                        }}
                      />
                    </label>
                    <label className="universe-hud-label" title="雾点距离缩放：越大雾越“厚”，也更吃性能。">
                      雾Dist
                      <input
                        type="number"
                        min={80}
                        max={1600}
                        step={10}
                        value={cfg.fogDistScale}
                        onChange={(e) => {
                          const raw = Number(e.currentTarget.value);
                          if (!Number.isFinite(raw)) return;
                          engineRef.current?.setConfig({ fogDistScale: clamp(raw, 80, 1600) });
                          setCfg(engineRef.current?.getConfig() ?? cfg);
                        }}
                      />
                    </label>
                    <span className="universe-hud-meta">提示：未来“点=对话”交互通常建议核心Max更小。</span>
                  </div>
                  {cacheErr ? (
                    <div className="universe-hud-row">
                      <span className="universe-hud-meta" style={{ color: "#ffb4b4" }}>
                        {cacheErr}
                      </span>
                    </div>
                  ) : null}

                  <div className="universe-hud-row">
                    <label className="universe-hud-label" title="构建索引时的节点上限（会影响缓存与渲染负载）">
                      节点上限
                      <input
                        type="number"
                        min={100}
                        max={200_000}
                        step={100}
                        value={sceneLimit}
                        onChange={(e) => {
                          const raw = Number(e.currentTarget.value);
                          if (!Number.isFinite(raw)) return;
                          setSceneLimit(clamp(Math.floor(raw), 100, 200_000));
                        }}
                      />
                    </label>

                    <label className="universe-hud-label" title="把 digest_keywords/tags 转成 topics 的策略（用于熵与粗布局；后续会替换为向量/聚类/布局）">
                      Topics
                      <select
                        value={topicsStrategy}
                        onChange={(e) => setTopicsStrategy(e.currentTarget.value as TopicsStrategy)}
                      >
                        <option value="keywords_only">仅摘要关键词</option>
                        <option value="keywords_plus_tags">关键词+标签</option>
                        <option value="keywords_boost_tags">标签加权(增强)</option>
                        <option value="tags_only">仅标签</option>
                      </select>
                    </label>
                  </div>

                  <div className="universe-hud-row">
                    <label className="universe-hud-label" title="标签参与 topics 的权重（越大：标签越影响聚类/熵；0=不参与）">
                      Tag 权重
                      <input
                        type="range"
                        min={0}
                        max={2.0}
                        step={0.05}
                        value={tagTopicWeight}
                        onChange={(e) => setTagTopicWeight(clamp(Number(e.currentTarget.value), 0, 5))}
                      />
                      <span className="universe-hud-meta">{tagTopicWeight.toFixed(2)}</span>
                    </label>
                    <label className="universe-hud-label" title="最多取多少个 tag 参与 topics（0=不取）">
                      Tag 数量
                      <input
                        type="number"
                        min={0}
                        max={30}
                        step={1}
                        value={tagTopicMax}
                        onChange={(e) => {
                          const raw = Number(e.currentTarget.value);
                          if (!Number.isFinite(raw)) return;
                          setTagTopicMax(clamp(Math.floor(raw), 0, 30));
                        }}
                      />
                    </label>
                  </div>

                  <div className="universe-hud-row">
                    <span className="universe-hud-meta">库选择（{libIds.length} / {boot?.libraries?.length ?? 0}）</span>
                    <button
                      className="btn-secondary"
                      disabled={suggestedLibIds.length === 0}
                      onClick={() => setLibIds(normalizeLibraryIds(suggestedLibIds))}
                      type="button"
                      title="把主界面当前勾选库作为星云渲染输入（一次性套用，不会持续跟随）"
                    >
                      套用主界面库
                    </button>
                    <button
                      className="btn-secondary"
                      disabled={!boot?.defaultLibraryId}
                      onClick={() => setLibIds(boot?.defaultLibraryId ? normalizeLibraryIds([boot.defaultLibraryId]) : [])}
                      type="button"
                      title="只使用默认库"
                    >
                      只选默认库
                    </button>
                    <button
                      className="btn-secondary"
                      disabled={!boot || boot.libraries.length === 0}
                      onClick={() => setLibIds(normalizeLibraryIds((boot?.libraries ?? []).map((l) => l.id)))}
                      type="button"
                      title="全选所有库（可能更慢）"
                    >
                      全选
                    </button>
                  </div>

                  {bootErr ? (
                    <div className="universe-hud-row">
                      <span className="universe-hud-meta" style={{ color: "#ffb4b4" }}>
                        库列表加载失败：{bootErr}
                      </span>
                    </div>
                  ) : null}

                  {boot ? (
                    <div className="universe-lib-list" style={{ maxHeight: 180, overflow: "auto", display: "flex", flexDirection: "column", gap: 6 }}>
                      {(boot.libraries || []).map((l: LibraryInfo) => {
                        const checked = libIds.includes(l.id);
                        return (
                          <label key={l.id} className="toggle" style={{ alignItems: "center" }}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                const on = e.currentTarget.checked;
                                setLibIds((prev) => {
                                  const next = on ? [...prev, l.id] : prev.filter((x) => x !== l.id);
                                  return normalizeLibraryIds(next);
                                });
                              }}
                            />
                            {l.name}
                          </label>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="universe-hud-row">
                      <span className="universe-hud-meta">库列表加载中…</span>
                    </div>
                  )}

                  <div className="universe-hud-row">
                    <label className="universe-hud-label" title="平均帧率持续低于该阈值，会触发一次降级步骤">
                      阈值FPS
                      <input
                        type="number"
                        min={20}
                        max={120}
                        step={1}
                        value={autoDegradeCfg.targetFps}
                        onChange={(e) => updateAutoDegradeCfg({ targetFps: Number(e.currentTarget.value) })}
                      />
                    </label>
                    <label className="universe-hud-label" title="连续低帧累计达到该时间后触发降级">
                      连续ms
                      <input
                        type="number"
                        min={200}
                        max={10_000}
                        step={50}
                        value={autoDegradeCfg.streakMs}
                        onChange={(e) => updateAutoDegradeCfg({ streakMs: Number(e.currentTarget.value) })}
                      />
                    </label>
                    <label className="universe-hud-label" title="每次降级后进入冷却，避免反复抖动">
                      冷却ms
                      <input
                        type="number"
                        min={100}
                        max={10_000}
                        step={50}
                        value={autoDegradeCfg.cooldownMs}
                        onChange={(e) => updateAutoDegradeCfg({ cooldownMs: Number(e.currentTarget.value) })}
                      />
                    </label>
                    <label className="universe-hud-label" title="重建节流：频繁改参数时合并重建（越大越省 CPU，但反馈会更慢）">
                      节流ms
                      <input
                        type="number"
                        min={0}
                        max={2000}
                        step={20}
                        value={cfg.rebuildDebounceMs}
                        onChange={(e) => {
                          const raw = Number(e.currentTarget.value);
                          if (!Number.isFinite(raw)) return;
                          const v = clamp(Math.floor(raw), 0, 2000);
                          try {
                            localStorage.setItem(UNIVERSE_REBUILD_DEBOUNCE_KEY, String(v));
                          } catch {
                            // ignore
                          }
                          engineRef.current?.setConfig({ rebuildDebounceMs: v });
                          setCfg(engineRef.current?.getConfig() ?? cfg);
                        }}
                      />
                    </label>
                    <label className="universe-hud-label" title="重建切片：worker 每次连续计算最多占用多少 ms（0=关闭，最快但 CPU 峰值更高；越小越平滑但总耗时更长）">
                      切片ms
                      <input
                        type="number"
                        min={0}
                        max={50}
                        step={1}
                        value={cfg.rebuildChunkMs}
                        onChange={(e) => {
                          const raw = Number(e.currentTarget.value);
                          if (!Number.isFinite(raw)) return;
                          const v = clamp(Math.floor(raw), 0, 50);
                          try {
                            localStorage.setItem(UNIVERSE_REBUILD_CHUNK_MS_KEY, String(v));
                          } catch {
                            // ignore
                          }
                          engineRef.current?.setConfig({ rebuildChunkMs: v });
                          setCfg(engineRef.current?.getConfig() ?? cfg);
                        }}
                      />
                    </label>
                  </div>

                  <div className="universe-hud-row">
                    <button
                      className="btn-secondary"
                      onClick={() => {
                        applyDegradeStepNow();
                        setCfg(engineRef.current?.getConfig() ?? cfg);
                      }}
                      type="button"
                      title="手动执行一次降级（便于调参验证“对视觉效果影响最小”的策略）"
                    >
                      降级一步
                    </button>
                    <button
                      className="btn-secondary"
                      onClick={() => setAutoDegradeCfg(systemDefaultAutoDegradeCfg())}
                      type="button"
                      title="恢复系统默认策略（按设备自动生成）"
                    >
                      重置策略
                    </button>
                    <button className="btn-secondary" onClick={() => setDegradeHelpOpen(true)} type="button">
                      说明
                    </button>
                    <span className="universe-hud-meta">提示：策略参数会自动保存到本机。</span>
                  </div>

                  <div className="universe-hud-row">
                    {(() => {
                      const st = engineRef.current?.getStats();
                      const sMs = st?.lastStarsBuildMs != null ? `${Math.round(st.lastStarsBuildMs)}ms` : "-";
                      const nMs = st?.lastNebulaBuildMs != null ? `${Math.round(st.lastNebulaBuildMs)}ms` : "-";
                      const sb = st ? (st.lastStarsBytes / (1024 * 1024)).toFixed(1) : "-";
                      const nb = st ? (st.lastNebulaBytes / (1024 * 1024)).toFixed(1) : "-";
                      return (
                        <span className="universe-hud-meta">
                          重建耗时：stars~{sMs} · nebula~{nMs} ｜ 内存估算：stars~{sb}MB · nebula~{nb}MB
                        </span>
                      );
                    })()}
                  </div>

                  <div className="universe-hud-steps">
                    {(() => {
                      const rows: { key: DegradeStepKey; label: string }[] = [
                        { key: "maxPixelRatio", label: "分辨率上限(dpr)" },
                        { key: "bloomDownsample", label: "辉光降采样(bloom)" },
                        { key: "stars", label: "背景星(stars)" },
                        { key: "points", label: "星云点(points)" },
                        { key: "bloomStrength", label: "辉光(bloom)" },
                      ];
                      return rows.map(({ key, label }) => {
                        const st = getStep(key);
                        const isMul = key === "stars" || key === "points";
                        return (
                          <div key={key} className="universe-hud-step">
                            <label className="universe-hud-label">
                              <input
                                type="checkbox"
                                checked={st.enabled}
                                onChange={(e) => updateAutoDegradeStep(key, { enabled: e.currentTarget.checked })}
                              />
                              {label}
                            </label>
                            <label className="universe-hud-label" title="越小越先执行">
                              优先级
                              <input
                                type="number"
                                min={1}
                                max={8}
                                step={1}
                                value={st.priority}
                                onChange={(e) => updateAutoDegradeStep(key, { priority: Number(e.currentTarget.value) })}
                              />
                            </label>
                            <label className="universe-hud-label" title="降级到该值就停止继续降">
                              最小
                              <input
                                type="number"
                                step={isMul ? 1000 : 0.05}
                                value={st.min}
                                onChange={(e) => updateAutoDegradeStep(key, { min: Number(e.currentTarget.value) })}
                              />
                            </label>
                            {isMul ? (
                              <label className="universe-hud-label" title="每次降级乘以该比例（越接近 1，降级越温和）">
                                比例
                                <input
                                  type="number"
                                  min={0.5}
                                  max={0.99}
                                  step={0.01}
                                  value={st.factor ?? 0.85}
                                  onChange={(e) => updateAutoDegradeStep(key, { factor: Number(e.currentTarget.value) })}
                                />
                              </label>
                            ) : (
                              <label className="universe-hud-label" title="每次降级减去该步长">
                                步长
                                <input
                                  type="number"
                                  min={0.05}
                                  max={0.5}
                                  step={0.05}
                                  value={st.step ?? 0.15}
                                  onChange={(e) => updateAutoDegradeStep(key, { step: Number(e.currentTarget.value) })}
                                />
                              </label>
                            )}
                          </div>
                        );
                      });
                    })()}
                  </div>

                  <div className="universe-hud-meta" style={{ lineHeight: 1.55 }}>
                    说明：建议把“优先级”排成先影响最小的参数（通常先降 dpr / bloom 降采样，再降 stars/points，最后才降 bloom 强度）。
                    你可以通过“降级一步”对比观感，调出“对视觉效果影响最小”的组合。
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {err ? (
            <div className="universe-overlay">
              <div className="panel">
                <div className="panel-title">无法启动 WebGL</div>
                <div className="small" style={{ lineHeight: 1.6 }}>
                  {err}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {degradeHelpOpen ? (
        <div
          className="modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setDegradeHelpOpen(false);
          }}
        >
          <div className="modal modal-wide">
            <div className="modal-title">自适应降级说明</div>
            <div className="modal-body">
              {`目标：在“不卡顿”的前提下，尽量维持真实星云观感（把对视觉影响更小的降级放前面）。

触发逻辑：
- 以 FPS 的 EMA（指数滑动平均）作为“稳定帧率”估计。
- 当 EMA 连续低于“阈值FPS”达到“连续ms”，触发一次“降级一步”，随后进入“冷却ms”。

每个参数的直观影响：
- 分辨率上限(dpr)：通常收益最大；会让画面略“糊”但整体氛围保留较好。
- 辉光降采样(bloom)：收益很大；会让辉光更“柔”和更少细节，但通常比直接关 bloom 更自然。
- 背景星(stars)：对星云主体影响小，通常可先降（亮星仍保留）。
- 星云点(points)：会减少细节/纤维感，降太多会变“空”。
- 辉光(bloom)：会降低“发光/梦幻”氛围；通常不建议太早降到很低。

建议：
- 你可以把“优先级”设置成：dpr → bloom降采样 → stars → points → bloom强度（或按你主观观感微调）。
- 用“降级一步”反复对比，找到“对视觉影响最小”的组合。`}
            </div>
            <div className="modal-actions">
              <button className="btn-secondary" onClick={() => setDegradeHelpOpen(false)} type="button">
                关闭
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

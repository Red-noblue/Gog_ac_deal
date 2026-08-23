// Universe config helpers (V0): split visual/performance knobs for UI and tuning.

import type { UniverseEngineConfig } from "./engine";

export type UniversePerformanceConfig = Pick<
  UniverseEngineConfig,
  | "points"
  | "stars"
  | "galaxies"
  | "clustersPerGalaxy"
  | "galaxySpacing"
  | "bloomMode"
  | "bloomStrength"
  | "bloomRadius"
  | "bloomThreshold"
  | "bloomDownsample"
  | "maxPixelRatio"
  | "hazeResScale"
  | "dustResScale"
  | "fogPointWeight"
  | "hazeSizeMul"
  | "hazeAlphaMul"
  | "dustSizeMul"
  | "dustAlphaMul"
  | "fogAlphaCutoff"
  | "fogCompositeMode"
  | "fogSampleBuckets"
  | "fogUpdateEvery"
  | "fogTemporalBlend"
  | "coreMaxPointSize"
  | "coreDistScale"
  | "fogMaxPointSize"
  | "fogDistScale"
  | "rebuildDebounceMs"
  | "rebuildChunkMs"
>;

export type UniverseVisualConfig = Omit<UniverseEngineConfig, keyof UniversePerformanceConfig>;

export const UNIVERSE_PERF_KEYS = [
  "points",
  "stars",
  "galaxies",
  "clustersPerGalaxy",
  "galaxySpacing",
  "bloomMode",
  "bloomStrength",
  "bloomRadius",
  "bloomThreshold",
  "bloomDownsample",
  "maxPixelRatio",
  "hazeResScale",
  "dustResScale",
  "fogPointWeight",
  "hazeSizeMul",
  "hazeAlphaMul",
  "dustSizeMul",
  "dustAlphaMul",
  "fogAlphaCutoff",
  "fogCompositeMode",
  "fogSampleBuckets",
  "fogUpdateEvery",
  "fogTemporalBlend",
  "coreMaxPointSize",
  "coreDistScale",
  "fogMaxPointSize",
  "fogDistScale",
  "rebuildDebounceMs",
  "rebuildChunkMs",
] as const satisfies ReadonlyArray<keyof UniversePerformanceConfig>;

export const UNIVERSE_VISUAL_KEYS = [
  "galaxyMode",
  "style",
  "exposure",
  "starBrightness",
  "starAlpha",
  "starBandMix",
  "starBandThickness",
  "controlsMode",
  "autoRotate",
] as const satisfies ReadonlyArray<keyof UniverseVisualConfig>;

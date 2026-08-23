// Universe presets (V0): quality/performance presets shared by demo & desktop.

import type { UniverseEngineConfig } from "./engine";

export type UniverseQualityPresetId = "ultra" | "high" | "medium" | "low";

export const UNIVERSE_QUALITY_PRESETS: Record<
  UniverseQualityPresetId,
  { label: string; patch: Partial<UniverseEngineConfig> }
> = {
  ultra: {
    label: "Ultra",
    patch: {
      points: 20_000,
      stars: 160_000,
      maxPixelRatio: 1.25,
      bloomMode: "cheap",
      bloomStrength: 0.0,
      bloomRadius: 0.3,
      bloomThreshold: 0.38,
      bloomDownsample: 0.75,
      hazeResScale: 1.0,
      dustResScale: 1.0,
      fogUpdateEvery: 1,
      fogTemporalBlend: 0.0,
    },
  },
  high: {
    label: "High",
    patch: {
      points: 20_000,
      stars: 120_000,
      maxPixelRatio: 1.0,
      bloomMode: "cheap",
      bloomStrength: 0.0,
      bloomRadius: 0.28,
      bloomThreshold: 0.4,
      bloomDownsample: 0.65,
      hazeResScale: 1.0,
      dustResScale: 1.0,
      fogUpdateEvery: 1,
      fogTemporalBlend: 0.0,
    },
  },
  medium: {
    label: "Medium",
    patch: {
      points: 15_000,
      stars: 90_000,
      maxPixelRatio: 0.9,
      bloomMode: "cheap",
      bloomStrength: 0.0,
      bloomRadius: 0.26,
      bloomThreshold: 0.42,
      bloomDownsample: 0.55,
      hazeResScale: 0.75,
      dustResScale: 0.75,
      fogUpdateEvery: 2,
      fogTemporalBlend: 0.06,
    },
  },
  low: {
    label: "Low",
    patch: {
      points: 8_000,
      stars: 50_000,
      maxPixelRatio: 0.8,
      bloomMode: "cheap",
      bloomStrength: 0.0,
      bloomRadius: 0.22,
      bloomThreshold: 0.45,
      bloomDownsample: 0.45,
      hazeResScale: 0.5,
      dustResScale: 0.5,
      fogUpdateEvery: 4,
      fogTemporalBlend: 0.08,
    },
  },
};

export const UNIVERSE_QUALITY_PRESET_ORDER: UniverseQualityPresetId[] = ["ultra", "high", "medium", "low"];

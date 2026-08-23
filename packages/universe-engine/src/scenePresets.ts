// Universe "scene presets" (V0): background / postprocessing / starfield presets.

import type { UniverseEngineConfig } from "./engine";

export type UniverseScenePresetId = "default" | "deep_space" | "milky_way" | "dream";

export const UNIVERSE_SCENE_PRESETS: Record<UniverseScenePresetId, { label: string; patch: Partial<UniverseEngineConfig> }> = {
  default: {
    label: "默认",
    patch: {
      exposure: 1.15,
      bloomMode: "cheap",
      bloomStrength: 0.0,
      bloomRadius: 0.3,
      bloomThreshold: 0.38,
      starBrightness: 1.0,
      starAlpha: 1.0,
      starBandMix: 0.65,
      starBandThickness: 0.18,
    },
  },
  deep_space: {
    label: "深空(更暗)",
    patch: {
      exposure: 1.02,
      bloomMode: "cheap",
      bloomStrength: 0.0,
      bloomRadius: 0.26,
      bloomThreshold: 0.44,
      starBrightness: 0.75,
      starAlpha: 0.8,
      starBandMix: 0.55,
      starBandThickness: 0.2,
    },
  },
  milky_way: {
    label: "银河带(更明显)",
    patch: {
      exposure: 1.08,
      bloomMode: "cheap",
      bloomStrength: 0.2,
      bloomRadius: 0.26,
      bloomThreshold: 0.42,
      starBrightness: 0.85,
      starAlpha: 0.9,
      starBandMix: 0.92,
      starBandThickness: 0.12,
    },
  },
  dream: {
    label: "梦幻(强辉光)",
    patch: {
      exposure: 1.22,
      bloomMode: "unreal",
      bloomStrength: 1.1,
      bloomRadius: 0.42,
      bloomThreshold: 0.32,
      starBrightness: 1.05,
      starAlpha: 1.05,
      starBandMix: 0.62,
      starBandThickness: 0.16,
    },
  },
};

export const UNIVERSE_SCENE_PRESET_ORDER: UniverseScenePresetId[] = ["default", "deep_space", "milky_way", "dream"];

// Universe engine public exports (V0).

export { createUniverseEngine } from "./engine";
export type {
  GalaxyMode,
  NebulaStyleMode,
  TopicEntropyCurveMode,
  UniverseControlsMode,
  UniverseEngine,
  UniverseEngineConfig,
  UniverseEngineStats,
} from "./engine";
export type { UniversePerformanceConfig, UniverseVisualConfig } from "./config";
export { UNIVERSE_PERF_KEYS, UNIVERSE_VISUAL_KEYS } from "./config";
export type { UniverseQualityPresetId } from "./presets";
export { UNIVERSE_QUALITY_PRESETS, UNIVERSE_QUALITY_PRESET_ORDER } from "./presets";
export type { UniverseScenePresetId } from "./scenePresets";
export { UNIVERSE_SCENE_PRESETS, UNIVERSE_SCENE_PRESET_ORDER } from "./scenePresets";
export type { TopicWeightItem } from "./topicEntropy";
export { topicEntropy01FromWeights, topicEntropy01FromTopics, topicFocus01FromTopics } from "./topicEntropy";
export type { UniverseRgb, UniverseScene, UniverseSceneCacheV1, UniverseSceneEdge, UniverseSceneMeta, UniverseSceneNode, UniverseVec3 } from "./scene";

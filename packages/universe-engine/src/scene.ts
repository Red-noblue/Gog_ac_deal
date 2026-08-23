// Universe scene contract (V0): shared node/edge/meta types for backend/frontend.

import type { UniverseEngineConfig } from "./engine";
import type { TopicWeightItem } from "./topicEntropy";

export type UniverseVec3 = [number, number, number];
export type UniverseRgb = [number, number, number]; // linear-ish, typically [0..~3] after intensity

export type UniverseSceneNode = {
  id: string;
  pos: UniverseVec3;

  // Optional render hints (if omitted, renderer can derive defaults).
  color?: UniverseRgb;
  size?: number;

  // Optional semantics / grouping.
  group?: string;
  weight?: number;

  // Optional provenance.
  libraryId?: string;
  createdAt?: string; // ISO string
  tags?: string[];

  // Optional topic list (preferred real-data form). If provided, renderer/builder can derive entropy.
  topics?: TopicWeightItem[];

  // Optional semantics for “聚集-发散” mapping.
  topicEntropy01?: number; // 0 = focused, 1 = diffuse
};

export type UniverseSceneEdge = {
  source: string;
  target: string;
  weight?: number;
  kind?: string;
};

export type UniverseSceneMeta = {
  version: 1;
  builtAt: string; // ISO string
  libraryIds: string[];
  // Stable IDs for cache invalidation / debugging.
  dataHash?: string;
  engineVersion?: string;
};

export type UniverseScene = {
  meta: UniverseSceneMeta;
  nodes: UniverseSceneNode[];
  edges?: UniverseSceneEdge[];
};

// Offline artifact (V0 schema only): persisted scene cache used for offline rendering.
export type UniverseSceneCacheV1 = {
  kind: "scene_cache";
  version: 1;
  savedAt: string; // ISO string
  scene: UniverseScene;
  // Scene build inputs (optional; helps invalidate caches).
  buildConfig?: Partial<UniverseEngineConfig>;
};

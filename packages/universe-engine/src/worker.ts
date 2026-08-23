/// <reference lib="webworker" />
// Universe worker: offload expensive stars/nebula generation to a Web Worker.

import { buildNebulaLayers, buildNebulaLayersAsync, buildStarfield, buildStarfieldAsync } from "./generation";
import { buildEdgesSegments } from "./edges";
import type { GalaxyMode, NebulaStyleMode, UniverseEngineConfig } from "./engine";

type MsgBuildStars = {
  id: number;
  type: "buildStars";
  count: number;
  seed: number;
  chunkMs?: number;
  opts: Partial<{
    bandMix: number;
    bandThickness: number;
    brightness: number;
    alpha: number;
  }>;
};

type MsgBuildNebula = {
  id: number;
  type: "buildNebula";
  seed: number;
  chunkMs?: number;
  cfg: Pick<
    UniverseEngineConfig,
    | "points"
    | "galaxies"
    | "clustersPerGalaxy"
    | "galaxySpacing"
    | "fogPointWeight"
    | "topicEntropyInfluence"
    | "topicEntropyCurve"
    | "topicEntropyCurveGamma"
    | "topicEntropyCurveLogisticA"
    | "topicEntropyCurveLogisticB"
    | "topicEntropySimFogMix"
    | "topicEntropySimCoreGamma"
    | "topicEntropySimFogGamma"
  >;
  mode: GalaxyMode;
  style: NebulaStyleMode;
};

type MsgBuildEdges = {
  id: number;
  type: "buildEdges";
  mode: "topk" | "threshold";
  chunkMs?: number;
  positions: Float32Array;
  groups?: Uint32Array;
  topK?: number;
  distance?: number;
  maxEdges: number;
  cellSize?: number;
  sameGroupOnly?: boolean;
};

type WorkerRequest = MsgBuildStars | MsgBuildNebula | MsgBuildEdges;

type WorkerResponse =
  | { id: number; type: "buildStars"; result: ReturnType<typeof buildStarfield> }
  | { id: number; type: "buildNebula"; result: ReturnType<typeof buildNebulaLayers> }
  | { id: number; type: "buildEdges"; result: ReturnType<typeof buildEdgesSegments> }
  | { id: number; type: "error"; message: string };

function asErrMessage(e: unknown) {
  if (e instanceof Error) return e.message || String(e);
  return String(e);
}

function post<T extends WorkerResponse>(msg: T, transfer?: Transferable[]) {
  // eslint-disable-next-line no-restricted-globals
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg, transfer || []);
}

let jobChain: Promise<void> = Promise.resolve();

async function handle(m: WorkerRequest) {
  if (m.type === "buildStars") {
    const chunkMs = Math.max(0, Math.floor((m as MsgBuildStars).chunkMs ?? 0));
    const r = chunkMs > 0 ? await buildStarfieldAsync(m.count, m.seed, m.opts, { chunkMs }) : buildStarfield(m.count, m.seed, m.opts);
    if (!r) return;
    const transfer: Transferable[] = [r.positions.buffer, r.colors.buffer, r.sizes.buffer, r.alphas.buffer];
    post({ id: m.id, type: "buildStars", result: r }, transfer);
    return;
  }
  if (m.type === "buildNebula") {
    const chunkMs = Math.max(0, Math.floor((m as MsgBuildNebula).chunkMs ?? 0));
    const out =
      chunkMs > 0
        ? await buildNebulaLayersAsync(m.cfg, m.mode, m.style, m.seed, { chunkMs })
        : buildNebulaLayers(m.cfg, m.mode, m.style, m.seed);
    if (!out) return;
    const transfer: Transferable[] = [
      out.haze.positions.buffer,
      out.haze.colors.buffer,
      out.haze.sizes.buffer,
      out.haze.alphas.buffer,
      out.emission.positions.buffer,
      out.emission.colors.buffer,
      out.emission.sizes.buffer,
      out.emission.alphas.buffer,
      out.dust.positions.buffer,
      out.dust.colors.buffer,
      out.dust.sizes.buffer,
      out.dust.alphas.buffer,
    ];
    post({ id: m.id, type: "buildNebula", result: out }, transfer);
    return;
  }
  if (m.type === "buildEdges") {
    const out = buildEdgesSegments({
      mode: m.mode,
      positions: m.positions,
      groups: m.groups,
      topK: m.topK,
      distance: m.distance,
      maxEdges: m.maxEdges,
      cellSize: m.cellSize,
      sameGroupOnly: m.sameGroupOnly,
    });
    const transfer: Transferable[] = [out.positions.buffer];
    post({ id: m.id, type: "buildEdges", result: out }, transfer);
    return;
  }
}

// eslint-disable-next-line no-restricted-globals
(self as unknown as DedicatedWorkerGlobalScope).onmessage = (e: MessageEvent<WorkerRequest>) => {
  const m = e.data;
  if (!m || typeof m !== "object") return;
  jobChain = jobChain
    .then(() => handle(m))
    .catch((err) => {
      post({ id: (m as any).id ?? -1, type: "error", message: asErrMessage(err) });
    });
};

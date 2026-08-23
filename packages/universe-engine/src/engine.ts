// Universe engine (V0): Three.js nebula point-cloud renderer for Desktop.

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { TrackballControls } from "three/examples/jsm/controls/TrackballControls.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { Pass, FullScreenQuad } from "three/examples/jsm/postprocessing/Pass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { buildNebulaLayers, buildStarfield } from "./generation";
import type { NebulaLayersOut, StarfieldResult } from "./generation";
import type { UniverseScene, UniverseSceneNode } from "./scene";
import { topicEntropy01FromTopics } from "./topicEntropy";
import { buildEdgesSegments } from "./edges";

export type GalaxyMode = "split" | "mix";
export type NebulaStyleMode =
  | "classic"
  | "orion"
  | "pillars"
  | "helix"
  | "veil"
  | "rosette"
  | "carina"
  | "crab"
  | "trifid"
  | "gallery";
export type TopicEntropyCurveMode = "linear" | "pow" | "logistic";
export type UniverseEdgesMode = "none" | "hover" | "topk" | "threshold";
export type UniverseControlsMode = "orbit" | "trackball" | "trackball_upright";
export type BloomMode = "unreal" | "cheap";
export type FogCompositeMode = "add" | "screen" | "premult";

export type UniverseEngineConfig = {
  points: number;
  stars: number;
  galaxies: number;
  clustersPerGalaxy: number;
  galaxySpacing: number;
  galaxyMode: GalaxyMode;
  style: NebulaStyleMode;

  // Post effects / tone mapping.
  exposure: number;
  bloomMode: BloomMode;
  bloomStrength: number;
  bloomRadius: number;
  bloomThreshold: number;
  // Downsample bloom buffers relative to the renderer/composer resolution.
  // 1.0 = full resolution, 0.5 = half, 0.25 = quarter. Lower = faster.
  bloomDownsample: number;
  // Cap devicePixelRatio (performance knob).
  maxPixelRatio: number;
  // Optional override for the devicePixelRatio used to size the renderer/composer.
  // Useful for demo calibration / benchmarking (e.g. "supersample to find the FPS cliff").
  // When unset/<=0, we use `window.devicePixelRatio`.
  devicePixelRatioOverride?: number;
  // Render haze/dust into low-res render targets then composite (major fill-rate saver).
  // 1.0 = full resolution, 0.5 = half, 0.25 = quarter. Lower = faster/softer.
  hazeResScale: number;
  dustResScale: number;
  // Nebula layer allocation: scale the probability of choosing haze/dust vs emission when generating points.
  // <1 => more emission (sharper filaments, less overdraw). >1 => more fog/dust (softer, heavier).
  fogPointWeight: number;
  // Fog style/perf knobs (avoid expensive geometry rebuilds by using shader multipliers).
  hazeSizeMul: number;
  hazeAlphaMul: number;
  dustSizeMul: number;
  dustAlphaMul: number;
  // Discard threshold for haze/dust sprite alpha (higher = less overdraw, but can look harsher).
  fogAlphaCutoff: number;
  // Fog composite mode when the low-res fog pipeline is active (hazeResScale/dustResScale < 1).
  // - add: base + haze (classic additive glow)
  // - screen: screen-like (less blowout in highlights)
  // - premult: approximate premultiplied alpha blend (more "fog over background")
  fogCompositeMode: FogCompositeMode;
  // Optional stochastic subsampling buckets for fog points when temporal mode is enabled.
  // 1 = off (render all fog points). 2/4/8... = render only ~1/N points per update frame.
  // Intended as a last-resort GPU fill/vertex saver under heavy pressure (can introduce mild grain).
  fogSampleBuckets: number;
  // Temporal fog update: when low-res fog pipeline is active, only re-render haze/dust RTs every N frames.
  // 1 = every frame (best quality), 2 = every other frame, etc.
  fogUpdateEvery: number;
  // Temporal accumulation for low-res fog (EMA). 0 disables. When enabled (and fogUpdateEvery>1),
  // we can render only a subset of fog points each frame and accumulate over time.
  fogTemporalBlend: number;

  // Scheduler knobs (CPU protection).
  rebuildDebounceMs: number;
  // If >0, the worker will cooperatively yield every ~rebuildChunkMs to avoid long CPU hogs.
  // 0 = run the build in one go (fastest, but with higher CPU spikes).
  rebuildChunkMs: number;

  // Background stars.
  starBrightness: number;
  starAlpha: number;
  starBandMix: number;
  starBandThickness: number;

  // Point sprite sizing (helps zoom/interaction clarity).
  // "core" applies to stars + emission + conversation nodes.
  // "fog" applies to haze + dust layers (typically larger/softer).
  coreMaxPointSize: number; // CSS px
  coreDistScale: number; // CSS px attenuation scale
  fogMaxPointSize: number; // CSS px
  fogDistScale: number; // CSS px attenuation scale

  // Topic dispersion mapping (V0: simulated until real data is wired).
  // Entropy in [0,1]: 0 = very focused, 1 = very diffuse.
  topicEntropyInfluence: number; // 0..1 (0 = ignore, 1 = fully drive cloud/filament spread)
  topicEntropyCurve: TopicEntropyCurveMode;
  topicEntropyCurveGamma: number; // for "pow"
  topicEntropyCurveLogisticA: number; // for "logistic"
  topicEntropyCurveLogisticB: number; // for "logistic"
  topicEntropySimFogMix: number; // 0..1 (fraction of diffuse samples)
  topicEntropySimCoreGamma: number; // >0 (u^gamma -> skew to 0)
  topicEntropySimFogGamma: number; // >0 (1-u^gamma -> skew to 1)

  // Controls.
  controlsMode: UniverseControlsMode;
  autoRotate: boolean;

  // Graph edges (V0): lightweight line segments derived from nodes.
  edgesMode: UniverseEdgesMode;
  edgesTopK: number;
  edgesMax: number;
  edgesCellSize: number;
  edgesDistance: number;
  edgesOpacity: number;
  edgesSameGroupOnly: boolean;
};

export type UniverseEngine = {
  getConfig: () => UniverseEngineConfig;
  setConfig: (patch: Partial<UniverseEngineConfig>) => void;
  setScene: (scene: UniverseScene | null) => void;
  resize: (width: number, height: number) => void;
  resetView: () => void;
  getStats: () => UniverseEngineStats;
  dispose: () => void;
};

export type UniverseEngineStats = {
  // Last build durations (ms) for geometry rebuilds.
  lastStarsBuildMs: number | null;
  lastNebulaBuildMs: number | null;

  // Approx bytes for current GPU buffers (based on TypedArray sizes).
  lastStarsBytes: number;
  lastNebulaBytes: number;
  lastEdgesBuildMs: number | null;
  lastEdgesBytes: number;

  // Simple rebuild scheduler state.
  starsPending: boolean;
  nebulaPending: boolean;
  edgesPending: boolean;
  starsInFlight: boolean;
  nebulaInFlight: boolean;
  edgesInFlight: boolean;

  // Render surface stats (useful for performance debugging / HUD overlays).
  cssWidth: number;
  cssHeight: number;
  rendererPixelRatio: number;
  drawingBufferWidth: number;
  drawingBufferHeight: number;
  bloomBufferWidth: number;
  bloomBufferHeight: number;
  hazeBufferWidth: number;
  hazeBufferHeight: number;
  dustBufferWidth: number;
  dustBufferHeight: number;
};

const DEFAULT_CONFIG: UniverseEngineConfig = {
  points: 20_000,
  stars: 120_000,
  // Default to a single nebula so the first impression matches the demo's
  // "one beautiful filament" look. Multi-galaxy can be enabled via UI.
  galaxies: 1,
  clustersPerGalaxy: 12,
  galaxySpacing: 90,
  galaxyMode: "split",
  style: "classic",
  exposure: 1.15,
  // Bloom can look nice in screenshots but it's easy to become "too glowy" and also costs GPU.
  // Default it to OFF; users can enable via scene presets / UI.
  bloomMode: "cheap",
  bloomStrength: 0.0,
  bloomRadius: 0.3,
  bloomThreshold: 0.38,
  bloomDownsample: 0.65,
  maxPixelRatio: 1.5,
  hazeResScale: 1.0,
  dustResScale: 1.0,
  fogPointWeight: 1.0,
  hazeSizeMul: 1.0,
  hazeAlphaMul: 1.0,
  dustSizeMul: 1.0,
  dustAlphaMul: 1.0,
  fogAlphaCutoff: 0.01,
  fogCompositeMode: "add",
  fogSampleBuckets: 1,
  fogUpdateEvery: 1,
  fogTemporalBlend: 0.0,
  rebuildDebounceMs: 120,
  rebuildChunkMs: 0,
  starBrightness: 1.0,
  starAlpha: 1.0,
  starBandMix: 0.65,
  starBandThickness: 0.18,
  coreMaxPointSize: 10.0,
  coreDistScale: 240.0,
  fogMaxPointSize: 34.0,
  fogDistScale: 300.0,
  topicEntropyInfluence: 0.0,
  topicEntropyCurve: "pow",
  topicEntropyCurveGamma: 1.3,
  topicEntropyCurveLogisticA: 10.0,
  topicEntropyCurveLogisticB: 0.5,
  topicEntropySimFogMix: 0.2,
  topicEntropySimCoreGamma: 2.6,
  topicEntropySimFogGamma: 2.6,
  controlsMode: "orbit",
  // Default to autoRotate ON. Users can toggle via UI and the demo (R).
  autoRotate: true,
  edgesMode: "none",
  edgesTopK: 2,
  edgesMax: 24_000,
  edgesCellSize: 55,
  edgesDistance: 85,
  edgesOpacity: 0.12,
  edgesSameGroupOnly: true,
};

function clamp(n: number, a: number, b: number) {
  return Math.max(a, Math.min(b, n));
}

function normalizeCfg(base: UniverseEngineConfig, patch: Partial<UniverseEngineConfig>) {
  const next: UniverseEngineConfig = { ...base, ...patch };
  if (next.controlsMode !== "orbit" && next.controlsMode !== "trackball" && next.controlsMode !== "trackball_upright") {
    next.controlsMode = "orbit";
  }
  if (next.bloomMode !== "unreal" && next.bloomMode !== "cheap") {
    next.bloomMode = "cheap";
  }
  next.points = clamp(Math.floor(next.points), 200, 200_000);
  next.stars = clamp(Math.floor(next.stars), 2_000, 300_000);
  next.galaxies = clamp(Math.floor(next.galaxies), 1, 20);
  next.clustersPerGalaxy = clamp(Math.floor(next.clustersPerGalaxy), 2, 60);
  next.galaxySpacing = clamp(Math.floor(next.galaxySpacing), 20, 1_200);
  next.exposure = clamp(next.exposure, 0.2, 2.5);
  next.bloomStrength = clamp(next.bloomStrength, 0.0, 3.0);
  next.bloomRadius = clamp(next.bloomRadius, 0.0, 1.0);
  next.bloomThreshold = clamp(next.bloomThreshold, 0.0, 1.0);
  next.bloomDownsample = clamp(next.bloomDownsample, 0.25, 1.0);
  next.maxPixelRatio = clamp(next.maxPixelRatio, 0.5, 2.5);
  if (typeof next.devicePixelRatioOverride !== "undefined") {
    const v = Number(next.devicePixelRatioOverride);
    if (!Number.isFinite(v) || v <= 0) next.devicePixelRatioOverride = undefined;
    else next.devicePixelRatioOverride = clamp(v, 0.5, 8.0);
  }
  next.hazeResScale = clamp(next.hazeResScale, 0.25, 1.0);
  next.dustResScale = clamp(next.dustResScale, 0.25, 1.0);
  next.fogPointWeight = clamp(next.fogPointWeight, 0.15, 2.5);
  next.hazeSizeMul = clamp(next.hazeSizeMul, 0.25, 3.0);
  next.hazeAlphaMul = clamp(next.hazeAlphaMul, 0.0, 3.0);
  next.dustSizeMul = clamp(next.dustSizeMul, 0.25, 3.0);
  next.dustAlphaMul = clamp(next.dustAlphaMul, 0.0, 3.0);
  next.fogAlphaCutoff = clamp(next.fogAlphaCutoff, 0.0, 0.15);
  if (next.fogCompositeMode !== "add" && next.fogCompositeMode !== "screen" && next.fogCompositeMode !== "premult") {
    next.fogCompositeMode = "add";
  }
  next.fogSampleBuckets = clamp(Math.floor(next.fogSampleBuckets), 1, 16);
  next.fogUpdateEvery = clamp(Math.floor(next.fogUpdateEvery), 1, 8);
  next.fogTemporalBlend = clamp(next.fogTemporalBlend, 0.0, 0.95);
  next.rebuildDebounceMs = clamp(Math.floor(next.rebuildDebounceMs), 0, 2000);
  next.rebuildChunkMs = clamp(Math.floor(next.rebuildChunkMs), 0, 50);
  next.starBrightness = clamp(next.starBrightness, 0.05, 2.0);
  next.starAlpha = clamp(next.starAlpha, 0.05, 2.0);
  next.starBandMix = clamp(next.starBandMix, 0.0, 1.0);
  next.starBandThickness = clamp(next.starBandThickness, 0.02, 0.8);
  next.coreMaxPointSize = clamp(next.coreMaxPointSize, 2.0, 80.0);
  next.coreDistScale = clamp(next.coreDistScale, 80.0, 900.0);
  next.fogMaxPointSize = clamp(next.fogMaxPointSize, 4.0, 160.0);
  next.fogDistScale = clamp(next.fogDistScale, 80.0, 1600.0);
  next.topicEntropyInfluence = clamp(next.topicEntropyInfluence, 0.0, 1.0);
  next.topicEntropyCurveGamma = clamp(next.topicEntropyCurveGamma, 0.2, 5.0);
  next.topicEntropyCurveLogisticA = clamp(next.topicEntropyCurveLogisticA, 0.5, 20.0);
  next.topicEntropyCurveLogisticB = clamp(next.topicEntropyCurveLogisticB, 0.0, 1.0);
  next.topicEntropySimFogMix = clamp(next.topicEntropySimFogMix, 0.0, 1.0);
  next.topicEntropySimCoreGamma = clamp(next.topicEntropySimCoreGamma, 0.2, 8.0);
  next.topicEntropySimFogGamma = clamp(next.topicEntropySimFogGamma, 0.2, 8.0);
  next.edgesTopK = clamp(Math.floor(next.edgesTopK), 0, 32);
  next.edgesMax = clamp(Math.floor(next.edgesMax), 0, 400_000);
  next.edgesCellSize = clamp(next.edgesCellSize, 5, 600);
  next.edgesDistance = clamp(next.edgesDistance, 10, 2000);
  next.edgesOpacity = clamp(next.edgesOpacity, 0.0, 1.0);
  next.edgesSameGroupOnly = Boolean(next.edgesSameGroupOnly);
  if (
    next.edgesMode !== "none" &&
    next.edgesMode !== "hover" &&
    next.edgesMode !== "topk" &&
    next.edgesMode !== "threshold"
  )
    next.edgesMode = "none";
  return next;
}

function makeSpriteTexture(kind: "emission" | "dust" | "haze" | "star") {
  // Small radial gradient sprite for Points shader.
  const c = document.createElement("canvas");
  // Slightly higher resolution helps when users zoom in (large point sprites look less blurry).
  const N = 256;
  c.width = N;
  c.height = N;
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error("canvas 2d unavailable");
  const C = N / 2;
  const g = ctx.createRadialGradient(C, C, 0, C, C, C);
  if (kind === "star") {
    g.addColorStop(0.0, "rgba(255,255,255,1)");
    // Tighter core -> less "big blob" feeling when zooming in.
    g.addColorStop(0.08, "rgba(255,255,255,0.78)");
    g.addColorStop(0.22, "rgba(255,255,255,0.12)");
    g.addColorStop(1.0, "rgba(255,255,255,0)");
  } else if (kind === "haze") {
    g.addColorStop(0.0, "rgba(255,255,255,0.85)");
    g.addColorStop(0.20, "rgba(255,255,255,0.38)");
    g.addColorStop(0.65, "rgba(255,255,255,0.08)");
    g.addColorStop(1.0, "rgba(255,255,255,0)");
  } else if (kind === "dust") {
    g.addColorStop(0.0, "rgba(255,255,255,0.55)");
    g.addColorStop(0.25, "rgba(255,255,255,0.28)");
    g.addColorStop(0.75, "rgba(255,255,255,0.06)");
    g.addColorStop(1.0, "rgba(255,255,255,0)");
  } else {
    g.addColorStop(0.0, "rgba(255,255,255,1)");
    g.addColorStop(0.12, "rgba(255,255,255,0.82)");
    g.addColorStop(0.32, "rgba(255,255,255,0.15)");
    g.addColorStop(1.0, "rgba(255,255,255,0)");
  }
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, N, N);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function makePointMaterial(tex: THREE.Texture, blending: THREE.Blending) {
  // ShaderMaterial gives per-point size + alpha attributes, mimicking nebula variety.
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending,
    uniforms: {
      uMap: { value: tex },
      // Keep point size stable in CSS pixels across changes to renderer pixel ratio.
      // WebGL interprets gl_PointSize in framebuffer pixels (scaled by DPR).
      uPixelRatio: { value: 1.0 },
      // Clamp point size in *CSS pixels* (applied before multiplying by uPixelRatio).
      // This prevents huge sprites when users zoom in, and helps future "node interaction" UX.
      uMaxPointSize: { value: 64.0 },
      // Distance attenuation scale (in CSS px). Larger => points grow more when close.
      uDistScale: { value: 300.0 },
      // Layer-level multipliers (cheap performance tuning without rebuilding geometry).
      uSizeMul: { value: 1.0 },
      uAlphaMul: { value: 1.0 },
      uAlphaCutoff: { value: 0.01 },
      // When enabled, output premultiplied RGB (rgb *= alpha). Useful for additive accumulation.
      uPremultiply: { value: 0.0 },
      // Temporal fog: accumulate only a subset of points per frame.
      uTemporalScale: { value: 1.0 },
      uSampleBuckets: { value: 1.0 },
      uSamplePhase: { value: 0.0 },
    },
    vertexShader: `
      attribute float aSize;
      attribute float aAlpha;
      attribute vec3 color;
      uniform float uPixelRatio;
      uniform float uMaxPointSize;
      uniform float uDistScale;
      uniform float uSizeMul;
      uniform float uSampleBuckets;
      uniform float uSamplePhase;
      varying vec3 vColor;
      varying float vAlpha;

      float hash13(vec3 p) {
        // Cheap hash (good enough for stochastic subsampling).
        return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
      }
      void main() {
        // Stochastic subsampling: render only ~1/N points each frame (N=uSampleBuckets).
        // We jitter the selection every frame (uSamplePhase) to avoid large coherent regions
        // "pulsing" when cycling a fixed bucket id.
        if (uSampleBuckets > 1.5) {
          float r = hash13(position.xyz * 0.07);
          float p = 1.0 / uSampleBuckets;
          float v = fract(r + uSamplePhase);
          if (v > p) {
            vColor = vec3(0.0);
            vAlpha = 0.0;
            gl_PointSize = 0.0;
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }
        }
        vColor = color;
        vAlpha = aAlpha;
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        float dist = length(mvPosition.xyz);
        // Keep sizes in CSS pixels and apply the pixel ratio at the end, so the clamp
        // stays consistent even when haze/dust are rendered into low-res RTs.
        float sizeCss = (aSize * uSizeMul) * (uDistScale / max(1.0, dist));
        sizeCss = clamp(sizeCss, 1.0, max(1.0, uMaxPointSize));
        gl_PointSize = sizeCss * uPixelRatio;
        gl_Position = projectionMatrix * mvPosition;
      }
    `,
    fragmentShader: `
      uniform sampler2D uMap;
      uniform float uAlphaMul;
      uniform float uAlphaCutoff;
      uniform float uPremultiply;
      uniform float uTemporalScale;
      varying vec3 vColor;
      varying float vAlpha;
      void main() {
        vec4 t = texture2D(uMap, gl_PointCoord);
        float a = t.a * vAlpha * uAlphaMul * uTemporalScale;
        a = clamp(a, 0.0, 1.0);
        if (a < uAlphaCutoff) discard;
        vec3 col = vColor;
        if (uPremultiply > 0.5) col *= a;
        gl_FragColor = vec4(col, a);
      }
    `,
  });
}

function initDummyAttributes(geo: THREE.BufferGeometry) {
  // Keep shaders happy before async builds finish.
  geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(3), 3));
  geo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(3), 3));
  geo.setAttribute("aSize", new THREE.BufferAttribute(new Float32Array(1), 1));
  geo.setAttribute("aAlpha", new THREE.BufferAttribute(new Float32Array(1), 1));
  geo.computeBoundingSphere();
}

type LayerRenderPassOpts = {
  layersMask: number;
  clear: boolean;
  // If false, temporarily hides scene.background to prevent three.js forced clears (when background is a Color).
  useSceneBackground: boolean;
};

// Minimal RenderPass variant with layer masking and optional background suppression.
class LayerRenderPass extends Pass {
  scene: THREE.Scene;
  camera: THREE.Camera;
  layersMask: number;
  clear: boolean;
  useSceneBackground: boolean;

  constructor(scene: THREE.Scene, camera: THREE.Camera, opts: LayerRenderPassOpts) {
    super();
    this.scene = scene;
    this.camera = camera;
    this.layersMask = opts.layersMask;
    this.clear = opts.clear;
    this.useSceneBackground = opts.useSceneBackground;
    this.needsSwap = false;
  }

  setLayersMask(mask: number) {
    this.layersMask = mask;
  }

  render(renderer: THREE.WebGLRenderer, _writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget) {
    const oldAutoClear = renderer.autoClear;
    renderer.autoClear = false;

    const oldMask = this.camera.layers.mask;
    this.camera.layers.mask = this.layersMask;

    const oldBg = this.scene.background;
    if (!this.useSceneBackground) this.scene.background = null;

    renderer.setRenderTarget(this.renderToScreen ? null : readBuffer);
    if (this.clear) renderer.clear(renderer.autoClearColor, renderer.autoClearDepth, renderer.autoClearStencil);
    renderer.render(this.scene, this.camera);

    this.scene.background = oldBg;
    this.camera.layers.mask = oldMask;
    renderer.autoClear = oldAutoClear;
  }

  dispose() {
    // no-op
  }
}

type LowResFogCompositePassOpts = {
  scene: THREE.Scene;
  camera: THREE.Camera;
  getConfig: () => UniverseEngineConfig;
  hazeLayersMask: number;
  dustLayersMask: number;
};

// Render haze/dust into low-res RTs, then composite back into the main buffer.
class LowResFogCompositePass extends Pass {
  scene: THREE.Scene;
  camera: THREE.Camera;
  getConfig: () => UniverseEngineConfig;
  hazeLayersMask: number;
  dustLayersMask: number;

  hazeRt: THREE.WebGLRenderTarget | null = null;
  dustRt: THREE.WebGLRenderTarget | null = null;
  hazeW = 0;
  hazeH = 0;
  dustW = 0;
  dustH = 0;
  private frameId = 0;
  // Camera motion tracking: temporal fog is only stable when the camera is stationary.
  private lastCamPos = new THREE.Vector3();
  private lastCamQuat = new THREE.Quaternion();
  private camInit = false;
  private motionHoldFrames = 0;

  private emptyTex: THREE.DataTexture;
  private material: THREE.ShaderMaterial;
  private fsQuad: FullScreenQuad;
  private decayMat: THREE.ShaderMaterial;
  private decayQuad: FullScreenQuad;
  private oldClearColor = new THREE.Color();
  private oldClearAlpha = 1;
  private lastTemporalOn = false;
  private lastEvery = 1;

  constructor(opts: LowResFogCompositePassOpts) {
    super();
    this.scene = opts.scene;
    this.camera = opts.camera;
    this.getConfig = opts.getConfig;
    this.hazeLayersMask = opts.hazeLayersMask;
    this.dustLayersMask = opts.dustLayersMask;
    this.needsSwap = true;

    // 1x1 transparent black (for disabled layers).
    this.emptyTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
    this.emptyTex.format = THREE.RGBAFormat;
    this.emptyTex.type = THREE.UnsignedByteType;
    this.emptyTex.minFilter = THREE.NearestFilter;
    this.emptyTex.magFilter = THREE.NearestFilter;
    this.emptyTex.generateMipmaps = false;
    this.emptyTex.needsUpdate = true;

    this.material = new THREE.ShaderMaterial({
      transparent: false,
      depthWrite: false,
      depthTest: false,
      blending: THREE.NoBlending,
      uniforms: {
        tBase: { value: null as THREE.Texture | null },
        tHaze: { value: this.emptyTex as THREE.Texture },
        tDust: { value: this.emptyTex as THREE.Texture },
        hazeGain: { value: 0.0 },
        dustGain: { value: 0.0 },
        fogMode: { value: 0.0 },
      },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform sampler2D tBase;
        uniform sampler2D tHaze;
        uniform sampler2D tDust;
        uniform float hazeGain;
        uniform float dustGain;
        uniform float fogMode;
        varying vec2 vUv;
        void main() {
          vec4 base = texture2D(tBase, vUv);
          vec3 haze = texture2D(tHaze, vUv).rgb * hazeGain;
          vec4 dust = texture2D(tDust, vUv);
          float a = clamp(dust.a * dustGain, 0.0, 1.0);
          vec3 dustPremul = dust.rgb * dustGain; // premultiplied by alpha via blending into dust RT
          vec3 col;
          if (fogMode < 0.5) {
            // Classic additive glow.
            col = base.rgb + haze;
          } else if (fogMode < 1.5) {
            // Screen-like: add more haze in dark regions, less in highlights (stable under HDR).
            vec3 base01 = clamp(base.rgb, 0.0, 1.0);
            col = base.rgb + haze * (1.0 - base01);
          } else {
            // Approximate premultiplied alpha blend: derive an "opacity" from haze intensity.
            float aH = clamp(dot(haze, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
            col = base.rgb * (1.0 - aH) + haze;
          }
          col = col * (1.0 - a) + dustPremul;
          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });

    this.fsQuad = new FullScreenQuad(this.material);

    // Temporal decay: multiply existing RT by (1 - alpha) in-place using blending.
    this.decayMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.ZeroFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
      uniforms: { uAlpha: { value: 0.0 } },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uAlpha;
        varying vec2 vUv;
        void main() {
          // RGB is zero; blending keeps dst*(1 - uAlpha).
          gl_FragColor = vec4(0.0, 0.0, 0.0, clamp(uAlpha, 0.0, 1.0));
        }
      `,
    });
    this.decayQuad = new FullScreenQuad(this.decayMat);

  }

  private ensureRt(kind: "haze" | "dust", w: number, h: number) {
    const make = (name: string) => {
      const rt = new THREE.WebGLRenderTarget(w, h, {
        type: THREE.HalfFloatType,
        depthBuffer: false,
        stencilBuffer: false,
      });
      rt.texture.name = name;
      rt.texture.generateMipmaps = false;
      rt.texture.minFilter = THREE.LinearFilter;
      rt.texture.magFilter = THREE.LinearFilter;
      return rt;
    };

    if (kind === "haze") {
      let resized = false;
      if (!this.hazeRt) {
        this.hazeRt = make("UniverseEngine.hazeLowRes");
        resized = true;
      }
      if (this.hazeW !== w || this.hazeH !== h) {
        this.hazeRt.setSize(w, h);
        this.hazeW = w;
        this.hazeH = h;
        resized = true;
      }
      return { rt: this.hazeRt, resized };
    }

    let resized = false;
    if (!this.dustRt) {
      this.dustRt = make("UniverseEngine.dustLowRes");
      resized = true;
    }
    if (this.dustW !== w || this.dustH !== h) {
      this.dustRt.setSize(w, h);
      this.dustW = w;
      this.dustH = h;
      resized = true;
    }
    return { rt: this.dustRt, resized };
  }

  private renderLayerToRt(
    renderer: THREE.WebGLRenderer,
    rt: THREE.WebGLRenderTarget,
    layerMask: number,
    oldMask: number,
    oldBg: THREE.Scene["background"]
  ) {
    // Avoid background forced clears on intermediate RTs.
    this.scene.background = null;
    this.camera.layers.mask = layerMask;

    renderer.setRenderTarget(rt);
    renderer.clear(renderer.autoClearColor, renderer.autoClearDepth, renderer.autoClearStencil);
    renderer.render(this.scene, this.camera);

    this.camera.layers.mask = oldMask;
    this.scene.background = oldBg;
  }

  private renderLayerToRtAccum(
    renderer: THREE.WebGLRenderer,
    rt: THREE.WebGLRenderTarget,
    layerMask: number,
    oldMask: number,
    oldBg: THREE.Scene["background"]
  ) {
    // Avoid background forced clears on intermediate RTs.
    this.scene.background = null;
    this.camera.layers.mask = layerMask;

    renderer.setRenderTarget(rt);
    // No clear: we accumulate into the existing RT (after decay).
    renderer.render(this.scene, this.camera);

    this.camera.layers.mask = oldMask;
    this.scene.background = oldBg;
  }

  private clearRt(renderer: THREE.WebGLRenderer, rt: THREE.WebGLRenderTarget) {
    renderer.setRenderTarget(rt);
    renderer.clear(true, true, true);
  }

  private decayRt(renderer: THREE.WebGLRenderer, rt: THREE.WebGLRenderTarget, alpha: number) {
    // Multiply the RT by (1 - alpha) using blending (cheap EMA decay).
    const a = clamp(alpha, 0.0, 0.95);
    this.decayMat.uniforms.uAlpha.value = a;
    renderer.setRenderTarget(rt);
    this.decayQuad.render(renderer);
  }

  render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget) {
    this.frameId++;
    const cfg = this.getConfig();
    const hazeOn = cfg.hazeResScale < 0.999;
    const dustOn = cfg.dustResScale < 0.999;
    if (!hazeOn && !dustOn) return;

    if (!hazeOn) {
      this.hazeW = 0;
      this.hazeH = 0;
    }
    if (!dustOn) {
      this.dustW = 0;
      this.dustH = 0;
    }

    const baseW = Math.max(2, Math.floor(readBuffer.width));
    const baseH = Math.max(2, Math.floor(readBuffer.height));

    const oldAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.getClearColor(this.oldClearColor);
    this.oldClearAlpha = renderer.getClearAlpha();
    renderer.setClearColor(0x000000, 0);

    const oldBg = this.scene.background;
    const oldMask = this.camera.layers.mask;

    let hazeTex: THREE.Texture = this.emptyTex;
    let dustTex: THREE.Texture = this.emptyTex;

    // Detect camera motion: temporal accumulation/low-rate updates will leave visible trails when the
    // camera is moving (especially during drag/zoom). So we disable temporal fog while moving and
    // force a live update to avoid "拖尾/残影".
    let movedNow = false;
    try {
      const p = (this.camera as any).position as THREE.Vector3 | undefined;
      const q = (this.camera as any).quaternion as THREE.Quaternion | undefined;
      if (p && q) {
        if (!this.camInit) {
          this.camInit = true;
          movedNow = true;
          this.lastCamPos.copy(p);
          this.lastCamQuat.copy(q);
        } else {
          const dp = p.distanceToSquared(this.lastCamPos);
          const dq = 1.0 - Math.abs(q.dot(this.lastCamQuat));
          movedNow = dp > 1e-8 || dq > 1e-5;
          this.lastCamPos.copy(p);
          this.lastCamQuat.copy(q);
        }
      }
    } catch {
      // ignore (treat as stationary)
    }
    if (movedNow) this.motionHoldFrames = 2;
    else if (this.motionHoldFrames > 0) this.motionHoldFrames -= 1;
    const moving = movedNow || this.motionHoldFrames > 0;

    const every = Math.max(1, Math.floor(cfg.fogUpdateEvery || 1));
    const blend = clamp(cfg.fogTemporalBlend || 0, 0.0, 0.95);
    const temporalOn = !moving && blend > 1e-4 && every > 1;
    const modeChanged = temporalOn !== this.lastTemporalOn || every !== this.lastEvery;
    this.lastTemporalOn = temporalOn;
    this.lastEvery = every;
    const shouldUpdate = moving || every <= 1 || this.frameId % every === 0;

    if (hazeOn) {
      const w = Math.max(2, Math.floor(baseW * cfg.hazeResScale));
      const h = Math.max(2, Math.floor(baseH * cfg.hazeResScale));
      const { rt, resized } = this.ensureRt("haze", w, h);
      const updateNow = resized || modeChanged || shouldUpdate;
      if (temporalOn) {
        // Temporal blend happens only on update frames (no per-frame point subsampling -> no visible flicker).
        if (updateNow) {
          if (resized || modeChanged) this.clearRt(renderer, rt);
          else this.decayRt(renderer, rt, blend);
          this.renderLayerToRtAccum(renderer, rt, this.hazeLayersMask, oldMask, oldBg);
        }
      } else if (updateNow) {
        this.renderLayerToRt(renderer, rt, this.hazeLayersMask, oldMask, oldBg);
      }
      hazeTex = rt.texture;
    }
    if (dustOn) {
      const w = Math.max(2, Math.floor(baseW * cfg.dustResScale));
      const h = Math.max(2, Math.floor(baseH * cfg.dustResScale));
      const { rt, resized } = this.ensureRt("dust", w, h);
      const updateNow = resized || modeChanged || shouldUpdate;
      if (temporalOn) {
        if (updateNow) {
          if (resized || modeChanged) this.clearRt(renderer, rt);
          else this.decayRt(renderer, rt, blend);
          this.renderLayerToRtAccum(renderer, rt, this.dustLayersMask, oldMask, oldBg);
        }
      } else if (updateNow) {
        this.renderLayerToRt(renderer, rt, this.dustLayersMask, oldMask, oldBg);
      }
      dustTex = rt.texture;
    }

    // Composite: base (readBuffer) + haze(add) + dust(alpha)
    this.material.uniforms.tBase.value = readBuffer.texture;
    this.material.uniforms.tHaze.value = hazeTex;
    this.material.uniforms.tDust.value = dustTex;
    this.material.uniforms.hazeGain.value = hazeOn ? 1.0 : 0.0;
    this.material.uniforms.dustGain.value = dustOn ? 1.0 : 0.0;
    // Fog composite mode (only affects low-res fog pipeline).
    const mode =
      cfg.fogCompositeMode === "screen" ? 1.0 : cfg.fogCompositeMode === "premult" ? 2.0 : 0.0;
    this.material.uniforms.fogMode.value = mode;

    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.fsQuad.render(renderer);

    // Restore renderer state.
    renderer.setClearColor(this.oldClearColor, this.oldClearAlpha);
    renderer.autoClear = oldAutoClear;
  }

  dispose() {
    try {
      this.material.dispose();
    } catch {
      // ignore
    }
    try {
      this.fsQuad.dispose();
    } catch {
      // ignore
    }
    try {
      this.decayMat.dispose();
    } catch {
      // ignore
    }
    try {
      this.decayQuad.dispose();
    } catch {
      // ignore
    }
    try {
      this.hazeRt?.dispose();
    } catch {
      // ignore
    }
    try {
      this.dustRt?.dispose();
    } catch {
      // ignore
    }
    try {
      this.emptyTex.dispose();
    } catch {
      // ignore
    }
  }
}

// A lightweight bloom alternative to UnrealBloomPass.
//
// Goals:
// - Cheaper than UnrealBloomPass on some GPUs (fewer internal passes, no multi-mip chain).
// - Keeps a subtle glow around bright points.
// - Reuses the same knobs: strength / radius / threshold and bloomDownsample sizing.
class CheapBloomPass extends Pass {
  strength = 1.0;
  radius = 0.3;
  threshold = 0.38;

  private rtX: THREE.WebGLRenderTarget;
  private rtY: THREE.WebGLRenderTarget;
  private blurMat: THREE.ShaderMaterial;
  private combineMat: THREE.ShaderMaterial;
  private fsQuad: FullScreenQuad;

  private w = 1;
  private h = 1;

  constructor(strength = 1.0, radius = 0.3, threshold = 0.38) {
    super();
    // We render the final combine into `writeBuffer` and let EffectComposer swap.
    // This avoids relying on additive blending into `readBuffer` which is fragile
    // across renderer autoClear/state differences (could present as "bloom=on but no stars").
    this.needsSwap = true;
    this.strength = strength;
    this.radius = radius;
    this.threshold = threshold;

    const mkRt = (name: string) => {
      const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType });
      rt.texture.name = name;
      rt.texture.generateMipmaps = false;
      rt.texture.minFilter = THREE.LinearFilter;
      rt.texture.magFilter = THREE.LinearFilter;
      return rt;
    };

    this.rtX = mkRt("CheapBloomPass.x");
    this.rtY = mkRt("CheapBloomPass.y");

    this.blurMat = new THREE.ShaderMaterial({
      transparent: false,
      depthWrite: false,
      depthTest: false,
      blending: THREE.NoBlending,
      uniforms: {
        tDiffuse: { value: null as THREE.Texture | null },
        uTexelSize: { value: new THREE.Vector2(1, 1) },
        uDirection: { value: new THREE.Vector2(1, 0) },
        uThreshold: { value: threshold },
        uSoftKnee: { value: 0.12 },
        uBlurScale: { value: 1.0 },
      },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform sampler2D tDiffuse;
        uniform vec2 uTexelSize;
        uniform vec2 uDirection;
        uniform float uThreshold;
        uniform float uSoftKnee;
        uniform float uBlurScale;
        varying vec2 vUv;

        float luma3(vec3 c) {
          return dot(c, vec3(0.2126, 0.7152, 0.0722));
        }

        vec3 sampleBright(vec2 uv) {
          vec3 c = texture2D(tDiffuse, uv).rgb;
          float l = luma3(c);
          float t0 = max(0.0, uThreshold - uSoftKnee);
          float t1 = uThreshold + uSoftKnee;
          float w = smoothstep(t0, t1, l);
          return c * w;
        }

        void main() {
          vec2 dir = uDirection * uTexelSize * uBlurScale;
          // 5-tap Gaussian blur (separable) with a common approximation.
          vec3 sum = sampleBright(vUv) * 0.227027;
          sum += sampleBright(vUv + dir * 1.384615) * 0.316216;
          sum += sampleBright(vUv - dir * 1.384615) * 0.316216;
          sum += sampleBright(vUv + dir * 3.230769) * 0.070270;
          sum += sampleBright(vUv - dir * 3.230769) * 0.070270;
          gl_FragColor = vec4(sum, 1.0);
        }
      `,
    });

    this.combineMat = new THREE.ShaderMaterial({
      transparent: false,
      depthWrite: false,
      depthTest: false,
      blending: THREE.NoBlending,
      uniforms: {
        tBase: { value: null as THREE.Texture | null },
        tBloom: { value: null as THREE.Texture | null },
        strength: { value: strength },
      },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform sampler2D tBase;
        uniform sampler2D tBloom;
        uniform float strength;
        varying vec2 vUv;
        void main() {
          vec3 base = texture2D(tBase, vUv).rgb;
          vec3 bloom = texture2D(tBloom, vUv).rgb * strength;
          gl_FragColor = vec4(base + bloom, 1.0);
        }
      `,
    });

    this.fsQuad = new FullScreenQuad(this.blurMat);
  }

  setSize(width: number, height: number) {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (w === this.w && h === this.h) return;
    this.w = w;
    this.h = h;
    this.rtX.setSize(w, h);
    this.rtY.setSize(w, h);
    (this.blurMat.uniforms.uTexelSize.value as THREE.Vector2).set(1 / Math.max(1, w), 1 / Math.max(1, h));
  }

  render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
    deltaTime: number,
    maskActive: boolean
  ) {
    // Keep signature compatible with Pass.render(), even if we don't need these params.
    void deltaTime;
    if (!this.enabled || this.strength <= 0.001) return;
    if (maskActive) renderer.state.buffers.stencil.setTest(false);

    // Map radius in [0,1] to a blur scale in texels.
    const blurScale = 1.0 + clamp(this.radius, 0.0, 1.0) * 7.0;
    this.blurMat.uniforms.uThreshold.value = this.threshold;
    this.blurMat.uniforms.uBlurScale.value = blurScale;

    // Blur X.
    this.fsQuad.material = this.blurMat;
    this.blurMat.uniforms.tDiffuse.value = readBuffer.texture;
    (this.blurMat.uniforms.uDirection.value as THREE.Vector2).set(1, 0);
    renderer.setRenderTarget(this.rtX);
    renderer.clear();
    this.fsQuad.render(renderer);

    // Blur Y.
    this.blurMat.uniforms.tDiffuse.value = this.rtX.texture;
    (this.blurMat.uniforms.uDirection.value as THREE.Vector2).set(0, 1);
    renderer.setRenderTarget(this.rtY);
    renderer.clear();
    this.fsQuad.render(renderer);

    // Combine into writeBuffer (needsSwap=true).
    this.combineMat.uniforms.tBase.value = readBuffer.texture;
    this.combineMat.uniforms.tBloom.value = this.rtY.texture;
    this.combineMat.uniforms.strength.value = this.strength;
    this.fsQuad.material = this.combineMat;
    if (maskActive) renderer.state.buffers.stencil.setTest(true);
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    if (this.clear) renderer.clear();
    this.fsQuad.render(renderer);
  }

  dispose() {
    try {
      this.rtX.dispose();
    } catch {
      // ignore
    }
    try {
      this.rtY.dispose();
    } catch {
      // ignore
    }
    try {
      this.blurMat.dispose();
    } catch {
      // ignore
    }
    try {
      this.combineMat.dispose();
    } catch {
      // ignore
    }
    try {
      this.fsQuad.dispose();
    } catch {
      // ignore
    }
  }
}

// Final blit pass. We keep a dedicated output pass so disabling the last "effect" pass (e.g. bloom)
// doesn't accidentally leave the pipeline with a "render overlay only" last pass that never presents
// the main color buffer to screen (would look like a black frame).
class FinalBlitPass extends Pass {
  private material: THREE.ShaderMaterial;
  private fsQuad: FullScreenQuad;

  constructor() {
    super();
    this.needsSwap = false;
    this.material = new THREE.ShaderMaterial({
      transparent: false,
      depthWrite: false,
      depthTest: false,
      blending: THREE.NoBlending,
      uniforms: { tDiffuse: { value: null as THREE.Texture | null } },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform sampler2D tDiffuse;
        varying vec2 vUv;
        void main() {
          gl_FragColor = texture2D(tDiffuse, vUv);
        }
      `,
    });
    this.fsQuad = new FullScreenQuad(this.material);
  }

  render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget) {
    this.material.uniforms.tDiffuse.value = readBuffer.texture;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.fsQuad.render(renderer);
  }

  dispose() {
    try {
      this.material.dispose();
    } catch {
      // ignore
    }
    try {
      this.fsQuad.dispose();
    } catch {
      // ignore
    }
  }
}

function clamp01(x: number) {
  return Math.max(0, Math.min(1, x));
}

function entropyToSpread01(
  entropy01: number,
  cfg: Pick<UniverseEngineConfig, "topicEntropyCurve" | "topicEntropyCurveGamma" | "topicEntropyCurveLogisticA" | "topicEntropyCurveLogisticB">
) {
  const x = clamp01(entropy01);
  if (cfg.topicEntropyCurve === "linear") return x;
  if (cfg.topicEntropyCurve === "logistic") {
    const a = Math.max(0.5, Math.min(40, cfg.topicEntropyCurveLogisticA));
    const b = Math.max(0, Math.min(1, cfg.topicEntropyCurveLogisticB));
    return 1 / (1 + Math.exp(-a * (x - b)));
  }
  // "pow"
  const g = Math.max(0.2, Math.min(8.0, cfg.topicEntropyCurveGamma));
  return Math.pow(x, g);
}

function nodeEntropy01(node: UniverseSceneNode): number {
  if (Number.isFinite(node.topicEntropy01 as any)) return clamp01(node.topicEntropy01 as number);
  if (Array.isArray(node.topics) && node.topics.length > 0) return clamp01(topicEntropy01FromTopics(node.topics));
  return 0.5;
}

function nodeDefaultColor(entropy01: number): [number, number, number] {
  // Simple semantic mapping: diffuse topics => colder hue; focused => warmer/pinker.
  const t = clamp01(entropy01);
  const warm = 1 - t;
  const r = 0.55 + warm * 1.25;
  const g = 0.65 + warm * 0.55;
  const b = 0.95 + t * 0.65;
  return [r, g, b];
}

type EngineOpts = {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  config?: Partial<UniverseEngineConfig>;
};

type WorkerRequest =
  | {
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
    }
  | {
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
    }
  | {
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

type WorkerResponse =
  | { id: number; type: "buildStars"; result: StarfieldResult }
  | { id: number; type: "buildNebula"; result: NebulaLayersOut }
  | { id: number; type: "buildEdges"; result: ReturnType<typeof buildEdgesSegments> }
  | { id: number; type: "error"; message: string };

export function createUniverseEngine(opts: EngineOpts): UniverseEngine {
  let cfg: UniverseEngineConfig = normalizeCfg(DEFAULT_CONFIG, opts.config || {});
  const getDevicePixelRatio = () => {
    const o = cfg.devicePixelRatioOverride;
    if (typeof o === "number" && Number.isFinite(o) && o > 0) return o;
    return window.devicePixelRatio || 1;
  };

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x05050a);

  const camera = new THREE.PerspectiveCamera(58, opts.width / Math.max(1, opts.height), 0.1, 5000);
  // Start from a slightly rotated viewpoint so the initial silhouette reads as
  // "filaments" instead of a flat band.
  camera.position.set(170, 120, 170);

  const renderer = new THREE.WebGLRenderer({
    canvas: opts.canvas,
    // Postprocessing (EffectComposer) renders into offscreen targets; native MSAA on the default
    // framebuffer often does not help much here but can still add overhead on some GPUs.
    antialias: false,
    alpha: false,
    powerPreference: "high-performance",
  });
  renderer.setPixelRatio(Math.min(getDevicePixelRatio(), cfg.maxPixelRatio));
  renderer.setSize(opts.width, opts.height, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = cfg.exposure;

  // Controls: keep the legacy OrbitControls behavior as default (will "触顶"),
  // while offering 360° free rotation via Trackball modes.
  let controlsMode: UniverseControlsMode = cfg.controlsMode;
  let controls: OrbitControls | TrackballControls;

  const createControls = (mode: UniverseControlsMode) => {
    if (mode === "orbit") {
      const c = new OrbitControls(camera, renderer.domElement);
      c.enableDamping = true;
      c.dampingFactor = 0.08;
      c.rotateSpeed = 0.55;
      c.zoomSpeed = 0.9;
      c.enablePan = false;
      // Avoid zooming "through" the nebula which makes point sprites huge and hurts interaction.
      c.minDistance = 55;
      c.maxDistance = 2600;
      c.autoRotate = cfg.autoRotate;
      c.autoRotateSpeed = 0.28;
      c.saveState();
      return c;
    }

    // TrackballControls: allows the camera to cross poles (no polar clamp).
    const c = new TrackballControls(camera, renderer.domElement);
    c.rotateSpeed = 1.15;
    c.zoomSpeed = 0.9;
    c.noPan = true;
    c.minDistance = 55;
    c.maxDistance = 2600;
    // Enable mild inertia/damping so micro-motions feel smooth.
    c.staticMoving = false;
    c.dynamicDampingFactor = 0.08;
    return c;
  };

  controls = createControls(controlsMode);

  // Auto-rotate (idle only). TrackballControls doesn't have built-in autoRotate like OrbitControls,
  // so we implement a tiny yaw around world-up when user is not interacting.
  const AUTO_ROTATE_SPEED = 0.28; // same semantics as OrbitControls.autoRotateSpeed (1.0 => 60s per revolution)
  const AUTO_ROTATE_IDLE_MS = 450;
  const AUTO_ROTATE_AXIS = new THREE.Vector3(0, 1, 0);
  const tmpEye = new THREE.Vector3();
  let lastUserInputAt = performance.now();
  let pointerDown = false;
  const markUserInput = () => {
    lastUserInputAt = performance.now();
  };
  const onUserPointerDown = () => {
    pointerDown = true;
    markUserInput();
  };
  const onUserPointerUp = () => {
    pointerDown = false;
    markUserInput();
  };
  const onUserPointerMove = () => {
    if (pointerDown) markUserInput();
  };
  renderer.domElement.addEventListener("pointerdown", onUserPointerDown, { passive: true });
  renderer.domElement.addEventListener("pointerup", onUserPointerUp, { passive: true });
  renderer.domElement.addEventListener("pointercancel", onUserPointerUp, { passive: true });
  renderer.domElement.addEventListener("pointermove", onUserPointerMove, { passive: true });
  renderer.domElement.addEventListener("wheel", markUserInput, { passive: true });

  const composer = new EffectComposer(renderer);
  // Separate render layers so we can optionally draw haze/dust at lower resolution and composite.
  const L_BASE = 0;
  const L_HAZE = 1;
  const L_DUST = 2;
  const L_OVERLAY = 3;
  const MASK_BASE = 1 << L_BASE;
  const MASK_HAZE = 1 << L_HAZE;
  const MASK_DUST = 1 << L_DUST;
  const MASK_OVERLAY = 1 << L_OVERLAY;
  const MASK_ALL = MASK_BASE | MASK_HAZE | MASK_DUST | MASK_OVERLAY;

  const passAll = new LayerRenderPass(scene, camera, { layersMask: MASK_ALL, clear: true, useSceneBackground: true });
  const passBase = new LayerRenderPass(scene, camera, { layersMask: MASK_BASE, clear: true, useSceneBackground: true });
  const passFog = new LowResFogCompositePass({
    scene,
    camera,
    getConfig: () => cfg,
    hazeLayersMask: MASK_HAZE,
    dustLayersMask: MASK_DUST,
  });
  const passOverlay = new LayerRenderPass(scene, camera, { layersMask: MASK_OVERLAY, clear: false, useSceneBackground: false });
  const bloomUnreal = new UnrealBloomPass(new THREE.Vector2(opts.width, opts.height), cfg.bloomStrength, cfg.bloomRadius, cfg.bloomThreshold);
  const bloomCheap = new CheapBloomPass(cfg.bloomStrength, cfg.bloomRadius, cfg.bloomThreshold);
  const passOutput = new FinalBlitPass();

  composer.addPass(passAll);
  composer.addPass(passBase);
  composer.addPass(passFog);
  composer.addPass(passOverlay);
  composer.addPass(bloomUnreal);
  composer.addPass(bloomCheap);
  composer.addPass(passOutput);

  let lastW = Math.max(1, Math.floor(opts.width));
  let lastH = Math.max(1, Math.floor(opts.height));
  let bloomSizeW = 0;
  let bloomSizeH = 0;
  const tmpBufSize = new THREE.Vector2();

  const texStar = makeSpriteTexture("star");
  const texHaze = makeSpriteTexture("haze");
  const texEmission = makeSpriteTexture("emission");
  const texDust = makeSpriteTexture("dust");

  const starGeo = new THREE.BufferGeometry();
  const starMat = makePointMaterial(texStar, THREE.AdditiveBlending);
  const starPts = new THREE.Points(starGeo, starMat);
  starPts.renderOrder = 0;
  starPts.layers.set(L_BASE);
  scene.add(starPts);
  initDummyAttributes(starGeo);

  const hazeGeo = new THREE.BufferGeometry();
  const hazeMat = makePointMaterial(texHaze, THREE.AdditiveBlending);
  const hazePts = new THREE.Points(hazeGeo, hazeMat);
  hazePts.renderOrder = 1;
  hazePts.layers.set(L_HAZE);
  scene.add(hazePts);
  initDummyAttributes(hazeGeo);

  const emGeo = new THREE.BufferGeometry();
  const emMat = makePointMaterial(texEmission, THREE.AdditiveBlending);
  const emPts = new THREE.Points(emGeo, emMat);
  emPts.renderOrder = 2;
  emPts.layers.set(L_BASE);
  scene.add(emPts);
  initDummyAttributes(emGeo);

  const dustGeo = new THREE.BufferGeometry();
  const dustMat = makePointMaterial(texDust, THREE.NormalBlending);
  const dustPts = new THREE.Points(dustGeo, dustMat);
  dustPts.renderOrder = 3;
  dustPts.layers.set(L_DUST);
  scene.add(dustPts);
  initDummyAttributes(dustGeo);

  // Optional edges layer for "graph view" (rendered behind node points).
  const edgeGeo = new THREE.BufferGeometry();
  edgeGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(6), 3));
  edgeGeo.computeBoundingSphere();
  const edgeMat = new THREE.LineBasicMaterial({
    color: 0x9bbcff,
    transparent: true,
    opacity: cfg.edgesOpacity,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    depthTest: false,
  });
  const edgeLines = new THREE.LineSegments(edgeGeo, edgeMat);
  edgeLines.renderOrder = 3.5;
  edgeLines.layers.set(L_OVERLAY);
  edgeLines.visible = cfg.edgesMode !== "none" && cfg.edgesOpacity > 0.001;
  scene.add(edgeLines);

  // Optional "conversation nodes" layer (wired via `setScene`).
  const nodeGeo = new THREE.BufferGeometry();
  const nodeMat = makePointMaterial(texEmission, THREE.AdditiveBlending);
  const nodePts = new THREE.Points(nodeGeo, nodeMat);
  nodePts.renderOrder = 4;
  nodePts.layers.set(L_OVERLAY);
  scene.add(nodePts);
  initDummyAttributes(nodeGeo);

  const applyPixelRatioToMaterials = (pr: number) => {
    starMat.uniforms.uPixelRatio.value = pr;
    emMat.uniforms.uPixelRatio.value = pr;
    // When haze/dust are rendered into low-res RTs, their effective pixel ratio is smaller.
    // Scale the point size so it stays stable in CSS pixels after upsampling.
    const hazePr = pr * (cfg.hazeResScale < 0.999 ? cfg.hazeResScale : 1.0);
    const dustPr = pr * (cfg.dustResScale < 0.999 ? cfg.dustResScale : 1.0);
    hazeMat.uniforms.uPixelRatio.value = hazePr;
    dustMat.uniforms.uPixelRatio.value = dustPr;
    nodeMat.uniforms.uPixelRatio.value = pr;
  };
  applyPixelRatioToMaterials(renderer.getPixelRatio());

  const applyFogStyleToMaterials = () => {
    // Keep stars/emission/nodes stable; only haze/dust are tuned by fog knobs.
    starMat.uniforms.uMaxPointSize.value = cfg.coreMaxPointSize;
    starMat.uniforms.uDistScale.value = cfg.coreDistScale;
    starMat.uniforms.uSizeMul.value = 1.0;
    starMat.uniforms.uAlphaMul.value = 1.0;
    // Cut off more of the sprite halo so zoom-in stays crisp and points don't feel "too big".
    starMat.uniforms.uAlphaCutoff.value = 0.03;
    starMat.uniforms.uTemporalScale.value = 1.0;
    starMat.uniforms.uSampleBuckets.value = 1.0;
    starMat.uniforms.uSamplePhase.value = 0.0;
    emMat.uniforms.uMaxPointSize.value = cfg.coreMaxPointSize;
    emMat.uniforms.uDistScale.value = cfg.coreDistScale;
    emMat.uniforms.uSizeMul.value = 1.0;
    emMat.uniforms.uAlphaMul.value = 1.0;
    emMat.uniforms.uAlphaCutoff.value = 0.02;
    emMat.uniforms.uTemporalScale.value = 1.0;
    emMat.uniforms.uSampleBuckets.value = 1.0;
    emMat.uniforms.uSamplePhase.value = 0.0;
    nodeMat.uniforms.uMaxPointSize.value = cfg.coreMaxPointSize;
    nodeMat.uniforms.uDistScale.value = cfg.coreDistScale;
    nodeMat.uniforms.uSizeMul.value = 1.0;
    nodeMat.uniforms.uAlphaMul.value = 1.0;
    nodeMat.uniforms.uAlphaCutoff.value = 0.02;
    nodeMat.uniforms.uTemporalScale.value = 1.0;
    nodeMat.uniforms.uSampleBuckets.value = 1.0;
    nodeMat.uniforms.uSamplePhase.value = 0.0;

    hazeMat.uniforms.uMaxPointSize.value = cfg.fogMaxPointSize;
    hazeMat.uniforms.uDistScale.value = cfg.fogDistScale;
    hazeMat.uniforms.uSizeMul.value = cfg.hazeSizeMul;
    hazeMat.uniforms.uAlphaMul.value = cfg.hazeAlphaMul;
    hazeMat.uniforms.uAlphaCutoff.value = cfg.fogAlphaCutoff;
    hazeMat.uniforms.uTemporalScale.value = 1.0;
    hazeMat.uniforms.uSampleBuckets.value = 1.0;
    hazeMat.uniforms.uSamplePhase.value = 0.0;
    dustMat.uniforms.uMaxPointSize.value = cfg.fogMaxPointSize;
    dustMat.uniforms.uDistScale.value = cfg.fogDistScale;
    dustMat.uniforms.uSizeMul.value = cfg.dustSizeMul;
    dustMat.uniforms.uAlphaMul.value = cfg.dustAlphaMul;
    dustMat.uniforms.uAlphaCutoff.value = cfg.fogAlphaCutoff;
    dustMat.uniforms.uTemporalScale.value = 1.0;
    dustMat.uniforms.uSampleBuckets.value = 1.0;
    dustMat.uniforms.uSamplePhase.value = 0.0;
  };
  applyFogStyleToMaterials();

  const syncBloom = () => {
    // Always keep parameters in sync, even if the pass is currently disabled.
    bloomUnreal.strength = cfg.bloomStrength;
    bloomUnreal.radius = cfg.bloomRadius;
    bloomUnreal.threshold = cfg.bloomThreshold;
    bloomCheap.strength = cfg.bloomStrength;
    bloomCheap.radius = cfg.bloomRadius;
    bloomCheap.threshold = cfg.bloomThreshold;

    const enabled = cfg.bloomStrength > 0.001;
    bloomUnreal.enabled = enabled && cfg.bloomMode === "unreal";
    bloomCheap.enabled = enabled && cfg.bloomMode === "cheap";

    if (!enabled) {
      bloomSizeW = 0;
      bloomSizeH = 0;
      return;
    }

    const pr = renderer.getPixelRatio();
    const ds = clamp(cfg.bloomDownsample, 0.25, 1.0);
    const w = Math.max(2, Math.floor(lastW * pr * ds));
    const h = Math.max(2, Math.floor(lastH * pr * ds));
    if (w !== bloomSizeW || h !== bloomSizeH) {
      if (bloomUnreal.enabled) bloomUnreal.setSize(w, h);
      if (bloomCheap.enabled) bloomCheap.setSize(w, h);
      bloomSizeW = w;
      bloomSizeH = h;
    }
  };
  syncBloom();

  const syncFogPipeline = () => {
    const hazeLow = cfg.hazeResScale < 0.999;
    const dustLow = cfg.dustResScale < 0.999;
    const active = hazeLow || dustLow;

    // Legacy: one-pass render of the full scene.
    passAll.enabled = !active;

    // Low-res: base -> fog composite -> overlay.
    passBase.enabled = active;
    passFog.enabled = active;
    passOverlay.enabled = active;

    if (active) {
      const baseMask = MASK_BASE | (hazeLow ? 0 : MASK_HAZE) | (dustLow ? 0 : MASK_DUST);
      passBase.setLayersMask(baseMask);
    } else {
      // Clear reported sizes when low-res is off.
      passFog.hazeW = 0;
      passFog.hazeH = 0;
      passFog.dustW = 0;
      passFog.dustH = 0;
    }
  };
  syncFogPipeline();

  // Offload heavy geometry rebuilds to a worker to keep UI responsive.
  let worker: Worker | null = null;
  try {
    worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  } catch {
    worker = null;
  }

  let reqSeq = 0;
  let lastStarsReq = 0;
  let lastNebulaReq = 0;
  let lastEdgesReq = 0;
  let rebuildDebounceMs = cfg.rebuildDebounceMs;
  let starsPending = false;
  let nebulaPending = false;
  let edgesPending = false;
  let starsTimer = 0 as unknown as number;
  let nebulaTimer = 0 as unknown as number;
  let edgesTimer = 0 as unknown as number;
  let starsInFlight = false;
  let nebulaInFlight = false;
  let edgesInFlight = false;
  let starsBuildT0: number | null = null;
  let nebulaBuildT0: number | null = null;
  let edgesBuildT0: number | null = null;
  let lastStarsBuildMs: number | null = null;
  let lastNebulaBuildMs: number | null = null;
  let lastEdgesBuildMs: number | null = null;
  let lastStarsBytes = 0;
  let lastNebulaBytes = 0;
  let lastEdgesBytes = 0;

  // Keep the latest scene node arrays for edge rebuilds.
  let lastNodePositions: Float32Array | null = null;
  let lastNodeGroups: Uint32Array | null = null;
  let hoverNodeIndex = -1;
  const raycaster = new THREE.Raycaster();
  // Node points live on the overlay layer so they can be rendered after dust compositing.
  raycaster.layers.enable(L_OVERLAY);
  // World-space picking tolerance. We keep it slightly generous since the point size is screen-space.
  raycaster.params.Points.threshold = 7;
  const pointerNdc = new THREE.Vector2(0, 0);
  let hoverRaf = 0 as unknown as number;
  let hoverHasPointer = false;

  const applyStars = (star: StarfieldResult) => {
    starGeo.setAttribute("position", new THREE.BufferAttribute(star.positions, 3));
    starGeo.setAttribute("color", new THREE.BufferAttribute(star.colors, 3));
    starGeo.setAttribute("aSize", new THREE.BufferAttribute(star.sizes, 1));
    starGeo.setAttribute("aAlpha", new THREE.BufferAttribute(star.alphas, 1));
    starGeo.computeBoundingSphere();
    lastStarsBytes = star.positions.byteLength + star.colors.byteLength + star.sizes.byteLength + star.alphas.byteLength;
  };

  const applyNebula = (out: NebulaLayersOut) => {
    hazeGeo.setAttribute("position", new THREE.BufferAttribute(out.haze.positions, 3));
    hazeGeo.setAttribute("color", new THREE.BufferAttribute(out.haze.colors, 3));
    hazeGeo.setAttribute("aSize", new THREE.BufferAttribute(out.haze.sizes, 1));
    hazeGeo.setAttribute("aAlpha", new THREE.BufferAttribute(out.haze.alphas, 1));
    hazeGeo.computeBoundingSphere();

    emGeo.setAttribute("position", new THREE.BufferAttribute(out.emission.positions, 3));
    emGeo.setAttribute("color", new THREE.BufferAttribute(out.emission.colors, 3));
    emGeo.setAttribute("aSize", new THREE.BufferAttribute(out.emission.sizes, 1));
    emGeo.setAttribute("aAlpha", new THREE.BufferAttribute(out.emission.alphas, 1));
    emGeo.computeBoundingSphere();

    dustGeo.setAttribute("position", new THREE.BufferAttribute(out.dust.positions, 3));
    dustGeo.setAttribute("color", new THREE.BufferAttribute(out.dust.colors, 3));
    dustGeo.setAttribute("aSize", new THREE.BufferAttribute(out.dust.sizes, 1));
    dustGeo.setAttribute("aAlpha", new THREE.BufferAttribute(out.dust.alphas, 1));
    dustGeo.computeBoundingSphere();
    lastNebulaBytes =
      out.haze.positions.byteLength +
      out.haze.colors.byteLength +
      out.haze.sizes.byteLength +
      out.haze.alphas.byteLength +
      out.emission.positions.byteLength +
      out.emission.colors.byteLength +
      out.emission.sizes.byteLength +
      out.emission.alphas.byteLength +
      out.dust.positions.byteLength +
      out.dust.colors.byteLength +
      out.dust.sizes.byteLength +
      out.dust.alphas.byteLength;
  };

  const applyEdges = (out: ReturnType<typeof buildEdgesSegments> | null) => {
    if (!out || !out.positions || out.edgeCount <= 0) {
      // Zero-length segment at origin (invisible) to keep geometry valid.
      edgeGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(6), 3));
      edgeGeo.computeBoundingSphere();
      lastEdgesBytes = 0;
      edgeLines.visible = false;
      return;
    }
    edgeGeo.setAttribute("position", new THREE.BufferAttribute(out.positions, 3));
    edgeGeo.computeBoundingSphere();
    lastEdgesBytes = out.positions.byteLength;
    edgeLines.visible = cfg.edgesMode !== "none" && cfg.edgesOpacity > 0.001 && out.edgeCount > 0;
  };

  const buildHoverEdges = (i: number): ReturnType<typeof buildEdgesSegments> | null => {
    const pos = lastNodePositions;
    if (!pos || pos.length < 6) return null;
    const n = Math.floor(pos.length / 3);
    if (i < 0 || i >= n) return null;

    const topK = clamp(Math.floor(cfg.edgesTopK), 1, 32);
    const dist = clamp(cfg.edgesDistance, 0, 2000);
    const dist2 = dist > 0 ? dist * dist : 0;
    const groups = cfg.edgesSameGroupOnly ? lastNodeGroups : null;
    const gi = groups ? groups[i] : 0;

    type Cand = { j: number; d2: number };
    const best: Cand[] = [];
    const insertBest = (j: number, d2: number) => {
      let at = best.length;
      for (let t = 0; t < best.length; t++) {
        if (d2 < best[t].d2) {
          at = t;
          break;
        }
      }
      if (at >= topK) return;
      best.splice(at, 0, { j, d2 });
      if (best.length > topK) best.length = topK;
    };

    const x0 = pos[i * 3 + 0];
    const y0 = pos[i * 3 + 1];
    const z0 = pos[i * 3 + 2];
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      if (groups && groups[j] !== gi) continue;
      const x1 = pos[j * 3 + 0];
      const y1 = pos[j * 3 + 1];
      const z1 = pos[j * 3 + 2];
      const dx1 = x1 - x0;
      const dy1 = y1 - y0;
      const dz1 = z1 - z0;
      const d2 = dx1 * dx1 + dy1 * dy1 + dz1 * dz1;
      if (dist > 0 && d2 > dist2) continue;
      insertBest(j, d2);
    }

    if (best.length <= 0) return null;
    const seg = new Float32Array(best.length * 6);
    for (let e = 0; e < best.length; e++) {
      const j = best[e].j;
      seg[e * 6 + 0] = x0;
      seg[e * 6 + 1] = y0;
      seg[e * 6 + 2] = z0;
      seg[e * 6 + 3] = pos[j * 3 + 0];
      seg[e * 6 + 4] = pos[j * 3 + 1];
      seg[e * 6 + 5] = pos[j * 3 + 2];
    }
    return { positions: seg, edgeCount: best.length };
  };

  const updateHover = () => {
    hoverRaf = 0 as unknown as number;
    if (disposed) return;
    if (cfg.edgesMode !== "hover" || cfg.edgesOpacity <= 0.001) return;
    if (!hoverHasPointer) return;
    if (!lastNodePositions) {
      if (hoverNodeIndex !== -1) {
        hoverNodeIndex = -1;
        applyEdges(null);
      }
      return;
    }
    raycaster.setFromCamera(pointerNdc, camera);
    const hits = raycaster.intersectObject(nodePts, false);
    const idx = hits.length > 0 && typeof (hits[0] as any).index === "number" ? ((hits[0] as any).index as number) : -1;
    if (idx === hoverNodeIndex) return;
    hoverNodeIndex = idx;
    if (hoverNodeIndex < 0) {
      applyEdges(null);
      lastEdgesBuildMs = 0;
      return;
    }
    const t0 = performance.now();
    const out = buildHoverEdges(hoverNodeIndex);
    lastEdgesBuildMs = performance.now() - t0;
    applyEdges(out);
  };

  const scheduleHoverUpdate = () => {
    if (hoverRaf) return;
    hoverRaf = window.requestAnimationFrame(updateHover) as unknown as number;
  };

  const onPointerMove = (ev: PointerEvent) => {
    if (disposed) return;
    if (cfg.edgesMode !== "hover") return;
    const rect = renderer.domElement.getBoundingClientRect();
    const x = (ev.clientX - rect.left) / Math.max(1, rect.width);
    const y = (ev.clientY - rect.top) / Math.max(1, rect.height);
    pointerNdc.x = x * 2 - 1;
    pointerNdc.y = -(y * 2 - 1);
    hoverHasPointer = true;
    scheduleHoverUpdate();
  };

  const onPointerLeave = () => {
    hoverHasPointer = false;
    if (hoverNodeIndex !== -1) {
      hoverNodeIndex = -1;
      applyEdges(null);
    }
  };

  renderer.domElement.addEventListener("pointermove", onPointerMove, { passive: true });
  renderer.domElement.addEventListener("pointerleave", onPointerLeave, { passive: true });

  const applyNodes = (nodes: UniverseSceneNode[]) => {
    if (!nodes || nodes.length === 0) {
      initDummyAttributes(nodeGeo);
      lastNodePositions = null;
      lastNodeGroups = null;
      return;
    }

    const n = nodes.length;
    const positions = new Float32Array(n * 3);
    const colors = new Float32Array(n * 3);
    const sizes = new Float32Array(n);
    const alphas = new Float32Array(n);
    const groups = new Uint32Array(n);
    const groupMap = new Map<string, number>();
    let groupSeq = 1;

    const inf = clamp01(cfg.topicEntropyInfluence);

    for (let i = 0; i < n; i++) {
      const node = nodes[i];
      const p = node.pos;
      positions[i * 3 + 0] = p[0];
      positions[i * 3 + 1] = p[1];
      positions[i * 3 + 2] = p[2];
      const gRaw = String((node.group ?? node.libraryId ?? "") as any).trim();
      const gKey = gRaw || "default";
      let gi = groupMap.get(gKey);
      if (!gi) {
        gi = groupSeq++;
        groupMap.set(gKey, gi);
      }
      groups[i] = gi;

      const entropyRaw = nodeEntropy01(node);
      // When influence is 0, we keep it neutral (0.5) to avoid "semantic coloring" affecting visuals.
      const entropy = clamp01(0.5 + (entropyRaw - 0.5) * inf);

      const c = node.color ?? nodeDefaultColor(entropy);
      colors[i * 3 + 0] = c[0];
      colors[i * 3 + 1] = c[1];
      colors[i * 3 + 2] = c[2];

      const w = clamp01(Number.isFinite(node.weight as any) ? (node.weight as number) : 0.5);
      // Conversation nodes should read as "dust/knots" rather than a giant glowing blob.
      // Keep them noticeably smaller and less opaque than the background emission layer.
      const baseSize = Number.isFinite(node.size as any) ? (node.size as number) : 3.6 * (0.8 + 1.6 * w);

      // Use entropy -> spread mapping to make some nodes look like "knots" and others like "fog".
      const spread = entropyToSpread01(entropyRaw, cfg);
      const sEff = spread * inf;

      sizes[i] = baseSize * (1.0 + 1.4 * sEff);
      const baseAlpha = 0.12 + 0.25 * w;
      alphas[i] = baseAlpha * (1.0 - 0.55 * sEff);
    }

    nodeGeo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    nodeGeo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    nodeGeo.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
    nodeGeo.setAttribute("aAlpha", new THREE.BufferAttribute(alphas, 1));
    nodeGeo.computeBoundingSphere();

    lastNodePositions = positions;
    lastNodeGroups = groups;
  };

  const setScene = (scene: UniverseScene | null) => {
    applyNodes(scene?.nodes ?? []);
    hoverNodeIndex = -1;
    if (cfg.edgesMode === "hover") {
      applyEdges(null);
    } else {
      scheduleRebuildEdges(0);
    }
  };

  if (worker) {
    worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
      const m = e.data;
      if (!m || typeof m !== "object") return;
      if (disposed) return;
      if (m.type === "buildStars") {
        if (m.id !== lastStarsReq) return;
        if (starsBuildT0 != null) lastStarsBuildMs = performance.now() - starsBuildT0;
        starsBuildT0 = null;
        applyStars(m.result);
        starsInFlight = false;
        if (starsPending) scheduleRebuildStars(0);
        return;
      }
      if (m.type === "buildNebula") {
        if (m.id !== lastNebulaReq) return;
        if (nebulaBuildT0 != null) lastNebulaBuildMs = performance.now() - nebulaBuildT0;
        nebulaBuildT0 = null;
        applyNebula(m.result);
        nebulaInFlight = false;
        if (nebulaPending) scheduleRebuildNebula(0);
        return;
      }
      if (m.type === "buildEdges") {
        if (m.id !== lastEdgesReq) return;
        if (edgesBuildT0 != null) lastEdgesBuildMs = performance.now() - edgesBuildT0;
        edgesBuildT0 = null;
        applyEdges(m.result);
        edgesInFlight = false;
        if (edgesPending) scheduleRebuildEdges(0);
        return;
      }
      if (m.type === "error") {
        // If worker fails, fallback to main-thread builds next time.
        try {
          worker?.terminate();
        } catch {
          // ignore
        }
        worker = null;
        starsInFlight = false;
        nebulaInFlight = false;
        edgesInFlight = false;
        starsBuildT0 = null;
        nebulaBuildT0 = null;
        edgesBuildT0 = null;
      }
    };
    worker.onerror = () => {
      try {
        worker?.terminate();
      } catch {
        // ignore
      }
      worker = null;
      starsInFlight = false;
      nebulaInFlight = false;
      edgesInFlight = false;
      starsBuildT0 = null;
      nebulaBuildT0 = null;
      edgesBuildT0 = null;
    };
  }

  const doRebuildStars = () => {
    if (!worker) {
      const t0 = performance.now();
      applyStars(
        buildStarfield(cfg.stars, 97, {
          bandMix: cfg.starBandMix,
          bandThickness: cfg.starBandThickness,
          brightness: cfg.starBrightness,
          alpha: cfg.starAlpha,
        })
      );
      lastStarsBuildMs = performance.now() - t0;
      return;
    }
    starsInFlight = true;
    starsBuildT0 = performance.now();
    const id = ++reqSeq;
    lastStarsReq = id;
    const msg: WorkerRequest = {
      id,
      type: "buildStars",
      count: cfg.stars,
      seed: 97,
      chunkMs: cfg.rebuildChunkMs,
      opts: {
        bandMix: cfg.starBandMix,
        bandThickness: cfg.starBandThickness,
        brightness: cfg.starBrightness,
        alpha: cfg.starAlpha,
      },
    };
    worker.postMessage(msg);
  };

  const doRebuildNebula = () => {
    if (!worker) {
      const t0 = performance.now();
      applyNebula(
        buildNebulaLayers(
          {
            points: cfg.points,
            galaxies: cfg.galaxies,
            clustersPerGalaxy: cfg.clustersPerGalaxy,
            galaxySpacing: cfg.galaxySpacing,
            fogPointWeight: cfg.fogPointWeight,
            topicEntropyInfluence: cfg.topicEntropyInfluence,
            topicEntropyCurve: cfg.topicEntropyCurve,
            topicEntropyCurveGamma: cfg.topicEntropyCurveGamma,
            topicEntropyCurveLogisticA: cfg.topicEntropyCurveLogisticA,
            topicEntropyCurveLogisticB: cfg.topicEntropyCurveLogisticB,
            topicEntropySimFogMix: cfg.topicEntropySimFogMix,
            topicEntropySimCoreGamma: cfg.topicEntropySimCoreGamma,
            topicEntropySimFogGamma: cfg.topicEntropySimFogGamma,
          },
          cfg.galaxyMode,
          cfg.style,
          7
        )
      );
      lastNebulaBuildMs = performance.now() - t0;
      return;
    }
    nebulaInFlight = true;
    nebulaBuildT0 = performance.now();
    const id = ++reqSeq;
    lastNebulaReq = id;
    const msg: WorkerRequest = {
      id,
      type: "buildNebula",
      seed: 7,
      chunkMs: cfg.rebuildChunkMs,
      cfg: {
        points: cfg.points,
        galaxies: cfg.galaxies,
        clustersPerGalaxy: cfg.clustersPerGalaxy,
        galaxySpacing: cfg.galaxySpacing,
        fogPointWeight: cfg.fogPointWeight,
        topicEntropyInfluence: cfg.topicEntropyInfluence,
        topicEntropyCurve: cfg.topicEntropyCurve,
        topicEntropyCurveGamma: cfg.topicEntropyCurveGamma,
        topicEntropyCurveLogisticA: cfg.topicEntropyCurveLogisticA,
        topicEntropyCurveLogisticB: cfg.topicEntropyCurveLogisticB,
        topicEntropySimFogMix: cfg.topicEntropySimFogMix,
        topicEntropySimCoreGamma: cfg.topicEntropySimCoreGamma,
        topicEntropySimFogGamma: cfg.topicEntropySimFogGamma,
      },
      mode: cfg.galaxyMode,
      style: cfg.style,
    };
    worker.postMessage(msg);
  };

  const doRebuildEdges = () => {
    const want = cfg.edgesMode !== "none" && cfg.edgesOpacity > 0.001;
    if (!want) {
      applyEdges(null);
      lastEdgesBuildMs = 0;
      return;
    }
    if (cfg.edgesMode === "hover") {
      // Hover mode renders only the hovered node's local edges, built on demand.
      applyEdges(null);
      lastEdgesBuildMs = 0;
      return;
    }

    const pos = lastNodePositions;
    if (!pos || pos.length < 6) {
      applyEdges(null);
      lastEdgesBuildMs = 0;
      return;
    }

    const groups = lastNodeGroups || undefined;
    const mode = cfg.edgesMode === "threshold" ? "threshold" : "topk";
    if (!worker) {
      const t0 = performance.now();
      applyEdges(
        buildEdgesSegments({
          mode,
          positions: pos,
          groups,
          sameGroupOnly: cfg.edgesSameGroupOnly,
          topK: cfg.edgesTopK,
          distance: cfg.edgesDistance,
          maxEdges: cfg.edgesMax,
          cellSize: cfg.edgesCellSize,
        })
      );
      lastEdgesBuildMs = performance.now() - t0;
      return;
    }

    edgesInFlight = true;
    edgesBuildT0 = performance.now();
    const id = ++reqSeq;
    lastEdgesReq = id;
    const msg: WorkerRequest = {
      id,
      type: "buildEdges",
      mode,
      chunkMs: cfg.rebuildChunkMs,
      positions: pos,
      groups,
      topK: cfg.edgesTopK,
      distance: cfg.edgesDistance,
      maxEdges: cfg.edgesMax,
      cellSize: cfg.edgesCellSize,
      sameGroupOnly: cfg.edgesSameGroupOnly,
    };
    worker.postMessage(msg);
  };

  const scheduleRebuildStars = (debounceMs = rebuildDebounceMs) => {
    starsPending = true;
    if (starsInFlight) return;
    if (starsTimer) return;
    starsTimer = window.setTimeout(() => {
      starsTimer = 0 as unknown as number;
      if (!starsPending) return;
      starsPending = false;
      doRebuildStars();
    }, debounceMs) as unknown as number;
  };

  const scheduleRebuildNebula = (debounceMs = rebuildDebounceMs) => {
    nebulaPending = true;
    if (nebulaInFlight) return;
    if (nebulaTimer) return;
    nebulaTimer = window.setTimeout(() => {
      nebulaTimer = 0 as unknown as number;
      if (!nebulaPending) return;
      nebulaPending = false;
      doRebuildNebula();
    }, debounceMs) as unknown as number;
  };

  const scheduleRebuildEdges = (debounceMs = rebuildDebounceMs) => {
    edgesPending = true;
    if (edgesInFlight) return;
    if (edgesTimer) return;
    edgesTimer = window.setTimeout(() => {
      edgesTimer = 0 as unknown as number;
      if (!edgesPending) return;
      edgesPending = false;
      doRebuildEdges();
    }, debounceMs) as unknown as number;
  };

  // Initial async build.
  scheduleRebuildStars(0);
  scheduleRebuildNebula(0);

  // Temporal fog smoothing: when low-res fog RTs are updated every N frames, we can apply an
  // exponential blend on update frames to reduce visible "pops". (No per-frame point subsampling,
  // so it shouldn't introduce flicker by itself.)
  let lastDustAccum = false;
  const syncFogTemporalSampling = (frameId: number) => {
    void frameId;
    const every = Math.max(1, Math.floor(cfg.fogUpdateEvery || 1));
    const blend = clamp(cfg.fogTemporalBlend || 0, 0.0, 0.95);
    const hazeLow = cfg.hazeResScale < 0.999;
    const dustLow = cfg.dustResScale < 0.999;

    const temporalOn = every > 1 && blend > 1e-4;
    const sampleBuckets = Math.max(1, Math.floor(cfg.fogSampleBuckets || 1));
    // Stochastic subsampling only makes sense when we actually accumulate temporally into low-res RTs.
    const useSubsample = temporalOn && sampleBuckets > 1 && (hazeLow || dustLow);
    // Use a fixed stochastic subset to avoid temporal flicker. (Cycling buckets looks higher quality
    // in theory, but in practice users can see it as "闪烁".)
    const phase = 0.0;

    const hazeTemporal = hazeLow && temporalOn;
    if (hazeTemporal) {
      // If we render only 1/N fog points per update, scale the new contribution so the EMA converges
      // to a similar energy level (limited to <=1 by the shader clamp).
      hazeMat.uniforms.uTemporalScale.value = clamp(blend * (useSubsample ? sampleBuckets : 1), 0.0, 1.0);
    } else {
      hazeMat.uniforms.uTemporalScale.value = 1.0;
    }
    hazeMat.uniforms.uSampleBuckets.value = hazeTemporal && useSubsample ? sampleBuckets : 1.0;
    hazeMat.uniforms.uSamplePhase.value = hazeTemporal && useSubsample ? phase : 0.0;
    hazeMat.uniforms.uPremultiply.value = 0.0;

    const dustTemporal = dustLow && temporalOn;
    if (dustTemporal) {
      dustMat.uniforms.uTemporalScale.value = clamp(blend * (useSubsample ? sampleBuckets : 1), 0.0, 1.0);
    } else {
      dustMat.uniforms.uTemporalScale.value = 1.0;
    }
    dustMat.uniforms.uSampleBuckets.value = dustTemporal && useSubsample ? sampleBuckets : 1.0;
    dustMat.uniforms.uSamplePhase.value = dustTemporal && useSubsample ? phase : 0.0;

    // For dust temporal blending, use additive + premultiplied output to make EMA stable and linear-ish.
    // (Only matters when dust is rendered into a fog RT; when dustResScale==1 it renders in the base pass.)
    const wantDustAccum = dustTemporal;
    if (wantDustAccum !== lastDustAccum) {
      lastDustAccum = wantDustAccum;
      dustMat.blending = wantDustAccum ? THREE.AdditiveBlending : THREE.NormalBlending;
      dustMat.needsUpdate = true;
    }
    dustMat.uniforms.uPremultiply.value = wantDustAccum ? 1.0 : 0.0;
  };

  let raf = 0;
  let disposed = false;
  let lastRenderAt = performance.now();
  let frameId = 0;
  const render = () => {
    if (disposed) return;
    raf = window.requestAnimationFrame(render);
    const now = performance.now();
    const dt = Math.max(0, now - lastRenderAt);
    lastRenderAt = now;

    frameId++;
    syncFogTemporalSampling(frameId);

    // Idle auto-rotate (Trackball modes only). OrbitControls has its own built-in autoRotate.
    if (controlsMode !== "orbit" && cfg.autoRotate && !pointerDown && now - lastUserInputAt > AUTO_ROTATE_IDLE_MS) {
      const omega = (2 * Math.PI * AUTO_ROTATE_SPEED) / 60; // rad/s (OrbitControls semantics)
      const angle = omega * (dt / 1000);
      if (Math.abs(angle) > 1e-8) {
        tmpEye.subVectors(camera.position, controls.target);
        tmpEye.applyAxisAngle(AUTO_ROTATE_AXIS, angle);
        camera.position.addVectors(controls.target, tmpEye);
        camera.up.applyAxisAngle(AUTO_ROTATE_AXIS, angle);
      }
    }
    controls.update();
    if (controlsMode === "trackball_upright") {
      // Remove camera roll by keeping a stable world-up (more "planetarium" feeling).
      camera.up.set(0, 1, 0);
      camera.lookAt(controls.target);
    }
    composer.render();
  };
  raf = window.requestAnimationFrame(render);

  // When resizing the drawing buffer (pixelRatio changes), browsers can present a cleared
  // (black) canvas until the next animation frame renders again. We render once immediately
  // after such changes to avoid visible flicker.
  const renderOnce = () => {
    if (disposed) return;
    try {
      syncFogTemporalSampling(frameId);
      controls.update();
      if (controlsMode === "trackball_upright") {
        camera.up.set(0, 1, 0);
        camera.lookAt(controls.target);
      }
      composer.render();
    } catch {
      // ignore
    }
  };

  const getConfig = () => cfg;

  const getStats = (): UniverseEngineStats => {
    const pr = renderer.getPixelRatio();
    renderer.getDrawingBufferSize(tmpBufSize);
    return {
      lastStarsBuildMs,
      lastNebulaBuildMs,
      lastStarsBytes,
      lastNebulaBytes,
      lastEdgesBuildMs,
      lastEdgesBytes,
      starsPending,
      nebulaPending,
      edgesPending,
      starsInFlight,
      nebulaInFlight,
      edgesInFlight,
      cssWidth: lastW,
      cssHeight: lastH,
      rendererPixelRatio: pr,
      drawingBufferWidth: Math.max(1, Math.floor(tmpBufSize.x)),
      drawingBufferHeight: Math.max(1, Math.floor(tmpBufSize.y)),
      bloomBufferWidth: bloomSizeW,
      bloomBufferHeight: bloomSizeH,
      hazeBufferWidth: passFog.hazeW,
      hazeBufferHeight: passFog.hazeH,
      dustBufferWidth: passFog.dustW,
      dustBufferHeight: passFog.dustH,
    };
  };

  const setConfig = (patch: Partial<UniverseEngineConfig>) => {
    const prev = cfg;
    cfg = normalizeCfg(cfg, patch);
    rebuildDebounceMs = cfg.rebuildDebounceMs;

    // Cheap updates.
    renderer.toneMappingExposure = cfg.exposure;
    edgeMat.opacity = cfg.edgesOpacity;

    let bloomNeedsSizeResync = false;
    let needsImmediateRender = false;
    if (prev.bloomMode !== cfg.bloomMode) {
      bloomNeedsSizeResync = true;
      needsImmediateRender = true;
    }
    if (
      prev.bloomStrength !== cfg.bloomStrength ||
      prev.bloomRadius !== cfg.bloomRadius ||
      prev.bloomThreshold !== cfg.bloomThreshold ||
      prev.bloomDownsample !== cfg.bloomDownsample
    ) {
      needsImmediateRender = true;
    }
    if (
      prev.hazeSizeMul !== cfg.hazeSizeMul ||
      prev.hazeAlphaMul !== cfg.hazeAlphaMul ||
      prev.dustSizeMul !== cfg.dustSizeMul ||
      prev.dustAlphaMul !== cfg.dustAlphaMul ||
      prev.fogAlphaCutoff !== cfg.fogAlphaCutoff ||
      prev.coreMaxPointSize !== cfg.coreMaxPointSize ||
      prev.coreDistScale !== cfg.coreDistScale ||
      prev.fogMaxPointSize !== cfg.fogMaxPointSize ||
      prev.fogDistScale !== cfg.fogDistScale
    ) {
      applyFogStyleToMaterials();
      needsImmediateRender = true;
    }
    if (prev.fogCompositeMode !== cfg.fogCompositeMode) {
      needsImmediateRender = true;
    }
    if (prev.fogSampleBuckets !== cfg.fogSampleBuckets) {
      needsImmediateRender = true;
    }
    if (prev.controlsMode !== cfg.controlsMode) {
      const prevTarget = controls.target.clone();
      try {
        controls.dispose();
      } catch {
        // ignore
      }
      controlsMode = cfg.controlsMode;
      controls = createControls(controlsMode);
      controls.target.copy(prevTarget);
      try {
        controls.update();
      } catch {
        // ignore
      }
      if (controlsMode === "orbit") {
        const oc = controls as OrbitControls;
        oc.autoRotate = cfg.autoRotate;
        oc.saveState();
      }
      needsImmediateRender = true;
    } else if (controlsMode === "orbit") {
      (controls as OrbitControls).autoRotate = cfg.autoRotate;
    }
    if (prev.hazeResScale !== cfg.hazeResScale || prev.dustResScale !== cfg.dustResScale) {
      syncFogPipeline();
      applyPixelRatioToMaterials(renderer.getPixelRatio());
      needsImmediateRender = true;
    }
    if (prev.maxPixelRatio !== cfg.maxPixelRatio || prev.devicePixelRatioOverride !== cfg.devicePixelRatioOverride) {
      // Keep renderer/composer pixel ratio in sync. Otherwise postprocessing can render only
      // into a partial viewport after adaptive maxPixelRatio changes.
      const pr = Math.min(getDevicePixelRatio(), cfg.maxPixelRatio);
      renderer.setPixelRatio(pr);
      composer.setPixelRatio(pr);
      applyPixelRatioToMaterials(pr);
      renderer.setSize(lastW, lastH, false);
      composer.setSize(lastW, lastH);
      bloomNeedsSizeResync = true;
      needsImmediateRender = true;
    }
    // composer.setSize()/setPixelRatio() can reset bloom buffers to full resolution; re-apply our downsample.
    if (bloomNeedsSizeResync) {
      bloomSizeW = 0;
      bloomSizeH = 0;
    }
    syncBloom();
    if (needsImmediateRender) renderOnce();

    const needStars =
      prev.stars !== cfg.stars ||
      prev.starBrightness !== cfg.starBrightness ||
      prev.starAlpha !== cfg.starAlpha ||
      prev.starBandMix !== cfg.starBandMix ||
      prev.starBandThickness !== cfg.starBandThickness;
    if (needStars) scheduleRebuildStars();

    const needNebula =
      prev.points !== cfg.points ||
      prev.galaxies !== cfg.galaxies ||
      prev.clustersPerGalaxy !== cfg.clustersPerGalaxy ||
      prev.galaxySpacing !== cfg.galaxySpacing ||
      prev.galaxyMode !== cfg.galaxyMode ||
      prev.style !== cfg.style ||
      prev.fogPointWeight !== cfg.fogPointWeight ||
      prev.topicEntropyInfluence !== cfg.topicEntropyInfluence ||
      prev.topicEntropyCurve !== cfg.topicEntropyCurve ||
      prev.topicEntropyCurveGamma !== cfg.topicEntropyCurveGamma ||
      prev.topicEntropyCurveLogisticA !== cfg.topicEntropyCurveLogisticA ||
      prev.topicEntropyCurveLogisticB !== cfg.topicEntropyCurveLogisticB ||
      prev.topicEntropySimFogMix !== cfg.topicEntropySimFogMix ||
      prev.topicEntropySimCoreGamma !== cfg.topicEntropySimCoreGamma ||
      prev.topicEntropySimFogGamma !== cfg.topicEntropySimFogGamma;
    if (needNebula) scheduleRebuildNebula();

    const needEdges =
      prev.edgesMode !== cfg.edgesMode ||
      prev.edgesTopK !== cfg.edgesTopK ||
      prev.edgesMax !== cfg.edgesMax ||
      prev.edgesCellSize !== cfg.edgesCellSize ||
      prev.edgesDistance !== cfg.edgesDistance ||
      prev.edgesSameGroupOnly !== cfg.edgesSameGroupOnly;

    const wantEdges = cfg.edgesMode !== "none" && cfg.edgesOpacity > 0.001;
    if (!wantEdges) {
      applyEdges(null);
    } else if (cfg.edgesMode === "hover") {
      // Hover edges are built on demand (mouse move). Ensure we don't keep stale full-edge geometry.
      if (prev.edgesMode !== "hover") {
        hoverNodeIndex = -1;
        applyEdges(null);
      }
      // If the pointer is already over a node, apply the new params immediately.
      scheduleHoverUpdate();
    } else {
      if (prev.edgesMode === "hover") {
        hoverNodeIndex = -1;
        applyEdges(null);
      }
      if (needEdges || prev.edgesOpacity <= 0.001) scheduleRebuildEdges();
    }
  };

  const resize = (width: number, height: number) => {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    lastW = w;
    lastH = h;
    // Window can move between monitors (different DPR). Keep pixel ratio consistent with
    // current devicePixelRatio capped by maxPixelRatio.
    const pr = Math.min(getDevicePixelRatio(), cfg.maxPixelRatio);
    if (renderer.getPixelRatio() !== pr) {
      renderer.setPixelRatio(pr);
      composer.setPixelRatio(pr);
      applyPixelRatioToMaterials(pr);
    }
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
    composer.setSize(w, h);
    const anyControls = controls as any;
    if (anyControls && typeof anyControls.handleResize === "function") {
      try {
        anyControls.handleResize();
      } catch {
        // ignore
      }
    }
    // Ensure bloom internal buffers follow both the new size and downsample ratio.
    bloomSizeW = 0;
    bloomSizeH = 0;
    syncBloom();
    renderOnce();
  };

  const resetView = () => {
    // Always reset to a canonical view, independent of which controls implementation is active.
    controls.target.set(0, 0, 0);
    camera.position.set(170, 120, 170);
    camera.up.set(0, 1, 0);
    try {
      controls.update();
    } catch {
      // ignore
    }
    if (controlsMode === "orbit") {
      try {
        (controls as OrbitControls).saveState();
      } catch {
        // ignore
      }
    }
    renderOnce();
  };

  const dispose = () => {
    disposed = true;
    try {
      window.cancelAnimationFrame(raf);
    } catch {
      // ignore
    }
    try {
      if (hoverRaf) window.cancelAnimationFrame(hoverRaf);
    } catch {
      // ignore
    }
    hoverRaf = 0 as unknown as number;
    try {
      renderer.domElement.removeEventListener("pointermove", onPointerMove as any);
      renderer.domElement.removeEventListener("pointerleave", onPointerLeave as any);
      renderer.domElement.removeEventListener("pointerdown", onUserPointerDown as any);
      renderer.domElement.removeEventListener("pointerup", onUserPointerUp as any);
      renderer.domElement.removeEventListener("pointercancel", onUserPointerUp as any);
      renderer.domElement.removeEventListener("pointermove", onUserPointerMove as any);
      renderer.domElement.removeEventListener("wheel", markUserInput as any);
    } catch {
      // ignore
    }
    try {
      if (starsTimer) window.clearTimeout(starsTimer);
      if (nebulaTimer) window.clearTimeout(nebulaTimer);
      if (edgesTimer) window.clearTimeout(edgesTimer);
    } catch {
      // ignore
    }
    starsTimer = 0 as unknown as number;
    nebulaTimer = 0 as unknown as number;
    edgesTimer = 0 as unknown as number;
    starsPending = false;
    nebulaPending = false;
    edgesPending = false;
    starsInFlight = false;
    nebulaInFlight = false;
    edgesInFlight = false;
    try {
      controls.dispose();
    } catch {
      // ignore
    }
    try {
      worker?.terminate();
    } catch {
      // ignore
    }
    worker = null;

    try {
      starGeo.dispose();
      hazeGeo.dispose();
      emGeo.dispose();
      dustGeo.dispose();
      edgeGeo.dispose();
      nodeGeo.dispose();
    } catch {
      // ignore
    }
    try {
      starMat.dispose();
      hazeMat.dispose();
      emMat.dispose();
      dustMat.dispose();
      edgeMat.dispose();
      nodeMat.dispose();
    } catch {
      // ignore
    }
    try {
      texStar.dispose();
      texHaze.dispose();
      texEmission.dispose();
      texDust.dispose();
    } catch {
      // ignore
    }
    try {
      bloomUnreal.dispose();
      bloomCheap.dispose();
    } catch {
      // ignore
    }
    try {
      passFog.dispose();
    } catch {
      // ignore
    }
    try {
      composer.dispose();
    } catch {
      // ignore
    }
    try {
      renderer.dispose();
    } catch {
      // ignore
    }
  };

  return { getConfig, setConfig, setScene, resize, resetView, getStats, dispose };
}

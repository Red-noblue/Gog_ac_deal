// Universe generation: pure data generation for stars + nebula layers (no DOM).

import * as THREE from "three";
import { ImprovedNoise } from "three/examples/jsm/math/ImprovedNoise.js";
import type { GalaxyMode, NebulaStyleMode, UniverseEngineConfig } from "./engine";

function clamp(n: number, a: number, b: number) {
  return Math.max(a, Math.min(b, n));
}

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

function smoothstep(edge0: number, edge1: number, x: number) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function randMulberry32(seed: number) {
  // Deterministic RNG (fast, good enough for visuals).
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

function randRange(rng: () => number, min: number, max: number) {
  return min + (max - min) * rng();
}

function randInt(rng: () => number, min: number, max: number) {
  return Math.floor(min + (max - min + 1) * rng());
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  // h,s,l in [0,1]
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  if (s <= 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const r = hue2rgb(p, q, h + 1 / 3);
  const g = hue2rgb(p, q, h);
  const b = hue2rgb(p, q, h - 1 / 3);
  return [r, g, b];
}

function simTopicEntropy01(
  rng: () => number,
  cfg: Pick<UniverseEngineConfig, "topicEntropySimFogMix" | "topicEntropySimCoreGamma" | "topicEntropySimFogGamma">
) {
  const fogMix = clamp(cfg.topicEntropySimFogMix, 0, 1);
  const coreGamma = clamp(cfg.topicEntropySimCoreGamma, 0.2, 12);
  const fogGamma = clamp(cfg.topicEntropySimFogGamma, 0.2, 12);
  // Mixture: most are "core" (low entropy), some are "fog" (high entropy),
  // so the final spread distribution can resemble real nebula (knots + haze).
  if (fogMix > 0 && rng() < fogMix) return 1 - Math.pow(rng(), fogGamma);
  return Math.pow(rng(), coreGamma);
}

function entropyToSpread01(
  entropy01: number,
  cfg: Pick<
    UniverseEngineConfig,
    "topicEntropyCurve" | "topicEntropyCurveGamma" | "topicEntropyCurveLogisticA" | "topicEntropyCurveLogisticB"
  >
) {
  const x = clamp(entropy01, 0, 1);
  if (cfg.topicEntropyCurve === "linear") return x;
  if (cfg.topicEntropyCurve === "logistic") {
    const a = clamp(cfg.topicEntropyCurveLogisticA, 0.5, 40);
    const b = clamp(cfg.topicEntropyCurveLogisticB, 0.0, 1.0);
    // Logistic S-curve in [0,1].
    return 1 / (1 + Math.exp(-a * (x - b)));
  }
  // "pow"
  const g = clamp(cfg.topicEntropyCurveGamma, 0.2, 8.0);
  return Math.pow(x, g);
}

export type StarfieldOptions = {
  bandMix: number;
  bandThickness: number;
  brightness: number;
  alpha: number;
};

export type StarfieldResult = { positions: Float32Array; colors: Float32Array; sizes: Float32Array; alphas: Float32Array };

export function buildStarfield(count: number, seed = 97, opts?: Partial<StarfieldOptions>): StarfieldResult {
  const rng = randMulberry32(seed);
  const noise = new ImprovedNoise();

  const bandMix = clamp(opts?.bandMix ?? 0.65, 0, 1);
  const bandThickness = clamp(opts?.bandThickness ?? 0.18, 0.02, 0.8);
  const brightnessMul = clamp(opts?.brightness ?? 1.0, 0.05, 2.0);
  const alphaMul = clamp(opts?.alpha ?? 1.0, 0.05, 2.0);

  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const alphas = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    const u = rng();
    const v = rng();
    const theta = 2 * Math.PI * u;
    const phi = Math.acos(2 * v - 1);

    const radius = 1200 + rng() * 1500;
    let x = radius * Math.sin(phi) * Math.cos(theta);
    let y = radius * Math.cos(phi);
    let z = radius * Math.sin(phi) * Math.sin(theta);

    const band = Math.exp(-(y * y) / (2 * Math.pow(radius * bandThickness, 2)));
    const n = 0.5 + 0.5 * noise.noise(x * 0.0015, y * 0.0015, z * 0.0015);
    const bandBoost = bandMix * band * (0.35 + 0.65 * n);
    const keep = rng() < clamp(0.25 + bandBoost, 0.05, 1.0);
    if (!keep) {
      x *= 1.08;
      y *= 1.08;
      z *= 1.08;
    }

    positions[i * 3 + 0] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = z;

    const warm = rng() < 0.18;
    const tint = warm ? 0.08 : 0.62;
    const [r, g, b] = hslToRgb(tint + gaussian(rng) * 0.02, 0.18 + rng() * 0.16, 0.65 + rng() * 0.28);

    // Many faint stars + a few bright ones (more like real sky). Also slightly
    // boost stars near the Milky Way band to make the band visible without
    // turning the whole background too bright.
    const lum = Math.pow(rng(), 6.0);
    const bright = rng() < 0.008;
    const superBright = rng() < 0.001;
    const baseI = clamp((0.015 + 1.1 * lum) * brightnessMul, 0.002, 2.4);
    const bandI = 1.0 + bandBoost * 0.35;
    const I0 = superBright ? baseI * 2.8 : bright ? baseI * 1.8 : baseI;
    const I = I0 * bandI;

    colors[i * 3 + 0] = r * I;
    colors[i * 3 + 1] = g * I;
    colors[i * 3 + 2] = b * I;

    const sizeBase = 2.6 + lum * 7.0;
    sizes[i] = superBright ? 12.0 + rng() * 10.0 : bright ? 7.5 + rng() * 7.0 : sizeBase;
    const a = 0.015 + 0.22 * lum;
    const aFinal = superBright ? 0.85 : bright ? 0.55 : clamp(a * (0.8 + bandBoost * 0.4), 0.01, 0.32);
    alphas[i] = clamp(aFinal * alphaMul, 0.01, 1.0);
  }

  return { positions, colors, sizes, alphas };
}

export type CooperativeBuildOptions = {
  // 0 = run in one go. >0 = yield to the event loop roughly every N ms.
  chunkMs: number;
  // Optional cancellation check (used by workers to stop obsolete builds).
  shouldCancel?: () => boolean;
};

function nowMs() {
  // performance.now is available in browsers and workers; fall back to Date.now for safety.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now();
  return Date.now();
}

function sleep0() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

export async function buildStarfieldAsync(
  count: number,
  seed = 97,
  opts?: Partial<StarfieldOptions>,
  coop?: CooperativeBuildOptions
): Promise<StarfieldResult | null> {
  const rng = randMulberry32(seed);
  const noise = new ImprovedNoise();

  const bandMix = clamp(opts?.bandMix ?? 0.65, 0, 1);
  const bandThickness = clamp(opts?.bandThickness ?? 0.18, 0.02, 0.8);
  const brightnessMul = clamp(opts?.brightness ?? 1.0, 0.05, 2.0);
  const alphaMul = clamp(opts?.alpha ?? 1.0, 0.05, 2.0);

  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const alphas = new Float32Array(count);

  const chunkMs = clamp(Math.floor(coop?.chunkMs ?? 0), 0, 50);
  const shouldCancel = coop?.shouldCancel;
  let sliceT0 = nowMs();

  for (let i = 0; i < count; i++) {
    if ((i & 1023) === 0) {
      if (shouldCancel?.()) return null;
      if (chunkMs > 0) {
        const now = nowMs();
        if (now - sliceT0 >= chunkMs) {
          await sleep0();
          sliceT0 = nowMs();
        }
      }
    }

    const u = rng();
    const v = rng();
    const theta = 2 * Math.PI * u;
    const phi = Math.acos(2 * v - 1);

    const radius = 1200 + rng() * 1500;
    let x = radius * Math.sin(phi) * Math.cos(theta);
    let y = radius * Math.cos(phi);
    let z = radius * Math.sin(phi) * Math.sin(theta);

    const band = Math.exp(-(y * y) / (2 * Math.pow(radius * bandThickness, 2)));
    const n = 0.5 + 0.5 * noise.noise(x * 0.0015, y * 0.0015, z * 0.0015);
    const bandBoost = bandMix * band * (0.35 + 0.65 * n);
    const keep = rng() < clamp(0.25 + bandBoost, 0.05, 1.0);
    if (!keep) {
      x *= 1.08;
      y *= 1.08;
      z *= 1.08;
    }

    positions[i * 3 + 0] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = z;

    const warm = rng() < 0.18;
    const tint = warm ? 0.08 : 0.62;
    const [r, g, b] = hslToRgb(tint + gaussian(rng) * 0.02, 0.18 + rng() * 0.16, 0.65 + rng() * 0.28);

    // Many faint stars + a few bright ones (more like real sky). Also slightly
    // boost stars near the Milky Way band to make the band visible without
    // turning the whole background too bright.
    const lum = Math.pow(rng(), 6.0);
    const bright = rng() < 0.008;
    const superBright = rng() < 0.001;
    const baseI = clamp((0.015 + 1.1 * lum) * brightnessMul, 0.002, 2.4);
    const bandI = 1.0 + bandBoost * 0.35;
    const I0 = superBright ? baseI * 2.8 : bright ? baseI * 1.8 : baseI;
    const I = I0 * bandI;

    colors[i * 3 + 0] = r * I;
    colors[i * 3 + 1] = g * I;
    colors[i * 3 + 2] = b * I;

    const sizeBase = 2.6 + lum * 7.0;
    sizes[i] = superBright ? 12.0 + rng() * 10.0 : bright ? 7.5 + rng() * 7.0 : sizeBase;
    const a = 0.015 + 0.22 * lum;
    const aFinal = superBright ? 0.85 : bright ? 0.55 : clamp(a * (0.8 + bandBoost * 0.4), 0.01, 0.32);
    alphas[i] = clamp(aFinal * alphaMul, 0.01, 1.0);
  }

  return { positions, colors, sizes, alphas };
}

type Hsl = { h: number; s: number; l: number };
type NebulaStyleId = Exclude<NebulaStyleMode, "gallery">;

type NebulaStyle = {
  id: NebulaStyleId;
  label: string;
  generator: "filament" | "helix";
  palette: { pink: number; teal: number; blue: number; gold: number };
  filamentFrac: number;
  filamentCount: { min: number; max: number };
  filamentBaseR: { min: number; max: number };
  filamentSteps: { min: number; max: number };
  filamentStepLen: { min: number; max: number };
  filamentTension: number;
  centerPull: number;
  dirYMul: number;
  yawMul: number;
  dirJitter: { x: number; y: number; z: number };
  warpFreq: number;
  warpAmp: number;
  warpYMul: number;
  radialSigmaFilament: number;
  radialSigmaCloud: number;
  cloudSpread: number;
  cloudYMul: number;
  cloudDensPow: number;
  laneFreq: number;
  laneEdge0: number;
  laneEdge1: number;
  laneDens0: number;
  laneDens1: number;
  laneStrength: number;
  laneThreshold: number;
  laneProb: number;
  emissionMul: number;
  hazeMul: number;
  dustMul: number;
  hotProb: number;
  helix?: { R: number; r: number; ringFrac: number };
};

const NEBULA_STYLE_ORDER: NebulaStyleId[] = ["classic", "orion", "pillars", "rosette", "trifid", "carina", "crab", "helix", "veil"];

const NEBULA_STYLES: Record<NebulaStyleId, NebulaStyle> = {
  classic: {
    id: "classic",
    label: "经典",
    generator: "filament",
    palette: { pink: 0.4, teal: 0.3, blue: 0.2, gold: 0.1 },
    filamentFrac: 0.66,
    filamentCount: { min: 4, max: 10 },
    filamentBaseR: { min: 10, max: 22 },
    filamentSteps: { min: 6, max: 8 },
    filamentStepLen: { min: 22, max: 40 },
    filamentTension: 0.58,
    centerPull: 0.12,
    dirYMul: 0.55,
    yawMul: 0.9,
    dirJitter: { x: 0.35, y: 0.18, z: 0.35 },
    warpFreq: 0.012,
    warpAmp: 16.0,
    warpYMul: 0.72,
    radialSigmaFilament: 110,
    radialSigmaCloud: 135,
    cloudSpread: 95,
    cloudYMul: 0.5,
    cloudDensPow: 1.12,
    laneFreq: 0.06,
    laneEdge0: 0.5,
    laneEdge1: 0.78,
    laneDens0: 0.28,
    laneDens1: 0.85,
    laneStrength: 1.0,
    laneThreshold: 0.62,
    laneProb: 0.78,
    emissionMul: 1.0,
    hazeMul: 1.0,
    dustMul: 1.0,
    hotProb: 0.01,
  },
  orion: {
    id: "orion",
    label: "猎户座",
    generator: "filament",
    palette: { pink: 0.16, teal: 0.18, blue: 0.46, gold: 0.2 },
    filamentFrac: 0.58,
    filamentCount: { min: 5, max: 9 },
    filamentBaseR: { min: 12, max: 24 },
    filamentSteps: { min: 6, max: 8 },
    filamentStepLen: { min: 20, max: 38 },
    filamentTension: 0.54,
    centerPull: 0.1,
    dirYMul: 0.5,
    yawMul: 0.85,
    dirJitter: { x: 0.3, y: 0.16, z: 0.3 },
    warpFreq: 0.011,
    warpAmp: 18.0,
    warpYMul: 0.7,
    radialSigmaFilament: 118,
    radialSigmaCloud: 150,
    cloudSpread: 112,
    cloudYMul: 0.45,
    cloudDensPow: 1.05,
    laneFreq: 0.056,
    laneEdge0: 0.46,
    laneEdge1: 0.74,
    laneDens0: 0.24,
    laneDens1: 0.82,
    laneStrength: 1.25,
    laneThreshold: 0.56,
    laneProb: 0.86,
    emissionMul: 0.92,
    hazeMul: 1.25,
    dustMul: 1.15,
    hotProb: 0.008,
  },
  pillars: {
    id: "pillars",
    label: "创生之柱",
    generator: "filament",
    palette: { pink: 0.55, teal: 0.2, blue: 0.15, gold: 0.1 },
    filamentFrac: 0.72,
    filamentCount: { min: 4, max: 7 },
    filamentBaseR: { min: 10, max: 18 },
    filamentSteps: { min: 6, max: 9 },
    filamentStepLen: { min: 18, max: 34 },
    filamentTension: 0.52,
    centerPull: 0.14,
    dirYMul: 1.4,
    yawMul: 0.55,
    dirJitter: { x: 0.26, y: 0.13, z: 0.26 },
    warpFreq: 0.01,
    warpAmp: 14.0,
    warpYMul: 0.65,
    radialSigmaFilament: 105,
    radialSigmaCloud: 125,
    cloudSpread: 88,
    cloudYMul: 0.56,
    cloudDensPow: 1.18,
    laneFreq: 0.062,
    laneEdge0: 0.42,
    laneEdge1: 0.7,
    laneDens0: 0.22,
    laneDens1: 0.8,
    laneStrength: 1.55,
    laneThreshold: 0.52,
    laneProb: 0.9,
    emissionMul: 1.1,
    hazeMul: 0.92,
    dustMul: 1.35,
    hotProb: 0.012,
  },
  helix: {
    id: "helix",
    label: "螺旋(行星状)",
    generator: "helix",
    palette: { pink: 0.12, teal: 0.26, blue: 0.44, gold: 0.18 },
    filamentFrac: 0.5,
    filamentCount: { min: 4, max: 7 },
    filamentBaseR: { min: 8, max: 14 },
    filamentSteps: { min: 6, max: 8 },
    filamentStepLen: { min: 18, max: 34 },
    filamentTension: 0.6,
    centerPull: 0.12,
    dirYMul: 0.45,
    yawMul: 0.9,
    dirJitter: { x: 0.32, y: 0.15, z: 0.32 },
    warpFreq: 0.012,
    warpAmp: 16.0,
    warpYMul: 0.72,
    radialSigmaFilament: 110,
    radialSigmaCloud: 135,
    cloudSpread: 95,
    cloudYMul: 0.5,
    cloudDensPow: 1.08,
    laneFreq: 0.058,
    laneEdge0: 0.52,
    laneEdge1: 0.78,
    laneDens0: 0.26,
    laneDens1: 0.84,
    laneStrength: 1.05,
    laneThreshold: 0.6,
    laneProb: 0.75,
    emissionMul: 1.1,
    hazeMul: 1.05,
    dustMul: 1.05,
    hotProb: 0.01,
    helix: { R: 72, r: 38, ringFrac: 0.55 },
  },
  veil: {
    id: "veil",
    label: "面纱(遗迹)",
    generator: "filament",
    palette: { pink: 0.22, teal: 0.45, blue: 0.25, gold: 0.08 },
    filamentFrac: 0.64,
    filamentCount: { min: 6, max: 12 },
    filamentBaseR: { min: 10, max: 22 },
    filamentSteps: { min: 7, max: 10 },
    filamentStepLen: { min: 18, max: 36 },
    filamentTension: 0.56,
    centerPull: 0.1,
    dirYMul: 0.55,
    yawMul: 1.1,
    dirJitter: { x: 0.35, y: 0.18, z: 0.35 },
    warpFreq: 0.01,
    warpAmp: 20.0,
    warpYMul: 0.72,
    radialSigmaFilament: 135,
    radialSigmaCloud: 185,
    cloudSpread: 135,
    cloudYMul: 0.45,
    cloudDensPow: 1.28,
    laneFreq: 0.05,
    laneEdge0: 0.58,
    laneEdge1: 0.82,
    laneDens0: 0.35,
    laneDens1: 0.9,
    laneStrength: 0.75,
    laneThreshold: 0.7,
    laneProb: 0.55,
    emissionMul: 1.12,
    hazeMul: 0.72,
    dustMul: 0.95,
    hotProb: 0.014,
  },
  rosette: {
    id: "rosette",
    label: "玫瑰",
    generator: "filament",
    // Rosette Nebula: warm pink/red petals with softer blue/teal fill.
    palette: { pink: 0.66, teal: 0.08, blue: 0.2, gold: 0.06 },
    filamentFrac: 0.6,
    filamentCount: { min: 5, max: 9 },
    filamentBaseR: { min: 12, max: 22 },
    filamentSteps: { min: 6, max: 9 },
    filamentStepLen: { min: 18, max: 34 },
    filamentTension: 0.56,
    centerPull: 0.18,
    dirYMul: 0.48,
    yawMul: 0.95,
    dirJitter: { x: 0.3, y: 0.14, z: 0.3 },
    warpFreq: 0.011,
    warpAmp: 16.0,
    warpYMul: 0.62,
    radialSigmaFilament: 120,
    radialSigmaCloud: 165,
    cloudSpread: 122,
    cloudYMul: 0.48,
    cloudDensPow: 1.08,
    laneFreq: 0.055,
    laneEdge0: 0.5,
    laneEdge1: 0.78,
    laneDens0: 0.26,
    laneDens1: 0.86,
    laneStrength: 0.95,
    laneThreshold: 0.64,
    laneProb: 0.72,
    emissionMul: 1.05,
    hazeMul: 1.05,
    dustMul: 0.92,
    hotProb: 0.012,
  },
  carina: {
    id: "carina",
    label: "船底",
    generator: "filament",
    // Carina Nebula: colder blue/teal with golden highlights.
    palette: { pink: 0.08, teal: 0.38, blue: 0.36, gold: 0.18 },
    filamentFrac: 0.64,
    filamentCount: { min: 6, max: 12 },
    filamentBaseR: { min: 12, max: 26 },
    filamentSteps: { min: 6, max: 10 },
    filamentStepLen: { min: 20, max: 40 },
    filamentTension: 0.54,
    centerPull: 0.11,
    dirYMul: 0.55,
    yawMul: 1.05,
    dirJitter: { x: 0.34, y: 0.16, z: 0.34 },
    warpFreq: 0.01,
    warpAmp: 22.0,
    warpYMul: 0.75,
    radialSigmaFilament: 145,
    radialSigmaCloud: 200,
    cloudSpread: 145,
    cloudYMul: 0.42,
    cloudDensPow: 1.22,
    laneFreq: 0.05,
    laneEdge0: 0.56,
    laneEdge1: 0.84,
    laneDens0: 0.32,
    laneDens1: 0.9,
    laneStrength: 0.8,
    laneThreshold: 0.7,
    laneProb: 0.55,
    emissionMul: 1.2,
    hazeMul: 0.85,
    dustMul: 0.9,
    hotProb: 0.018,
  },
  crab: {
    id: "crab",
    label: "蟹状",
    generator: "filament",
    // Crab Nebula: high filament density, colder spectrum with strong structure.
    palette: { pink: 0.1, teal: 0.32, blue: 0.48, gold: 0.1 },
    filamentFrac: 0.74,
    filamentCount: { min: 8, max: 14 },
    filamentBaseR: { min: 9, max: 18 },
    filamentSteps: { min: 7, max: 11 },
    filamentStepLen: { min: 16, max: 32 },
    filamentTension: 0.62,
    centerPull: 0.08,
    dirYMul: 0.5,
    yawMul: 1.18,
    dirJitter: { x: 0.38, y: 0.2, z: 0.38 },
    warpFreq: 0.013,
    warpAmp: 18.0,
    warpYMul: 0.7,
    radialSigmaFilament: 135,
    radialSigmaCloud: 175,
    cloudSpread: 128,
    cloudYMul: 0.42,
    cloudDensPow: 1.35,
    laneFreq: 0.052,
    laneEdge0: 0.52,
    laneEdge1: 0.82,
    laneDens0: 0.3,
    laneDens1: 0.92,
    laneStrength: 0.92,
    laneThreshold: 0.68,
    laneProb: 0.62,
    emissionMul: 1.15,
    hazeMul: 0.82,
    dustMul: 1.0,
    hotProb: 0.01,
  },
  trifid: {
    id: "trifid",
    label: "三裂",
    generator: "filament",
    // Trifid Nebula: vivid red + blue contrast with dusty cuts.
    palette: { pink: 0.46, teal: 0.06, blue: 0.44, gold: 0.04 },
    filamentFrac: 0.66,
    filamentCount: { min: 6, max: 11 },
    filamentBaseR: { min: 10, max: 22 },
    filamentSteps: { min: 6, max: 10 },
    filamentStepLen: { min: 18, max: 36 },
    filamentTension: 0.56,
    centerPull: 0.12,
    dirYMul: 0.55,
    yawMul: 1.0,
    dirJitter: { x: 0.34, y: 0.18, z: 0.34 },
    warpFreq: 0.011,
    warpAmp: 19.0,
    warpYMul: 0.7,
    radialSigmaFilament: 130,
    radialSigmaCloud: 180,
    cloudSpread: 128,
    cloudYMul: 0.45,
    cloudDensPow: 1.18,
    laneFreq: 0.055,
    laneEdge0: 0.5,
    laneEdge1: 0.8,
    laneDens0: 0.28,
    laneDens1: 0.9,
    laneStrength: 1.1,
    laneThreshold: 0.6,
    laneProb: 0.82,
    emissionMul: 1.12,
    hazeMul: 0.95,
    dustMul: 1.15,
    hotProb: 0.016,
  },
};

export type NebulaLayer = {
  positions: Float32Array;
  colors: Float32Array;
  sizes: Float32Array;
  alphas: Float32Array;
  count: number;
};

export type NebulaLayersOut = {
  haze: NebulaLayer;
  emission: NebulaLayer;
  dust: NebulaLayer;
};

export function buildNebulaLayers(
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
  >,
  mode: GalaxyMode,
  styleMode: NebulaStyleMode,
  seed = 7
): NebulaLayersOut {
  const rng = randMulberry32(seed);
  // Keep entropy simulation RNG separate so adding/removing the feature does not
  // perturb the base (style-driven) geometry randomness when influence=0.
  const rngEntropy = randMulberry32((seed ^ 0x9e3779b9) >>> 0);
  const noise = new ImprovedNoise();
  const topicInfluence = clamp(cfg.topicEntropyInfluence, 0, 1);

  const fbm = (x: number, y: number, z: number) => {
    let sum = 0;
    let amp = 0.5;
    let freq = 1.0;
    for (let o = 0; o < 4; o++) {
      sum += amp * noise.noise(x * freq, y * freq, z * freq);
      freq *= 2.0;
      amp *= 0.5;
    }
    return sum; // ~[-1,1]
  };

  const pickPalette = (style: NebulaStyle): Hsl => {
    const pick = rng();
    const wPink = style.palette.pink;
    const wTeal = style.palette.teal;
    const wBlue = style.palette.blue;
    const baseH = pick < wPink ? 0.93 : pick < wPink + wTeal ? 0.52 : pick < wPink + wTeal + wBlue ? 0.62 : 0.08;
    const h = (baseH + gaussian(rng) * 0.012 + 1) % 1;
    const s = clamp(0.62 + rng() * 0.2, 0.4, 0.92);
    const l = clamp(0.5 + rng() * 0.14, 0.36, 0.68);
    return { h, s, l };
  };

  const emPos = new Float32Array(cfg.points * 3);
  const emCol = new Float32Array(cfg.points * 3);
  const emSize = new Float32Array(cfg.points);
  const emAlpha = new Float32Array(cfg.points);
  let emN = 0;

  const hazePos = new Float32Array(cfg.points * 3);
  const hazeCol = new Float32Array(cfg.points * 3);
  const hazeSize = new Float32Array(cfg.points);
  const hazeAlpha = new Float32Array(cfg.points);
  let hazeN = 0;

  const dustPos = new Float32Array(cfg.points * 3);
  const dustCol = new Float32Array(cfg.points * 3);
  const dustSize = new Float32Array(cfg.points);
  const dustAlpha = new Float32Array(cfg.points);
  let dustN = 0;

  const pointsPerGalaxy = Math.floor(cfg.points / cfg.galaxies);
  const leftovers = cfg.points - pointsPerGalaxy * cfg.galaxies;

  for (let g = 0; g < cfg.galaxies; g++) {
    const count = pointsPerGalaxy + (g === cfg.galaxies - 1 ? leftovers : 0);

    const gx = mode === "split" ? (g - (cfg.galaxies - 1) / 2) * cfg.galaxySpacing : 0;
    const gy = mode === "split" ? (rng() - 0.5) * 18 : 0;
    const gz = mode === "split" ? (rng() - 0.5) * 18 : 0;

    const axisY = new THREE.Vector3(0, 1, 0);
    const centerV = new THREE.Vector3(gx, gy, gz);
    const tmpP = new THREE.Vector3();
    const tmpDir = new THREE.Vector3();

    const styleId: NebulaStyleId = styleMode === "gallery" ? NEBULA_STYLE_ORDER[g % NEBULA_STYLE_ORDER.length] : styleMode;
    const style = NEBULA_STYLES[styleId];
    const fogW = clamp(cfg.fogPointWeight ?? 1.0, 0.15, 2.5);

    const emitBaseSize0 = cfg.points >= 20_000 ? 3.4 : cfg.points >= 5_000 ? 4.8 : 6.4;
    const hazeBaseSize0 = cfg.points >= 20_000 ? 12.0 : cfg.points >= 5_000 ? 13.5 : 15.5;
    const dustBaseSize0 = cfg.points >= 20_000 ? 16.0 : cfg.points >= 5_000 ? 18.0 : 20.0;
    const emitBaseSize = emitBaseSize0 * Math.sqrt(style.emissionMul);
    const hazeBaseSize = hazeBaseSize0 * Math.sqrt(style.hazeMul);
    const dustBaseSize = dustBaseSize0 * Math.sqrt(style.dustMul);

    const placePoint = (x: number, y: number, z: number, dens: number, lane: number, c1: Hsl, c2: Hsl) => {
      const n = 0.5 + 0.5 * fbm(x * 0.03 + 1.7, y * 0.03 + 9.1, z * 0.03 + 4.3);
      const edge = clamp(1 - dens, 0, 1);
      const mix = clamp(0.1 + n * 0.72 + edge * 0.18 + gaussian(rng) * 0.04, 0, 1);

      const edgeShift = edge * 0.06;
      const hue1 = (c1.h + edgeShift + gaussian(rng) * 0.01 + 1) % 1;
      const hue2 = (c2.h - edgeShift * 0.7 + gaussian(rng) * 0.01 + 1) % 1;

      const sat1 = clamp(c1.s - edge * 0.22 + gaussian(rng) * 0.06, 0.1, 0.96);
      const sat2 = clamp(c2.s - edge * 0.18 + gaussian(rng) * 0.06, 0.1, 0.96);
      const lig1 = clamp(c1.l - edge * 0.1 + gaussian(rng) * 0.06, 0.16, 0.86);
      const lig2 = clamp(c2.l - edge * 0.08 + gaussian(rng) * 0.06, 0.16, 0.86);

      const [r1, g1, b1] = hslToRgb(hue1, sat1, lig1);
      const [r2, g2, b2] = hslToRgb(hue2, sat2, lig2);
      const r = r1 * (1 - mix) + r2 * mix;
      const gC = g1 * (1 - mix) + g2 * mix;
      const bC = b1 * (1 - mix) + b2 * mix;

      const laneMask =
        smoothstep(style.laneEdge0, style.laneEdge1, lane) *
        smoothstep(style.laneDens0, style.laneDens1, dens) *
        style.laneStrength;
      const lane01 = clamp(laneMask, 0, 1);

      const laneProb = clamp(style.laneProb * Math.sqrt(fogW), 0, 1);
      if (laneMask > style.laneThreshold && rng() < laneProb) {
        const j = dustN++;
        dustPos[j * 3 + 0] = x;
        dustPos[j * 3 + 1] = y;
        dustPos[j * 3 + 2] = z;
        const dSat = clamp(0.08 + rng() * 0.1, 0.05, 0.22);
        const dLig = clamp(0.1 + rng() * 0.14, 0.06, 0.32);
        const [dr, dg, db] = hslToRgb((hue1 + 0.02) % 1, dSat, dLig);
        const intensity = clamp(0.28 + dens * 0.28 + laneMask * 0.18, 0.15, 0.95);
        dustCol[j * 3 + 0] = dr * intensity;
        dustCol[j * 3 + 1] = dg * intensity;
        dustCol[j * 3 + 2] = db * intensity;
        dustSize[j] = dustBaseSize * (0.75 + rng() * 0.95) * (1.0 + laneMask * 0.25);
        dustAlpha[j] = clamp((0.06 + dens * 0.22 + laneMask * 0.22 + rng() * 0.04) * style.dustMul, 0.03, 0.8);
        return;
      }

      // Choose the layer by weights so we can keep a stable "nebula feel" (dust is not just a leftover).
      const wDust = (0.29 + dens * 0.25 + lane01 * 1.1) * style.dustMul * fogW;
      const wEmit = (0.17 + Math.pow(dens, 1.62) * 1.48) * style.emissionMul * (1.0 - lane01 * 0.45);
      const wHaze = (0.38 + dens * 0.28 + edge * 0.16) * style.hazeMul * fogW;
      const sum = wDust + wEmit + wHaze;
      const pickW = rng() * sum;

      if (pickW < wDust) {
        const j = dustN++;
        dustPos[j * 3 + 0] = x;
        dustPos[j * 3 + 1] = y;
        dustPos[j * 3 + 2] = z;
        const dSat = clamp(0.08 + rng() * 0.1, 0.05, 0.22);
        const dLig = clamp(0.12 + rng() * 0.18, 0.06, 0.36);
        const [dr, dg, db] = hslToRgb((hue1 + 0.02) % 1, dSat, dLig);
        const intensity = clamp(0.18 + dens * 0.22 + lane01 * 0.12 + rng() * 0.08, 0.08, 0.78);
        dustCol[j * 3 + 0] = dr * intensity;
        dustCol[j * 3 + 1] = dg * intensity;
        dustCol[j * 3 + 2] = db * intensity;
        dustSize[j] = dustBaseSize * (0.65 + rng() * 1.05) * (0.72 + dens * 0.6) * (0.92 + lane01 * 0.2);
        dustAlpha[j] = clamp((0.03 + dens * 0.16 + lane01 * 0.06 + rng() * 0.05) * style.dustMul, 0.02, 0.62);
        return;
      }

      if (pickW < wDust + wEmit) {
        const hot = rng() < style.hotProb && dens > 0.55;
        const j = emN++;
        emPos[j * 3 + 0] = x;
        emPos[j * 3 + 1] = y;
        emPos[j * 3 + 2] = z;
        const intensity = clamp((0.08 + dens * 1.75 + (hot ? 1.35 : 0)) * style.emissionMul, 0.0, 4.4);
        emCol[j * 3 + 0] = r * intensity;
        emCol[j * 3 + 1] = gC * intensity;
        emCol[j * 3 + 2] = bC * intensity;
        emSize[j] = emitBaseSize * (0.7 + dens * 1.85) * (hot ? 1.45 : 1.0);
        emAlpha[j] = clamp(0.05 + dens * 0.7 + (hot ? 0.18 : 0), 0.02, 0.98);
        return;
      }

      const j = hazeN++;
      hazePos[j * 3 + 0] = x;
      hazePos[j * 3 + 1] = y;
      hazePos[j * 3 + 2] = z;
      const intensity = clamp((0.06 + dens * 0.62 + lane01 * 0.08 + rng() * 0.1) * style.hazeMul, 0.03, 1.55);
      hazeCol[j * 3 + 0] = r * intensity * 0.92;
      hazeCol[j * 3 + 1] = gC * intensity * 0.92;
      hazeCol[j * 3 + 2] = bC * intensity * 0.92;
      hazeSize[j] = hazeBaseSize * (0.72 + dens * 0.82) * (0.85 + rng() * 0.55);
      hazeAlpha[j] = clamp(0.02 + dens * 0.28 + lane01 * 0.05 + rng() * 0.06, 0.01, 0.6);
      return;

    };

    const c1 = pickPalette(style);
    const c2 = pickPalette(style);

    if (style.generator === "helix" && style.helix) {
      const cBlue: Hsl = { h: (0.59 + gaussian(rng) * 0.015 + 1) % 1, s: clamp(0.7 + rng() * 0.18, 0.4, 0.95), l: clamp(0.52 + rng() * 0.1, 0.32, 0.78) };
      const cGold: Hsl = { h: (0.1 + gaussian(rng) * 0.02 + 1) % 1, s: clamp(0.6 + rng() * 0.22, 0.25, 0.92), l: clamp(0.5 + rng() * 0.12, 0.28, 0.78) };

      const ringPoints = Math.floor(count * style.helix.ringFrac);
      const restPoints = count - ringPoints;
      const corePoints = clamp(Math.floor(restPoints * 0.24), 140, Math.max(140, restPoints));
      const haloPoints = restPoints - corePoints;

      const ox = rng() * 999;
      const oy = rng() * 999 + 37.7;
      const oz = rng() * 999 + 81.3;
      const lx = rng() * 999 + 213.1;
      const ly = rng() * 999 + 417.9;
      const lz = rng() * 999 + 701.4;

      const R = style.helix.R;
      const r = style.helix.r;

      for (let i = 0; i < ringPoints; i++) {
        const entropy = simTopicEntropy01(rng, cfg);
        const s = entropyToSpread01(entropy, cfg);
        const sEff = s * topicInfluence;

        const theta = rng() * Math.PI * 2;
        const phi = rng() * Math.PI * 2;
        const u = Math.pow(rng(), 0.55 + 0.35 * sEff);
        const tube = r * (0.22 + u * 0.95) * (1.0 + 1.1 * sEff);

        const xr = R + tube * Math.cos(phi);
        let x = gx + xr * Math.cos(theta);
        let z = gz + xr * Math.sin(theta);
        let y = gy + tube * Math.sin(phi) * 0.55;

        // Diffuse topics => thicker, fuzzier ring.
        x += gaussian(rng) * r * 0.06 * sEff;
        y += gaussian(rng) * r * 0.03 * sEff;
        z += gaussian(rng) * r * 0.06 * sEff;

        const swirl = ((y - gy) / Math.max(1, r)) * 0.22;
        const cs = Math.cos(swirl);
        const sn = Math.sin(swirl);
        const dx = x - gx;
        const dz = z - gz;
        x = gx + dx * cs - dz * sn;
        z = gz + dx * sn + dz * cs;

        const wf = style.warpFreq * 0.85;
        const wa = style.warpAmp * 0.85;
        x += fbm(x * wf + ox, y * wf + ox, z * wf + ox) * wa;
        y += fbm(x * wf + oy, y * wf + oy, z * wf + oy) * (wa * style.warpYMul * 0.7);
        z += fbm(x * wf + oz, y * wf + oz, z * wf + oz) * wa;

        const radialXZ = Math.sqrt((x - gx) * (x - gx) + (z - gz) * (z - gz));
        const dR = radialXZ - R;
        const dY = (y - gy) * 1.9;
        const ringDist = Math.sqrt(dR * dR + dY * dY);

        let dens = Math.exp(-(ringDist * ringDist) / (2 * Math.pow(r * 0.55, 2)));
        dens *= 0.88 + 0.28 * Math.abs(fbm(theta * 1.3 + ox, phi * 1.6 + oy, ringDist * 0.08 + oz));
        dens = clamp(dens * (1.08 - 0.35 * sEff), 0, 1);

        const lane = Math.abs(fbm(x * style.laneFreq + lx, y * style.laneFreq + ly, z * style.laneFreq + lz));
        placePoint(x, y, z, dens, lane, cBlue, cGold);
      }

      for (let i = 0; i < corePoints; i++) {
        const entropy = simTopicEntropy01(rng, cfg);
        const s = entropyToSpread01(entropy, cfg);
        const sEff = s * topicInfluence;
        const mulXZ = lerp(1.0, 2.0, sEff);
        const mulY = lerp(1.0, 1.7, sEff);

        let x = gx + gaussian(rng) * (r * 0.32) * mulXZ;
        let y = gy + gaussian(rng) * (r * 0.18) * mulY;
        let z = gz + gaussian(rng) * (r * 0.32) * mulXZ;
        const wf = style.warpFreq * 0.9;
        const wa = style.warpAmp * 0.55;
        x += fbm(x * wf + ox, y * wf + ox, z * wf + ox) * wa;
        y += fbm(x * wf + oy, y * wf + oy, z * wf + oy) * (wa * style.warpYMul * 0.6);
        z += fbm(x * wf + oz, y * wf + oz, z * wf + oz) * wa;

        const r2 = (x - gx) * (x - gx) + (y - gy) * (y - gy) + (z - gz) * (z - gz);
        const radial = Math.exp(-r2 / (2 * Math.pow(r * 0.55, 2)));
        const turb = Math.abs(fbm(x * 0.055 + ox, y * 0.055 + oy, z * 0.055 + oz));
        const dens = clamp(radial * (0.7 + turb * 0.55) * (1.15 - 0.45 * sEff), 0, 1);

        const lane = Math.abs(fbm(x * (style.laneFreq * 0.85) + lx, y * (style.laneFreq * 0.85) + ly, z * (style.laneFreq * 0.85) + lz));
        placePoint(x, y, z, dens, lane * 0.75, cBlue, cGold);
      }

      for (let i = 0; i < haloPoints; i++) {
        const entropy = simTopicEntropy01(rng, cfg);
        const s = entropyToSpread01(entropy, cfg);
        const sEff = s * topicInfluence;
        const spread = (R * 0.85 + r * 1.2) * lerp(0.9, 1.45, sEff);
        let x = gx + gaussian(rng) * spread;
        let y = gy + gaussian(rng) * spread * 0.55;
        let z = gz + gaussian(rng) * spread;

        const wf = style.warpFreq * 0.75;
        const wa = style.warpAmp * 0.65;
        x += fbm(x * wf + ox, y * wf + ox, z * wf + ox) * wa;
        y += fbm(x * wf + oy, y * wf + oy, z * wf + oy) * (wa * style.warpYMul * 0.65);
        z += fbm(x * wf + oz, y * wf + oz, z * wf + oz) * wa;

        const dx = x - gx;
        const dy = y - gy;
        const dz = z - gz;
        const r2 = dx * dx + dy * dy + dz * dz;
        const radial = Math.exp(-r2 / (2 * Math.pow(style.radialSigmaCloud, 2)));
        const turb = Math.abs(fbm(x * 0.03 + ox, y * 0.03 + oy, z * 0.03 + oz));
        const dens = clamp(radial * (0.12 + turb * 0.52) * (1.05 - 0.35 * sEff), 0, 1);
        const lane = Math.abs(fbm(x * style.laneFreq + lx, y * style.laneFreq + ly, z * style.laneFreq + lz));
        placePoint(x, y, z, dens, lane, cBlue, cGold);
      }
      continue;
    }

    // Keep "complexity" subtle: too many filaments quickly turns into a blob.
    const filamentCount = randInt(rng, style.filamentCount.min, style.filamentCount.max) + Math.floor(cfg.clustersPerGalaxy * 0.2);
    const baseCloudProb = clamp(1 - style.filamentFrac, 0, 1);

    const ox = rng() * 999;
    const oy = rng() * 999 + 37.7;
    const oz = rng() * 999 + 81.3;
    const lx = rng() * 999 + 213.1;
    const ly = rng() * 999 + 417.9;
    const lz = rng() * 999 + 701.4;

    // Build a small set of "arms" so filaments are not uniformly isotropic (helps reveal a nebula silhouette).
    const armCount = clamp(randInt(rng, 3, 6) + Math.floor(cfg.clustersPerGalaxy * 0.08), 2, 9);
    const armBase = rng() * Math.PI * 2;
    const swirlSign = rng() < 0.5 ? -1 : 1;
    const arms: { angle: number; yawBias: number }[] = [];
    for (let a = 0; a < armCount; a++) {
      const angle = armBase + (a / armCount) * Math.PI * 2 + gaussian(rng) * 0.22;
      const yawBias = swirlSign * (0.07 + rng() * 0.06) * style.yawMul;
      arms.push({ angle, yawBias });
    }

    // Assign heavy-tailed weights so a few filaments become prominent "ribbons"
    // instead of all filaments blending into one uniform cloud.
    const filaments: { curve: THREE.CatmullRomCurve3; baseR: number; c1: Hsl; c2: Hsl; w: number }[] = [];
    for (let f = 0; f < filamentCount; f++) {
      const steps = randInt(rng, style.filamentSteps.min, style.filamentSteps.max);
      const stepLen = randRange(rng, style.filamentStepLen.min, style.filamentStepLen.max);
      const baseR = randRange(rng, style.filamentBaseR.min, style.filamentBaseR.max);

      const pts: THREE.Vector3[] = [];
      let p = new THREE.Vector3(gx, gy, gz);
      const arm = arms[Math.floor(rng() * arms.length)];
      let dir = new THREE.Vector3(Math.cos(arm.angle), (rng() - 0.5) * style.dirYMul * 0.35, Math.sin(arm.angle)).normalize();

      for (let s = 0; s < steps; s++) {
        const yaw = arm.yawBias + gaussian(rng) * 0.18 * style.yawMul;
        dir.applyAxisAngle(axisY, yaw);
        dir.x += gaussian(rng) * style.dirJitter.x;
        dir.y += gaussian(rng) * style.dirJitter.y;
        dir.z += gaussian(rng) * style.dirJitter.z;
        dir.normalize();

        // Weak spring to the core so filaments curve and form "ribbons".
        tmpDir.copy(p).sub(centerV).normalize().multiplyScalar(-style.centerPull);
        dir.add(tmpDir).normalize();

        // Slight outward acceleration helps filaments "peel off" from the core.
        const stepMul = 0.78 + rng() * 0.52 + (s / Math.max(1, steps - 1)) * 0.22;
        p = p.clone().add(dir.clone().multiplyScalar(stepLen * stepMul));
        pts.push(p);
      }

      const curve = new THREE.CatmullRomCurve3(pts, false, "catmullrom", style.filamentTension);
      const w = 0.06 + 0.94 * Math.pow(rng(), 2.35);
      filaments.push({ curve, baseR, c1: pickPalette(style), c2: pickPalette(style), w });
    }
    const filamentWsum = filaments.reduce((acc, it) => acc + it.w, 0);

    for (let i = 0; i < count; i++) {
      const entropy = simTopicEntropy01(rngEntropy, cfg);
      const s = entropyToSpread01(entropy, cfg);

      // When influence=0, we fully keep the original style distribution.
      // When influence=1, entropy drives whether a point becomes "fog" (cloud) or "knot" (filament).
      const pCloud = lerp(baseCloudProb, s, topicInfluence);

      if (rng() < pCloud) {
        const cloudMul = lerp(1 - 0.4 * topicInfluence, 1 + 1.25 * topicInfluence, s);
        let x = gx + gaussian(rng) * style.cloudSpread * cloudMul;
        let y = gy + gaussian(rng) * style.cloudSpread * style.cloudYMul * cloudMul;
        let z = gz + gaussian(rng) * style.cloudSpread * cloudMul;

        const wf = style.warpFreq * 0.85;
        const wa = style.warpAmp * 0.65;
        x += fbm(x * wf + ox, y * wf + ox, z * wf + ox) * wa;
        y += fbm(x * wf + oy, y * wf + oy, z * wf + oy) * (wa * style.warpYMul);
        z += fbm(x * wf + oz, y * wf + oz, z * wf + oz) * wa;

        const dx = x - gx;
        const dy = (y - gy) * style.cloudYMul;
        const dz = z - gz;
        const radial = Math.exp(-(dx * dx + dy * dy + dz * dz) / (2 * Math.pow(style.radialSigmaCloud, 2)));
        const turb = Math.abs(fbm(x * 0.03 + ox, y * 0.03 + oy, z * 0.03 + oz));
        const dens0 = clamp(Math.pow(radial * (0.2 + turb * 0.72), style.cloudDensPow), 0, 1);
        const dens = clamp(dens0 * (1.12 - 0.44 * topicInfluence * s), 0, 1);

        const lane = Math.abs(fbm(x * style.laneFreq + lx, y * style.laneFreq + ly, z * style.laneFreq + lz));
        placePoint(x, y, z, dens, lane, c1, c2);
      } else {
        let pick = rng() * filamentWsum;
        let f = filaments[0];
        for (let k = 0; k < filaments.length; k++) {
          pick -= filaments[k].w;
          if (pick <= 0) {
            f = filaments[k];
            break;
          }
        }
        // Sample along the whole filament so it reads as a continuous ribbon (not only "tips").
        const t = rng();
        tmpP.copy(f.curve.getPointAt(t));

        const ang = rng() * Math.PI * 2;
        const filMul = lerp(1 - 0.35 * topicInfluence, 1 + 1.9 * topicInfluence, s);
        const rr = Math.abs(gaussian(rng)) * f.baseR * filMul;
        tmpP.x += Math.cos(ang) * rr;
        tmpP.z += Math.sin(ang) * rr;
        tmpP.y += gaussian(rng) * f.baseR * 0.45 * lerp(1 - 0.25 * topicInfluence, 1 + 1.1 * topicInfluence, s);

        const wf = style.warpFreq;
        const wa = style.warpAmp;
        let x = tmpP.x;
        let y = tmpP.y;
        let z = tmpP.z;
        x += fbm(x * wf + ox, y * wf + ox, z * wf + ox) * wa;
        y += fbm(x * wf + oy, y * wf + oy, z * wf + oy) * (wa * style.warpYMul);
        z += fbm(x * wf + oz, y * wf + oz, z * wf + oz) * wa;

        const dx = x - gx;
        const dy = (y - gy) * style.cloudYMul;
        const dz = z - gz;
        const radial = Math.exp(-(dx * dx + dy * dy + dz * dz) / (2 * Math.pow(style.radialSigmaFilament, 2)));
        const turb = Math.abs(fbm(x * 0.03 + ox, y * 0.03 + oy, z * 0.03 + oz));
        const dens0 = clamp(Math.pow(radial * (0.55 + turb * 0.6), style.cloudDensPow), 0, 1);
        const dens = clamp(dens0 * (1.15 - 0.5 * topicInfluence * s), 0, 1);
        const lane = Math.abs(fbm(x * style.laneFreq + lx, y * style.laneFreq + ly, z * style.laneFreq + lz));
        placePoint(x, y, z, dens, lane, f.c1, f.c2);
      }
    }
  }

  return {
    haze: {
      positions: hazePos.subarray(0, hazeN * 3),
      colors: hazeCol.subarray(0, hazeN * 3),
      sizes: hazeSize.subarray(0, hazeN),
      alphas: hazeAlpha.subarray(0, hazeN),
      count: hazeN,
    },
    emission: {
      positions: emPos.subarray(0, emN * 3),
      colors: emCol.subarray(0, emN * 3),
      sizes: emSize.subarray(0, emN),
      alphas: emAlpha.subarray(0, emN),
      count: emN,
    },
    dust: {
      positions: dustPos.subarray(0, dustN * 3),
      colors: dustCol.subarray(0, dustN * 3),
      sizes: dustSize.subarray(0, dustN),
      alphas: dustAlpha.subarray(0, dustN),
      count: dustN,
    },
  };
}

export async function buildNebulaLayersAsync(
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
  >,
  mode: GalaxyMode,
  styleMode: NebulaStyleMode,
  seed = 7,
  coop?: CooperativeBuildOptions
): Promise<NebulaLayersOut | null> {
  const rng = randMulberry32(seed);
  // Keep entropy simulation RNG separate so adding/removing the feature does not
  // perturb the base (style-driven) geometry randomness when influence=0.
  const rngEntropy = randMulberry32((seed ^ 0x9e3779b9) >>> 0);
  const noise = new ImprovedNoise();
  const topicInfluence = clamp(cfg.topicEntropyInfluence, 0, 1);

  const chunkMs = clamp(Math.floor(coop?.chunkMs ?? 0), 0, 50);
  const shouldCancel = coop?.shouldCancel;
  let sliceT0 = nowMs();

  const maybeYield = async (force = false) => {
    if (shouldCancel?.()) return true;
    if (chunkMs <= 0) return false;
    const now = nowMs();
    if (!force && now - sliceT0 < chunkMs) return false;
    await sleep0();
    sliceT0 = nowMs();
    return Boolean(shouldCancel?.());
  };

  const fbm = (x: number, y: number, z: number) => {
    let sum = 0;
    let amp = 0.5;
    let freq = 1.0;
    for (let o = 0; o < 4; o++) {
      sum += amp * noise.noise(x * freq, y * freq, z * freq);
      freq *= 2.0;
      amp *= 0.5;
    }
    return sum; // ~[-1,1]
  };

  const pickPalette = (style: NebulaStyle): Hsl => {
    const pick = rng();
    const wPink = style.palette.pink;
    const wTeal = style.palette.teal;
    const wBlue = style.palette.blue;
    const baseH = pick < wPink ? 0.93 : pick < wPink + wTeal ? 0.52 : pick < wPink + wTeal + wBlue ? 0.62 : 0.08;
    const h = (baseH + gaussian(rng) * 0.012 + 1) % 1;
    const s = clamp(0.62 + rng() * 0.2, 0.4, 0.92);
    const l = clamp(0.5 + rng() * 0.14, 0.36, 0.68);
    return { h, s, l };
  };

  const emPos = new Float32Array(cfg.points * 3);
  const emCol = new Float32Array(cfg.points * 3);
  const emSize = new Float32Array(cfg.points);
  const emAlpha = new Float32Array(cfg.points);
  let emN = 0;

  const hazePos = new Float32Array(cfg.points * 3);
  const hazeCol = new Float32Array(cfg.points * 3);
  const hazeSize = new Float32Array(cfg.points);
  const hazeAlpha = new Float32Array(cfg.points);
  let hazeN = 0;

  const dustPos = new Float32Array(cfg.points * 3);
  const dustCol = new Float32Array(cfg.points * 3);
  const dustSize = new Float32Array(cfg.points);
  const dustAlpha = new Float32Array(cfg.points);
  let dustN = 0;

  const pointsPerGalaxy = Math.floor(cfg.points / cfg.galaxies);
  const leftovers = cfg.points - pointsPerGalaxy * cfg.galaxies;

  for (let g = 0; g < cfg.galaxies; g++) {
    if (await maybeYield(true)) return null;
    const count = pointsPerGalaxy + (g === cfg.galaxies - 1 ? leftovers : 0);

    const gx = mode === "split" ? (g - (cfg.galaxies - 1) / 2) * cfg.galaxySpacing : 0;
    const gy = mode === "split" ? (rng() - 0.5) * 18 : 0;
    const gz = mode === "split" ? (rng() - 0.5) * 18 : 0;

    const axisY = new THREE.Vector3(0, 1, 0);
    const centerV = new THREE.Vector3(gx, gy, gz);
    const tmpP = new THREE.Vector3();
    const tmpDir = new THREE.Vector3();

    const styleId: NebulaStyleId = styleMode === "gallery" ? NEBULA_STYLE_ORDER[g % NEBULA_STYLE_ORDER.length] : styleMode;
    const style = NEBULA_STYLES[styleId];
    const fogW = clamp(cfg.fogPointWeight ?? 1.0, 0.15, 2.5);

    const emitBaseSize0 = cfg.points >= 20_000 ? 3.4 : cfg.points >= 5_000 ? 4.8 : 6.4;
    const hazeBaseSize0 = cfg.points >= 20_000 ? 12.0 : cfg.points >= 5_000 ? 13.5 : 15.5;
    const dustBaseSize0 = cfg.points >= 20_000 ? 16.0 : cfg.points >= 5_000 ? 18.0 : 20.0;
    const emitBaseSize = emitBaseSize0 * Math.sqrt(style.emissionMul);
    const hazeBaseSize = hazeBaseSize0 * Math.sqrt(style.hazeMul);
    const dustBaseSize = dustBaseSize0 * Math.sqrt(style.dustMul);

    const placePoint = (x: number, y: number, z: number, dens: number, lane: number, c1: Hsl, c2: Hsl) => {
      const n = 0.5 + 0.5 * fbm(x * 0.03 + 1.7, y * 0.03 + 9.1, z * 0.03 + 4.3);
      const edge = clamp(1 - dens, 0, 1);
      const mix = clamp(0.1 + n * 0.72 + edge * 0.18 + gaussian(rng) * 0.04, 0, 1);

      const edgeShift = edge * 0.06;
      const hue1 = (c1.h + edgeShift + gaussian(rng) * 0.01 + 1) % 1;
      const hue2 = (c2.h - edgeShift * 0.7 + gaussian(rng) * 0.01 + 1) % 1;

      const sat1 = clamp(c1.s - edge * 0.22 + gaussian(rng) * 0.06, 0.1, 0.96);
      const sat2 = clamp(c2.s - edge * 0.18 + gaussian(rng) * 0.06, 0.1, 0.96);
      const lig1 = clamp(c1.l - edge * 0.1 + gaussian(rng) * 0.06, 0.16, 0.86);
      const lig2 = clamp(c2.l - edge * 0.08 + gaussian(rng) * 0.06, 0.16, 0.86);

      const [r1, g1, b1] = hslToRgb(hue1, sat1, lig1);
      const [r2, g2, b2] = hslToRgb(hue2, sat2, lig2);
      const r = r1 * (1 - mix) + r2 * mix;
      const gC = g1 * (1 - mix) + g2 * mix;
      const bC = b1 * (1 - mix) + b2 * mix;

      const laneMask =
        smoothstep(style.laneEdge0, style.laneEdge1, lane) *
        smoothstep(style.laneDens0, style.laneDens1, dens) *
        style.laneStrength;
      const lane01 = clamp(laneMask, 0, 1);

      const laneProb = clamp(style.laneProb * Math.sqrt(fogW), 0, 1);
      if (laneMask > style.laneThreshold && rng() < laneProb) {
        const j = dustN++;
        dustPos[j * 3 + 0] = x;
        dustPos[j * 3 + 1] = y;
        dustPos[j * 3 + 2] = z;
        const dSat = clamp(0.08 + rng() * 0.1, 0.05, 0.22);
        const dLig = clamp(0.1 + rng() * 0.14, 0.06, 0.32);
        const [dr, dg, db] = hslToRgb((hue1 + 0.02) % 1, dSat, dLig);
        const intensity = clamp(0.28 + dens * 0.28 + laneMask * 0.18, 0.15, 0.95);
        dustCol[j * 3 + 0] = dr * intensity;
        dustCol[j * 3 + 1] = dg * intensity;
        dustCol[j * 3 + 2] = db * intensity;
        dustSize[j] = dustBaseSize * (0.75 + rng() * 0.95) * (1.0 + laneMask * 0.25);
        dustAlpha[j] = clamp((0.06 + dens * 0.22 + laneMask * 0.22 + rng() * 0.04) * style.dustMul, 0.03, 0.8);
        return;
      }

      const wDust = (0.29 + dens * 0.25 + lane01 * 1.1) * style.dustMul * fogW;
      const wEmit = (0.17 + Math.pow(dens, 1.62) * 1.48) * style.emissionMul * (1.0 - lane01 * 0.45);
      const wHaze = (0.38 + dens * 0.28 + edge * 0.16) * style.hazeMul * fogW;
      const sum = wDust + wEmit + wHaze;
      const pickW = rng() * sum;

      if (pickW < wDust) {
        const j = dustN++;
        dustPos[j * 3 + 0] = x;
        dustPos[j * 3 + 1] = y;
        dustPos[j * 3 + 2] = z;
        const dSat = clamp(0.08 + rng() * 0.1, 0.05, 0.22);
        const dLig = clamp(0.12 + rng() * 0.18, 0.06, 0.36);
        const [dr, dg, db] = hslToRgb((hue1 + 0.02) % 1, dSat, dLig);
        const intensity = clamp(0.18 + dens * 0.22 + lane01 * 0.12 + rng() * 0.08, 0.08, 0.78);
        dustCol[j * 3 + 0] = dr * intensity;
        dustCol[j * 3 + 1] = dg * intensity;
        dustCol[j * 3 + 2] = db * intensity;
        dustSize[j] = dustBaseSize * (0.65 + rng() * 1.05) * (0.72 + dens * 0.6) * (0.92 + lane01 * 0.2);
        dustAlpha[j] = clamp((0.03 + dens * 0.16 + lane01 * 0.06 + rng() * 0.05) * style.dustMul, 0.02, 0.62);
        return;
      }

      if (pickW < wDust + wEmit) {
        const hot = rng() < style.hotProb && dens > 0.55;
        const j = emN++;
        emPos[j * 3 + 0] = x;
        emPos[j * 3 + 1] = y;
        emPos[j * 3 + 2] = z;
        const intensity = clamp((0.08 + dens * 1.75 + (hot ? 1.35 : 0)) * style.emissionMul, 0.0, 4.4);
        emCol[j * 3 + 0] = r * intensity;
        emCol[j * 3 + 1] = gC * intensity;
        emCol[j * 3 + 2] = bC * intensity;
        emSize[j] = emitBaseSize * (0.7 + dens * 1.85) * (hot ? 1.45 : 1.0);
        emAlpha[j] = clamp(0.05 + dens * 0.7 + (hot ? 0.18 : 0), 0.02, 0.98);
        return;
      }

      const j = hazeN++;
      hazePos[j * 3 + 0] = x;
      hazePos[j * 3 + 1] = y;
      hazePos[j * 3 + 2] = z;
      const intensity = clamp((0.06 + dens * 0.62 + lane01 * 0.08 + rng() * 0.1) * style.hazeMul, 0.03, 1.55);
      hazeCol[j * 3 + 0] = r * intensity * 0.92;
      hazeCol[j * 3 + 1] = gC * intensity * 0.92;
      hazeCol[j * 3 + 2] = bC * intensity * 0.92;
      hazeSize[j] = hazeBaseSize * (0.72 + dens * 0.82) * (0.85 + rng() * 0.55);
      hazeAlpha[j] = clamp(0.02 + dens * 0.28 + lane01 * 0.05 + rng() * 0.06, 0.01, 0.6);
      return;
    };

    const c1 = pickPalette(style);
    const c2 = pickPalette(style);

    if (style.generator === "helix" && style.helix) {
      const cBlue: Hsl = {
        h: (0.59 + gaussian(rng) * 0.015 + 1) % 1,
        s: clamp(0.7 + rng() * 0.18, 0.4, 0.95),
        l: clamp(0.52 + rng() * 0.1, 0.32, 0.78),
      };
      const cGold: Hsl = {
        h: (0.1 + gaussian(rng) * 0.02 + 1) % 1,
        s: clamp(0.6 + rng() * 0.22, 0.25, 0.92),
        l: clamp(0.5 + rng() * 0.12, 0.28, 0.78),
      };

      const ringPoints = Math.floor(count * style.helix.ringFrac);
      const restPoints = count - ringPoints;
      const corePoints = clamp(Math.floor(restPoints * 0.24), 140, Math.max(140, restPoints));
      const haloPoints = restPoints - corePoints;

      const ox = rng() * 999;
      const oy = rng() * 999 + 37.7;
      const oz = rng() * 999 + 81.3;
      const lx = rng() * 999 + 213.1;
      const ly = rng() * 999 + 417.9;
      const lz = rng() * 999 + 701.4;

      const R = style.helix.R;
      const r = style.helix.r;

      for (let i = 0; i < ringPoints; i++) {
        if ((i & 255) === 0 && (await maybeYield())) return null;
        const entropy = simTopicEntropy01(rng, cfg);
        const s = entropyToSpread01(entropy, cfg);
        const sEff = s * topicInfluence;

        const theta = rng() * Math.PI * 2;
        const phi = rng() * Math.PI * 2;
        const u = Math.pow(rng(), 0.55 + 0.35 * sEff);
        const tube = r * (0.22 + u * 0.95) * (1.0 + 1.1 * sEff);

        const xr = R + tube * Math.cos(phi);
        let x = gx + xr * Math.cos(theta);
        let z = gz + xr * Math.sin(theta);
        let y = gy + tube * Math.sin(phi) * 0.55;

        // Diffuse topics => thicker, fuzzier ring.
        x += gaussian(rng) * r * 0.06 * sEff;
        y += gaussian(rng) * r * 0.03 * sEff;
        z += gaussian(rng) * r * 0.06 * sEff;

        const swirl = ((y - gy) / Math.max(1, r)) * 0.22;
        const cs = Math.cos(swirl);
        const sn = Math.sin(swirl);
        const dx = x - gx;
        const dz = z - gz;
        x = gx + dx * cs - dz * sn;
        z = gz + dx * sn + dz * cs;

        const wf = style.warpFreq * 0.85;
        const wa = style.warpAmp * 0.85;
        x += fbm(x * wf + ox, y * wf + ox, z * wf + ox) * wa;
        y += fbm(x * wf + oy, y * wf + oy, z * wf + oy) * (wa * style.warpYMul * 0.7);
        z += fbm(x * wf + oz, y * wf + oz, z * wf + oz) * wa;

        const radialXZ = Math.sqrt((x - gx) * (x - gx) + (z - gz) * (z - gz));
        const dR = radialXZ - R;
        const dY = (y - gy) * 1.9;
        const ringDist = Math.sqrt(dR * dR + dY * dY);

        let dens = Math.exp(-(ringDist * ringDist) / (2 * Math.pow(r * 0.55, 2)));
        dens *= 0.88 + 0.28 * Math.abs(fbm(theta * 1.3 + ox, phi * 1.6 + oy, ringDist * 0.08 + oz));
        dens = clamp(dens * (1.08 - 0.35 * sEff), 0, 1);

        const lane = Math.abs(fbm(x * style.laneFreq + lx, y * style.laneFreq + ly, z * style.laneFreq + lz));
        placePoint(x, y, z, dens, lane, cBlue, cGold);
      }

      for (let i = 0; i < corePoints; i++) {
        if ((i & 255) === 0 && (await maybeYield())) return null;
        const entropy = simTopicEntropy01(rng, cfg);
        const s = entropyToSpread01(entropy, cfg);
        const sEff = s * topicInfluence;
        const mulXZ = lerp(1.0, 2.0, sEff);
        const mulY = lerp(1.0, 1.7, sEff);

        let x = gx + gaussian(rng) * (r * 0.32) * mulXZ;
        let y = gy + gaussian(rng) * (r * 0.18) * mulY;
        let z = gz + gaussian(rng) * (r * 0.32) * mulXZ;
        const wf = style.warpFreq * 0.9;
        const wa = style.warpAmp * 0.55;
        x += fbm(x * wf + ox, y * wf + ox, z * wf + ox) * wa;
        y += fbm(x * wf + oy, y * wf + oy, z * wf + oy) * (wa * style.warpYMul * 0.6);
        z += fbm(x * wf + oz, y * wf + oz, z * wf + oz) * wa;

        const r2 = (x - gx) * (x - gx) + (y - gy) * (y - gy) + (z - gz) * (z - gz);
        const radial = Math.exp(-r2 / (2 * Math.pow(r * 0.55, 2)));
        const turb = Math.abs(fbm(x * 0.055 + ox, y * 0.055 + oy, z * 0.055 + oz));
        const dens = clamp(radial * (0.7 + turb * 0.55) * (1.15 - 0.45 * sEff), 0, 1);

        const lane = Math.abs(
          fbm(x * (style.laneFreq * 0.85) + lx, y * (style.laneFreq * 0.85) + ly, z * (style.laneFreq * 0.85) + lz)
        );
        placePoint(x, y, z, dens, lane * 0.75, cBlue, cGold);
      }

      for (let i = 0; i < haloPoints; i++) {
        if ((i & 255) === 0 && (await maybeYield())) return null;
        const entropy = simTopicEntropy01(rng, cfg);
        const s = entropyToSpread01(entropy, cfg);
        const sEff = s * topicInfluence;
        const spread = (R * 0.85 + r * 1.2) * lerp(0.9, 1.45, sEff);
        let x = gx + gaussian(rng) * spread;
        let y = gy + gaussian(rng) * spread * 0.55;
        let z = gz + gaussian(rng) * spread;

        const wf = style.warpFreq * 0.75;
        const wa = style.warpAmp * 0.65;
        x += fbm(x * wf + ox, y * wf + ox, z * wf + ox) * wa;
        y += fbm(x * wf + oy, y * wf + oy, z * wf + oy) * (wa * style.warpYMul * 0.65);
        z += fbm(x * wf + oz, y * wf + oz, z * wf + oz) * wa;

        const dx = x - gx;
        const dy = y - gy;
        const dz = z - gz;
        const r2 = dx * dx + dy * dy + dz * dz;
        const radial = Math.exp(-r2 / (2 * Math.pow(style.radialSigmaCloud, 2)));
        const turb = Math.abs(fbm(x * 0.03 + ox, y * 0.03 + oy, z * 0.03 + oz));
        const dens = clamp(radial * (0.12 + turb * 0.52) * (1.05 - 0.35 * sEff), 0, 1);
        const lane = Math.abs(fbm(x * style.laneFreq + lx, y * style.laneFreq + ly, z * style.laneFreq + lz));
        placePoint(x, y, z, dens, lane, cBlue, cGold);
      }
      continue;
    }

    // Keep "complexity" subtle: too many filaments quickly turns into a blob.
    const filamentCount = randInt(rng, style.filamentCount.min, style.filamentCount.max) + Math.floor(cfg.clustersPerGalaxy * 0.2);
    const baseCloudProb = clamp(1 - style.filamentFrac, 0, 1);

    const ox = rng() * 999;
    const oy = rng() * 999 + 37.7;
    const oz = rng() * 999 + 81.3;
    const lx = rng() * 999 + 213.1;
    const ly = rng() * 999 + 417.9;
    const lz = rng() * 999 + 701.4;

    // Build a small set of "arms" so filaments are not uniformly isotropic (helps reveal a nebula silhouette).
    const armCount = clamp(randInt(rng, 3, 6) + Math.floor(cfg.clustersPerGalaxy * 0.08), 2, 9);
    const armBase = rng() * Math.PI * 2;
    const swirlSign = rng() < 0.5 ? -1 : 1;
    const arms: { angle: number; yawBias: number }[] = [];
    for (let a = 0; a < armCount; a++) {
      const angle = armBase + (a / armCount) * Math.PI * 2 + gaussian(rng) * 0.22;
      const yawBias = swirlSign * (0.07 + rng() * 0.06) * style.yawMul;
      arms.push({ angle, yawBias });
    }

    // Assign heavy-tailed weights so a few filaments become prominent "ribbons"
    // instead of all filaments blending into one uniform cloud.
    const filaments: { curve: THREE.CatmullRomCurve3; baseR: number; c1: Hsl; c2: Hsl; w: number }[] = [];

    for (let fi = 0; fi < filamentCount; fi++) {
      if ((fi & 15) === 0 && (await maybeYield())) return null;
      const steps = randInt(rng, style.filamentSteps.min, style.filamentSteps.max);
      const stepLen = randRange(rng, style.filamentStepLen.min, style.filamentStepLen.max);
      const baseR = randRange(rng, style.filamentBaseR.min, style.filamentBaseR.max);

      const pts: THREE.Vector3[] = [];
      let p = new THREE.Vector3(gx, gy, gz);
      const arm = arms[Math.floor(rng() * arms.length)];
      let dir = new THREE.Vector3(Math.cos(arm.angle), (rng() - 0.5) * style.dirYMul * 0.35, Math.sin(arm.angle)).normalize();

      for (let s = 0; s < steps; s++) {
        if ((s & 7) === 0 && (await maybeYield())) return null;
        const yaw = arm.yawBias + gaussian(rng) * 0.18 * style.yawMul;
        dir.applyAxisAngle(axisY, yaw);
        dir.x += gaussian(rng) * style.dirJitter.x;
        dir.y += gaussian(rng) * style.dirJitter.y;
        dir.z += gaussian(rng) * style.dirJitter.z;
        dir.normalize();

        // Weak spring to the core so filaments curve and form "ribbons".
        tmpDir.copy(p).sub(centerV).normalize().multiplyScalar(-style.centerPull);
        dir.add(tmpDir).normalize();

        // Slight outward acceleration helps filaments "peel off" from the core.
        const stepMul = 0.78 + rng() * 0.52 + (s / Math.max(1, steps - 1)) * 0.22;
        p = p.clone().add(dir.clone().multiplyScalar(stepLen * stepMul));
        pts.push(p);
      }

      const curve = new THREE.CatmullRomCurve3(pts, false, "catmullrom", style.filamentTension);
      const w = 0.06 + 0.94 * Math.pow(rng(), 2.35);
      filaments.push({ curve, baseR, c1: pickPalette(style), c2: pickPalette(style), w });
    }
    const filamentWsum = filaments.reduce((acc, it) => acc + it.w, 0);

    for (let i = 0; i < count; i++) {
      if ((i & 255) === 0 && (await maybeYield())) return null;
      const entropy = simTopicEntropy01(rngEntropy, cfg);
      const s = entropyToSpread01(entropy, cfg);

      // When influence=0, we fully keep the original style distribution.
      // When influence=1, entropy drives whether a point becomes "fog" (cloud) or "knot" (filament).
      const pCloud = lerp(baseCloudProb, s, topicInfluence);

      if (rng() < pCloud) {
        const cloudMul = lerp(1 - 0.4 * topicInfluence, 1 + 1.25 * topicInfluence, s);
        let x = gx + gaussian(rng) * style.cloudSpread * cloudMul;
        let y = gy + gaussian(rng) * style.cloudSpread * style.cloudYMul * cloudMul;
        let z = gz + gaussian(rng) * style.cloudSpread * cloudMul;

        const wf = style.warpFreq * 0.85;
        const wa = style.warpAmp * 0.65;
        x += fbm(x * wf + ox, y * wf + ox, z * wf + ox) * wa;
        y += fbm(x * wf + oy, y * wf + oy, z * wf + oy) * (wa * style.warpYMul);
        z += fbm(x * wf + oz, y * wf + oz, z * wf + oz) * wa;

        const dx = x - gx;
        const dy = (y - gy) * style.cloudYMul;
        const dz = z - gz;
        const radial = Math.exp(-(dx * dx + dy * dy + dz * dz) / (2 * Math.pow(style.radialSigmaCloud, 2)));
        const turb = Math.abs(fbm(x * 0.03 + ox, y * 0.03 + oy, z * 0.03 + oz));
        const dens0 = clamp(Math.pow(radial * (0.2 + turb * 0.72), style.cloudDensPow), 0, 1);
        const dens = clamp(dens0 * (1.12 - 0.44 * topicInfluence * s), 0, 1);

        const lane = Math.abs(fbm(x * style.laneFreq + lx, y * style.laneFreq + ly, z * style.laneFreq + lz));
        placePoint(x, y, z, dens, lane, c1, c2);
      } else {
        let pick = rng() * filamentWsum;
        let f = filaments[0];
        for (let k = 0; k < filaments.length; k++) {
          pick -= filaments[k].w;
          if (pick <= 0) {
            f = filaments[k];
            break;
          }
        }
        // Sample along the whole filament so it reads as a continuous ribbon (not only "tips").
        const t = rng();
        tmpP.copy(f.curve.getPointAt(t));

        const ang = rng() * Math.PI * 2;
        const filMul = lerp(1 - 0.35 * topicInfluence, 1 + 1.9 * topicInfluence, s);
        const rr = Math.abs(gaussian(rng)) * f.baseR * filMul;
        tmpP.x += Math.cos(ang) * rr;
        tmpP.z += Math.sin(ang) * rr;
        tmpP.y += gaussian(rng) * f.baseR * 0.45 * lerp(1 - 0.25 * topicInfluence, 1 + 1.1 * topicInfluence, s);

        const wf = style.warpFreq;
        const wa = style.warpAmp;
        let x = tmpP.x;
        let y = tmpP.y;
        let z = tmpP.z;
        x += fbm(x * wf + ox, y * wf + ox, z * wf + ox) * wa;
        y += fbm(x * wf + oy, y * wf + oy, z * wf + oy) * (wa * style.warpYMul);
        z += fbm(x * wf + oz, y * wf + oz, z * wf + oz) * wa;

        const dx = x - gx;
        const dy = (y - gy) * style.cloudYMul;
        const dz = z - gz;
        const radial = Math.exp(-(dx * dx + dy * dy + dz * dz) / (2 * Math.pow(style.radialSigmaFilament, 2)));
        const turb = Math.abs(fbm(x * 0.03 + ox, y * 0.03 + oy, z * 0.03 + oz));
        const dens0 = clamp(Math.pow(radial * (0.55 + turb * 0.6), style.cloudDensPow), 0, 1);
        const dens = clamp(dens0 * (1.15 - 0.5 * topicInfluence * s), 0, 1);
        const lane = Math.abs(fbm(x * style.laneFreq + lx, y * style.laneFreq + ly, z * style.laneFreq + lz));
        placePoint(x, y, z, dens, lane, f.c1, f.c2);
      }
    }
  }

  return {
    haze: {
      positions: hazePos.subarray(0, hazeN * 3),
      colors: hazeCol.subarray(0, hazeN * 3),
      sizes: hazeSize.subarray(0, hazeN),
      alphas: hazeAlpha.subarray(0, hazeN),
      count: hazeN,
    },
    emission: {
      positions: emPos.subarray(0, emN * 3),
      colors: emCol.subarray(0, emN * 3),
      sizes: emSize.subarray(0, emN),
      alphas: emAlpha.subarray(0, emN),
      count: emN,
    },
    dust: {
      positions: dustPos.subarray(0, dustN * 3),
      colors: dustCol.subarray(0, dustN * 3),
      sizes: dustSize.subarray(0, dustN),
      alphas: dustAlpha.subarray(0, dustN),
      count: dustN,
    },
  };
}

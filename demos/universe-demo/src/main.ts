// Universe demo (V2): reuse `packages/universe-engine` + keep the same interactive controls.

import "./style.css";

import {
  createUniverseEngine,
  type NebulaStyleMode,
  type UniverseEngine,
  type UniverseEngineConfig,
} from "../../../packages/universe-engine/src";

function clamp(n: number, a: number, b: number) {
  return Math.max(a, Math.min(b, n));
}

function numParam(name: string, fallback: number, min: number, max: number) {
  const raw = new URLSearchParams(window.location.search).get(name);
  if (!raw) return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v)) return fallback;
  return clamp(Math.floor(v), min, max);
}

function floatParam(name: string, fallback: number, min: number, max: number) {
  const raw = new URLSearchParams(window.location.search).get(name);
  if (!raw) return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v)) return fallback;
  return clamp(v, min, max);
}

function boolParam(name: string, fallback: boolean) {
  const raw = new URLSearchParams(window.location.search).get(name);
  if (!raw) return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return fallback;
}

function enumParam<const T extends readonly string[]>(name: string, fallback: T[number], allowed: T) {
  const raw = new URLSearchParams(window.location.search).get(name);
  if (!raw) return fallback;
  const v = raw.trim().toLowerCase();
  return (allowed as readonly string[]).includes(v) ? (v as T[number]) : fallback;
}

const STYLE_ORDER: Exclude<NebulaStyleMode, "gallery">[] = [
  "classic",
  "orion",
  "pillars",
  "rosette",
  "trifid",
  "carina",
  "crab",
  "helix",
  "veil",
];
const STYLE_PARAM = ["classic", "orion", "pillars", "rosette", "trifid", "carina", "crab", "helix", "veil", "gallery"] as const;
const CONTROLS_PARAM = ["orbit", "trackball", "trackball_upright"] as const;
const FOG_COMPOSITE_PARAM = ["add", "screen", "premult"] as const;

function mountHud() {
  const hud = document.createElement("div");
  hud.className = "hud";
  hud.innerHTML = `
    <div><strong>Universe Demo</strong> <span class="muted">| 3D 点云 + Bloom + Orbit</span></div>
    <div style="margin-top:6px">
      <span class="kbd">1-9</span> 星云风格 &nbsp; <span class="kbd">G</span> 画廊 &nbsp; <span class="kbd">P</span> 参数 &nbsp;
      <span class="kbd">D</span> DRS &nbsp; <span class="kbd">B</span> Bloom &nbsp; <span class="kbd">M</span> Mix/Split &nbsp; <span class="kbd">R</span> AutoRotate &nbsp; <span class="kbd">0</span> Reset
    </div>
    <div class="muted" style="margin-top:6px">
      1 经典 · 2 猎户座 · 3 创生之柱 · 4 玫瑰 · 5 三裂 · 6 船底 · 7 蟹状 · 8 螺旋 · 9 面纱
    </div>
    <div id="hud-stats" style="margin-top:6px"></div>
  `;
  document.body.appendChild(hud);
  const statsEl = hud.querySelector("#hud-stats") as HTMLDivElement | null;
  if (!statsEl) throw new Error("hud stats missing");
  return { hud, statsEl };
}

function main() {
  const root = document.getElementById("app");
  if (!root) throw new Error("#app missing");

  const { statsEl } = mountHud();

  const initialStyle: NebulaStyleMode = enumParam("style", "classic", STYLE_PARAM);

  const initCfg: Partial<UniverseEngineConfig> = {
    points: numParam("points", 20_000, 200, 200_000),
    stars: numParam("stars", 120_000, 2_000, 300_000),
    // Default to a single nebula so the demo matches the "classic filament" look.
    galaxies: numParam("galaxies", 1, 1, 20),
    clustersPerGalaxy: numParam("clusters", 12, 2, 60),
    galaxySpacing: numParam("spacing", 90, 20, 1_200),
    controlsMode: enumParam("controls", "orbit", CONTROLS_PARAM),
    style: initialStyle,
    exposure: floatParam("exposure", 1.15, 0.2, 2.5),
    bloomStrength: floatParam("bloomStrength", 1.05, 0.0, 3.0),
    bloomRadius: floatParam("bloomRadius", 0.3, 0.0, 1.0),
    bloomThreshold: floatParam("bloomThreshold", 0.38, 0.0, 1.0),
    // Key performance knobs.
    maxPixelRatio: floatParam("maxPixelRatio", 1.0, 0.5, 2.5),
    bloomDownsample: floatParam("bloomDownsample", 0.65, 0.25, 1.0),
    hazeResScale: floatParam("hazeResScale", 1.0, 0.25, 1.0),
    dustResScale: floatParam("dustResScale", 1.0, 0.25, 1.0),
    fogPointWeight: floatParam("fogPointWeight", 1.0, 0.15, 2.5),
    hazeSizeMul: floatParam("hazeSizeMul", 1.0, 0.25, 3.0),
    hazeAlphaMul: floatParam("hazeAlphaMul", 1.0, 0.0, 3.0),
    dustSizeMul: floatParam("dustSizeMul", 1.0, 0.25, 3.0),
    dustAlphaMul: floatParam("dustAlphaMul", 1.0, 0.0, 3.0),
    fogAlphaCutoff: floatParam("fogAlphaCutoff", 0.01, 0.0, 0.15),
    fogCompositeMode: enumParam("fogCompositeMode", "add", FOG_COMPOSITE_PARAM),
    fogUpdateEvery: numParam("fogUpdateEvery", 1, 1, 8),
    fogTemporalBlend: floatParam("fogTemporalBlend", 0.0, 0.0, 0.95),
    starBrightness: floatParam("starBrightness", 1.0, 0.05, 2.0),
    starAlpha: floatParam("starAlpha", 1.0, 0.05, 2.0),
    starBandMix: floatParam("starBandMix", 0.65, 0.0, 1.0),
    starBandThickness: floatParam("starBandThickness", 0.18, 0.02, 0.8),
  };

  const canvas = document.createElement("canvas");
  root.appendChild(canvas);

  const engine: UniverseEngine = createUniverseEngine({
    canvas,
    width: window.innerWidth,
    height: window.innerHeight,
    config: initCfg,
  });

  const initialState = engine.getConfig();
  let lastSingleStyle: Exclude<NebulaStyleMode, "gallery"> = initialState.style === "gallery" ? "classic" : initialState.style;
  let bloomRestore = initialState.bloomStrength;

  // Dynamic Resolution Scaling (DRS): continuously adjusts maxPixelRatio / bloomDownsample
  // to keep interaction smooth (a mature, common approach for GPU-bound postprocessing scenes).
  let drsEnabled = boolParam("drs", true);
  // We keep the FPS within a range: during interaction we prefer staying closer to drsFpsMax,
  // while idle we allow dropping to drsFpsMin (per your 55~60 preference).
  let drsFpsMax = floatParam("drsFpsMax", 60, 30, 120);
  let drsFpsMin = floatParam("drsFpsMin", 55, 10, drsFpsMax);
  // When user is actively interacting, use a stricter threshold to avoid "choppy" feeling.
  let drsFpsSoftMin = floatParam("drsFpsSoftMin", 58, drsFpsMin, drsFpsMax);
  const drsInitFpsMax = drsFpsMax;
  const drsInitFpsMin = drsFpsMin;
  const drsInitFpsSoftMin = drsFpsSoftMin;
  const drsMinDpr = floatParam("drsMinDpr", 0.65, 0.5, 2.5);
  const drsMinBloomDS = floatParam("drsMinBloomDS", 0.35, 0.25, 1.0);
  // Pixel budget guard: cap the drawing buffer total pixels to avoid HiDPI blowing up GPU cost.
  let drsMaxPixels = numParam("drsMaxPixels", 4_000_000, 300_000, 80_000_000);
  // Optional "performance allocation" scale: simulate giving only a portion of GPU budget to the universe renderer.
  // 100 = full budget, 50 = half (useful for A/B comparisons and multi-view integration later).
  let drsBudgetPct = floatParam("budgetPct", 100, 10, 100);
  // User-selected "quality ceilings" (DRS never exceeds these).
  let drsCeilDpr = initialState.maxPixelRatio;
  let drsCeilBloomDS = initialState.bloomDownsample;
  let drsCeilHazeScale = initialState.hazeResScale;
  let drsCeilDustScale = initialState.dustResScale;
  let drsCeilHazeSizeMul = initialState.hazeSizeMul;
  let drsCeilHazeAlphaMul = initialState.hazeAlphaMul;
  let drsCeilDustSizeMul = initialState.dustSizeMul;
  let drsCeilDustAlphaMul = initialState.dustAlphaMul;
  let drsCeilFogCutoff = initialState.fogAlphaCutoff;
  let drsCeilFogEvery = initialState.fogUpdateEvery;
  let drsCeilPoints = initialState.points;
  let drsCeilStars = initialState.stars;
  let drsCeilBloomStrength = initialState.bloomStrength;
  let drsMinFogScale = floatParam("drsMinFogScale", 0.25, 0.25, 1.0);
  const drsMinPoints = numParam("drsMinPoints", 8_000, 200, 200_000);
  const drsMinStars = numParam("drsMinStars", 30_000, 2_000, 300_000);
  const drsMinBloomStrength = floatParam("drsMinBloomStrength", 0.0, 0.0, 3.0);
  const drsMaxFogEvery = numParam("drsMaxFogEvery", 4, 1, 8);
  const drsMaxFogCutoff = floatParam("drsMaxFogCutoff", 0.06, 0.0, 0.15);
  const drsMinFogSizeMul = floatParam("drsMinFogSizeMul", 0.6, 0.25, 3.0);
  const drsMinFogAlphaMul = floatParam("drsMinFogAlphaMul", 0.55, 0.0, 3.0);
  const drsInitMaxPixels = drsMaxPixels;
  const drsInitBudgetPct = drsBudgetPct;
  const drsInitMinFogScale = drsMinFogScale;
  let drsLastTs = 0;
  let drsLowMs = 0;
  let drsHighMs = 0;
  let drsCooldownUntil = 0;

  // User input tracking: DRS "static recover" only happens after interaction stops.
  let lastUserInputAt = performance.now();
  let pointerDown = false;
  const markUserInput = () => {
    lastUserInputAt = performance.now();
  };
  canvas.addEventListener(
    "pointerdown",
    () => {
      pointerDown = true;
      markUserInput();
    },
    { passive: true }
  );
  canvas.addEventListener(
    "pointerup",
    () => {
      pointerDown = false;
      markUserInput();
    },
    { passive: true }
  );
  canvas.addEventListener(
    "pointercancel",
    () => {
      pointerDown = false;
    },
    { passive: true }
  );
  canvas.addEventListener(
    "pointermove",
    () => {
      if (pointerDown) markUserInput();
    },
    { passive: true }
  );
  canvas.addEventListener("wheel", markUserInput, { passive: true });

  // Config panel (runtime tweaks without editing URL).
  const panel = document.createElement("div");
  panel.className = "panel";
  panel.innerHTML = `
    <div class="panel-title">参数</div>
    <div class="panel-grid">
      <label>点数 points
        <input id="cfg-points" type="number" min="200" max="200000" step="100" />
      </label>
      <label>背景星 stars
        <input id="cfg-stars" type="number" min="2000" max="300000" step="1000" />
      </label>
      <label>宇宙数 galaxies
        <input id="cfg-galaxies" type="number" min="1" max="20" step="1" />
      </label>
      <label>间距 spacing
        <input id="cfg-spacing" type="number" min="20" max="1200" step="5" />
      </label>
      <label>复杂度 clusters
        <input id="cfg-clusters" type="number" min="2" max="60" step="1" />
      </label>
      <label>风格 style
        <select id="cfg-style">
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
      <label>视角 controls
        <select id="cfg-controlsMode">
          <option value="orbit">Orbit(触顶)</option>
          <option value="trackball">Trackball(自由)</option>
          <option value="trackball_upright">Trackball(锁水平)</option>
        </select>
      </label>
      <label>DRS maxPixels
        <input id="cfg-drsMaxPixels" type="number" min="300000" max="80000000" step="100000" />
      </label>
      <label>DRS budget%
        <input id="cfg-drsBudgetPct" type="number" min="10" max="100" step="5" />
      </label>
      <label>FPS 档位
        <select id="cfg-fpsPreset">
          <option value="55-60">55~60(推荐)</option>
          <option value="30">30</option>
          <option value="45">45</option>
          <option value="60">60</option>
          <option value="90">90</option>
          <option value="120">120</option>
        </select>
      </label>
      <label>DRS fpsMin
        <input id="cfg-drsFpsMin" type="number" min="10" max="120" step="1" />
      </label>
      <label>DRS fpsSoftMin
        <input id="cfg-drsFpsSoftMin" type="number" min="10" max="120" step="1" />
      </label>
      <label>DRS fpsMax
        <input id="cfg-drsFpsMax" type="number" min="10" max="120" step="1" />
      </label>
      <label>DRS minFogScale
        <input id="cfg-drsMinFogScale" type="number" min="0.25" max="1" step="0.05" />
      </label>
      <label>曝光 exposure
        <input id="cfg-exposure" type="number" min="0.2" max="2.5" step="0.05" />
      </label>
      <label>Bloom 强度
        <input id="cfg-bloomStrength" type="number" min="0" max="3" step="0.05" />
      </label>
      <label>DPR 上限
        <input id="cfg-maxPixelRatio" type="number" min="0.5" max="2.5" step="0.05" />
      </label>
      <label>Bloom 降采样
        <input id="cfg-bloomDownsample" type="number" min="0.25" max="1" step="0.05" />
      </label>
      <label>Haze 分辨率
        <input id="cfg-hazeResScale" type="number" min="0.25" max="1" step="0.05" />
      </label>
      <label>Dust 分辨率
        <input id="cfg-dustResScale" type="number" min="0.25" max="1" step="0.05" />
      </label>
      <label>雾点权重 fogW
        <input id="cfg-fogPointWeight" type="number" min="0.15" max="2.5" step="0.05" />
      </label>
      <label>Haze 大小 x
        <input id="cfg-hazeSizeMul" type="number" min="0.25" max="3" step="0.05" />
      </label>
      <label>Haze 透明 x
        <input id="cfg-hazeAlphaMul" type="number" min="0" max="3" step="0.05" />
      </label>
      <label>Dust 大小 x
        <input id="cfg-dustSizeMul" type="number" min="0.25" max="3" step="0.05" />
      </label>
      <label>Dust 透明 x
        <input id="cfg-dustAlphaMul" type="number" min="0" max="3" step="0.05" />
      </label>
      <label>雾丢弃阈值
        <input id="cfg-fogAlphaCutoff" type="number" min="0" max="0.15" step="0.005" />
      </label>
      <label>雾合成模式
        <select id="cfg-fogCompositeMode">
          <option value="add">Add(发光)</option>
          <option value="screen">Screen(更柔)</option>
          <option value="premult">Premult(遮罩)</option>
        </select>
      </label>
      <label>雾更新间隔N
        <input id="cfg-fogUpdateEvery" type="number" min="1" max="8" step="1" />
      </label>
      <label>雾 EMA blend
        <input id="cfg-fogTemporalBlend" type="number" min="0" max="0.95" step="0.05" />
      </label>
      <label>Bloom 半径
        <input id="cfg-bloomRadius" type="number" min="0" max="1" step="0.01" />
      </label>
      <label>Bloom 阈值
        <input id="cfg-bloomThreshold" type="number" min="0" max="1" step="0.01" />
      </label>
      <label>星亮度 x
        <input id="cfg-starBrightness" type="number" min="0.05" max="2" step="0.05" />
      </label>
      <label>星透明 x
        <input id="cfg-starAlpha" type="number" min="0.05" max="2" step="0.05" />
      </label>
      <label>银河带比例
        <input id="cfg-bandMix" type="number" min="0" max="1" step="0.05" />
      </label>
      <label>银河带厚度
        <input id="cfg-bandThick" type="number" min="0.02" max="0.8" step="0.01" />
      </label>
    </div>
    <div class="panel-actions">
      <button id="cfg-apply" class="btn">应用</button>
      <button id="cfg-calibrate" class="btn btn-secondary">一键校准</button>
      <button id="cfg-reset" class="btn btn-secondary">重置</button>
      <button id="cfg-close" class="btn btn-secondary">关闭</button>
    </div>
    <div class="panel-hint muted">提示：数值改动会触发重建；点数/星数过大可能影响帧率；fogUpdateEvery&gt;1 且 fog EMA blend&gt;0 会启用“隔帧更新 + EMA 平滑”(用于减少更新跳变，避免频闪)；“一键校准”会短时间自动加压以估算设备上限。</div>
  `;
  document.body.appendChild(panel);

  const $ = <T extends HTMLElement>(id: string) => {
    const el = panel.querySelector(`#${id}`) as T | null;
    if (!el) throw new Error(`missing panel element #${id}`);
    return el;
  };
  const inpPoints = $<HTMLInputElement>("cfg-points");
  const inpStars = $<HTMLInputElement>("cfg-stars");
  const inpGalaxies = $<HTMLInputElement>("cfg-galaxies");
  const inpSpacing = $<HTMLInputElement>("cfg-spacing");
  const inpClusters = $<HTMLInputElement>("cfg-clusters");
  const selStyle = $<HTMLSelectElement>("cfg-style");
  const selControlsMode = $<HTMLSelectElement>("cfg-controlsMode");
  const inpDrsMaxPixels = $<HTMLInputElement>("cfg-drsMaxPixels");
  const inpDrsBudgetPct = $<HTMLInputElement>("cfg-drsBudgetPct");
  const selFpsPreset = $<HTMLSelectElement>("cfg-fpsPreset");
  const inpDrsFpsMin = $<HTMLInputElement>("cfg-drsFpsMin");
  const inpDrsFpsSoftMin = $<HTMLInputElement>("cfg-drsFpsSoftMin");
  const inpDrsFpsMax = $<HTMLInputElement>("cfg-drsFpsMax");
  const inpDrsMinFogScale = $<HTMLInputElement>("cfg-drsMinFogScale");
  const inpExposure = $<HTMLInputElement>("cfg-exposure");
  const inpBloomStrength = $<HTMLInputElement>("cfg-bloomStrength");
  const inpMaxPixelRatio = $<HTMLInputElement>("cfg-maxPixelRatio");
  const inpBloomDownsample = $<HTMLInputElement>("cfg-bloomDownsample");
  const inpHazeResScale = $<HTMLInputElement>("cfg-hazeResScale");
  const inpDustResScale = $<HTMLInputElement>("cfg-dustResScale");
  const inpFogPointWeight = $<HTMLInputElement>("cfg-fogPointWeight");
  const inpHazeSizeMul = $<HTMLInputElement>("cfg-hazeSizeMul");
  const inpHazeAlphaMul = $<HTMLInputElement>("cfg-hazeAlphaMul");
  const inpDustSizeMul = $<HTMLInputElement>("cfg-dustSizeMul");
  const inpDustAlphaMul = $<HTMLInputElement>("cfg-dustAlphaMul");
  const inpFogAlphaCutoff = $<HTMLInputElement>("cfg-fogAlphaCutoff");
  const selFogCompositeMode = $<HTMLSelectElement>("cfg-fogCompositeMode");
  const inpFogUpdateEvery = $<HTMLInputElement>("cfg-fogUpdateEvery");
  const inpFogTemporalBlend = $<HTMLInputElement>("cfg-fogTemporalBlend");
  const inpBloomRadius = $<HTMLInputElement>("cfg-bloomRadius");
  const inpBloomThreshold = $<HTMLInputElement>("cfg-bloomThreshold");
  const inpStarBrightness = $<HTMLInputElement>("cfg-starBrightness");
  const inpStarAlpha = $<HTMLInputElement>("cfg-starAlpha");
  const inpBandMix = $<HTMLInputElement>("cfg-bandMix");
  const inpBandThick = $<HTMLInputElement>("cfg-bandThick");
  const btnApply = $<HTMLButtonElement>("cfg-apply");
  const btnCalibrate = $<HTMLButtonElement>("cfg-calibrate");
  const btnReset = $<HTMLButtonElement>("cfg-reset");
  const btnClose = $<HTMLButtonElement>("cfg-close");

  let panelOpen = false;
  const setPanelOpen = (open: boolean) => {
    panelOpen = open;
    panel.style.display = open ? "block" : "none";
    if (open) syncPanelFromState();
  };

  const toInt = (v: string, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.floor(n) : fallback;
  };
  const toFloat = (v: string, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };

  function syncPanelFromState() {
    const c = engine.getConfig();
    inpPoints.value = String(c.points);
    inpStars.value = String(c.stars);
    inpGalaxies.value = String(c.galaxies);
    inpSpacing.value = String(c.galaxySpacing);
    inpClusters.value = String(c.clustersPerGalaxy);
    selStyle.value = c.style;
    selControlsMode.value = c.controlsMode;
    inpDrsMaxPixels.value = String(drsMaxPixels);
    inpDrsBudgetPct.value = drsBudgetPct.toFixed(0);
    inpDrsFpsMin.value = drsFpsMin.toFixed(0);
    inpDrsFpsSoftMin.value = drsFpsSoftMin.toFixed(0);
    inpDrsFpsMax.value = drsFpsMax.toFixed(0);
    inpDrsMinFogScale.value = drsMinFogScale.toFixed(2);
    inpExposure.value = c.exposure.toFixed(2);
    inpBloomStrength.value = c.bloomStrength.toFixed(2);
    inpMaxPixelRatio.value = c.maxPixelRatio.toFixed(2);
    inpBloomDownsample.value = c.bloomDownsample.toFixed(2);
    inpHazeResScale.value = c.hazeResScale.toFixed(2);
    inpDustResScale.value = c.dustResScale.toFixed(2);
    inpFogPointWeight.value = c.fogPointWeight.toFixed(2);
    inpHazeSizeMul.value = c.hazeSizeMul.toFixed(2);
    inpHazeAlphaMul.value = c.hazeAlphaMul.toFixed(2);
    inpDustSizeMul.value = c.dustSizeMul.toFixed(2);
    inpDustAlphaMul.value = c.dustAlphaMul.toFixed(2);
    inpFogAlphaCutoff.value = c.fogAlphaCutoff.toFixed(3);
    selFogCompositeMode.value = c.fogCompositeMode;
    inpFogUpdateEvery.value = String(c.fogUpdateEvery);
    inpFogTemporalBlend.value = c.fogTemporalBlend.toFixed(2);
    inpBloomRadius.value = c.bloomRadius.toFixed(2);
    inpBloomThreshold.value = c.bloomThreshold.toFixed(2);
    inpStarBrightness.value = c.starBrightness.toFixed(2);
    inpStarAlpha.value = c.starAlpha.toFixed(2);
    inpBandMix.value = c.starBandMix.toFixed(2);
    inpBandThick.value = c.starBandThickness.toFixed(2);

    // Best-effort preset reflection (optional).
    const preset =
      Math.abs(drsFpsMin - 55) < 0.1 && Math.abs(drsFpsSoftMin - 58) < 0.1 && Math.abs(drsFpsMax - 60) < 0.1
        ? "55-60"
        : Math.abs(drsFpsMin - 28) < 0.1 && Math.abs(drsFpsSoftMin - 29) < 0.1 && Math.abs(drsFpsMax - 30) < 0.1
          ? "30"
          : Math.abs(drsFpsMin - 42) < 0.1 && Math.abs(drsFpsSoftMin - 44) < 0.1 && Math.abs(drsFpsMax - 45) < 0.1
            ? "45"
            : Math.abs(drsFpsMin - 58) < 0.1 && Math.abs(drsFpsSoftMin - 59) < 0.1 && Math.abs(drsFpsMax - 60) < 0.1
              ? "60"
              : Math.abs(drsFpsMin - 85) < 0.1 && Math.abs(drsFpsSoftMin - 88) < 0.1 && Math.abs(drsFpsMax - 90) < 0.1
                ? "90"
                : Math.abs(drsFpsMin - 115) < 0.1 && Math.abs(drsFpsSoftMin - 118) < 0.1 && Math.abs(drsFpsMax - 120) < 0.1
                  ? "120"
                  : "55-60";
    selFpsPreset.value = preset;
  }

  selFpsPreset.addEventListener("change", () => {
    const v = selFpsPreset.value;
    const setTriplet = (min: number, soft: number, max: number) => {
      inpDrsFpsMin.value = String(min);
      inpDrsFpsSoftMin.value = String(soft);
      inpDrsFpsMax.value = String(max);
    };
    if (v === "30") return setTriplet(28, 29, 30);
    if (v === "45") return setTriplet(42, 44, 45);
    if (v === "60") return setTriplet(58, 59, 60);
    if (v === "90") return setTriplet(85, 88, 90);
    if (v === "120") return setTriplet(115, 118, 120);
    return setTriplet(55, 58, 60); // "55-60"
  });

  // One-click calibration: binary-search a heavier pixel workload until FPS approaches the target,
  // then infer a more realistic "device throughput" (MPx/s) for cap visualization.
  type CalibResult = { mpxPerSec: number; atFps: number; ts: number; note?: string };
  const CALIB_STORE_KEY = "universe-demo.calib.v1";
  let calib: CalibResult | null = null;
  try {
    const raw = window.localStorage.getItem(CALIB_STORE_KEY);
    if (raw) calib = JSON.parse(raw) as CalibResult;
  } catch {
    // ignore
  }
  let calibState = { running: false, step: 0, total: 0, pr: 0, fps: 0, msg: "" };
  let calibAbort: AbortController | null = null;

  const setPanelDisabled = (disabled: boolean) => {
    const els = panel.querySelectorAll("input,select,button");
    els.forEach((el) => {
      (el as HTMLInputElement | HTMLSelectElement | HTMLButtonElement).disabled = disabled;
    });
    // Keep "calibrate" as the stop button while running.
    btnCalibrate.disabled = false;
  };

  const computeWorkMpx = (c: UniverseEngineConfig, st: ReturnType<UniverseEngine["getStats"]>) => {
    const basePx = st.drawingBufferWidth * st.drawingBufferHeight;
    const bloomPx = c.bloomStrength > 0.001 ? st.bloomBufferWidth * st.bloomBufferHeight : 0;
    const hazePx = st.hazeBufferWidth > 0 ? st.hazeBufferWidth * st.hazeBufferHeight : 0;
    const dustPx = st.dustBufferWidth > 0 ? st.dustBufferWidth * st.dustBufferHeight : 0;
    return (basePx + 1.6 * bloomPx + 1.0 * hazePx + 0.8 * dustPx) / 1e6;
  };

  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const id = window.setTimeout(resolve, ms);
      signal.addEventListener(
        "abort",
        () => {
          window.clearTimeout(id);
          resolve();
        },
        { once: true }
      );
    });

  const sampleFps = (durationMs: number, signal: AbortSignal) =>
    new Promise<{ avg: number; min: number; max: number }>((resolve) => {
      if (signal.aborted) return resolve({ avg: 0, min: 0, max: 0 });
      let start = performance.now();
      let last = start;
      let frames = 0;
      let sum = 0;
      let min = Number.POSITIVE_INFINITY;
      let max = 0;
      const onAbort = () => resolve({ avg: 0, min: 0, max: 0 });
      signal.addEventListener("abort", onAbort, { once: true });
      const step = (now: number) => {
        if (signal.aborted) return;
        const dt = Math.max(1e-3, now - last);
        last = now;
        if (frames > 0) {
          const fps = 1000 / dt;
          sum += fps;
          min = Math.min(min, fps);
          max = Math.max(max, fps);
        }
        frames++;
        if (now - start >= durationMs) {
          signal.removeEventListener("abort", onAbort);
          const samples = Math.max(1, frames - 1);
          resolve({ avg: sum / samples, min: Number.isFinite(min) ? min : 0, max });
          return;
        }
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });

  const stopCalibration = () => {
    if (!calibAbort) return;
    calibAbort.abort();
    calibAbort = null;
    calibState = { running: false, step: 0, total: 0, pr: 0, fps: 0, msg: "" };
    btnCalibrate.textContent = "一键校准";
    setPanelDisabled(false);
  };

  const runCalibration = async () => {
    // Toggle behavior: click again to stop.
    if (calibState.running) {
      stopCalibration();
      return;
    }

    const ctrl = new AbortController();
    calibAbort = ctrl;
    const signal = ctrl.signal;

    const drsEnabledBefore = drsEnabled;
    const cfgBefore = engine.getConfig();
    const ceilingsBefore = {
      drsCeilDpr,
      drsCeilBloomDS,
      drsCeilHazeScale,
      drsCeilDustScale,
      drsCeilHazeSizeMul,
      drsCeilHazeAlphaMul,
      drsCeilDustSizeMul,
      drsCeilDustAlphaMul,
      drsCeilFogCutoff,
      drsCeilFogEvery,
      drsCeilPoints,
      drsCeilStars,
      drsCeilBloomStrength,
    };

    calibState = { running: true, step: 0, total: 0, pr: 0, fps: 0, msg: "准备中…" };
    btnCalibrate.textContent = "停止校准";
    setPanelDisabled(true);

    // Calibration tries to reach the FPS floor (drsFpsMin) by increasing maxPixelRatio
    // (using a temporary DPR override so we can still "加压" even on dpr=1 devices).
    const targetFps = Math.max(10, Math.min(120, drsFpsMin));
    const tolFps = 0.8;
    const warmMs = 220;
    const sampleMs = 700;
    const maxIters = 9;
    const hardMaxBasePixels = 25_000_000;
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    const maxPrHard = Math.sqrt(hardMaxBasePixels / Math.max(1, w * h));
    const prLo = 0.5;
    const prHi = clamp(Math.min(2.5, maxPrHard), prLo, 2.5);

    const measureAtPr = async (pr: number) => {
      calibState.pr = pr;
      calibState.msg = `测试 pr=${pr.toFixed(2)}`;
      engine.setConfig({ maxPixelRatio: pr });
      await sleep(warmMs, signal);
      if (signal.aborted) return null;
      const { avg } = await sampleFps(sampleMs, signal);
      if (signal.aborted) return null;
      const st = engine.getStats();
      const c = engine.getConfig();
      const workMpx = computeWorkMpx(c, st);
      return { pr, fps: avg, workMpx };
    };

    try {
      // Freeze DRS during calibration to avoid feedback fights.
      drsEnabled = false;

      // Restore "quality ceilings" as baseline, then add a DPR override for stress.
      engine.setConfig({
        maxPixelRatio: clamp(ceilingsBefore.drsCeilDpr, prLo, 2.5),
        bloomDownsample: ceilingsBefore.drsCeilBloomDS,
        bloomStrength: ceilingsBefore.drsCeilBloomStrength,
        hazeResScale: ceilingsBefore.drsCeilHazeScale,
        dustResScale: ceilingsBefore.drsCeilDustScale,
        hazeSizeMul: ceilingsBefore.drsCeilHazeSizeMul,
        hazeAlphaMul: ceilingsBefore.drsCeilHazeAlphaMul,
        dustSizeMul: ceilingsBefore.drsCeilDustSizeMul,
        dustAlphaMul: ceilingsBefore.drsCeilDustAlphaMul,
        fogAlphaCutoff: ceilingsBefore.drsCeilFogCutoff,
        fogUpdateEvery: ceilingsBefore.drsCeilFogEvery,
        points: ceilingsBefore.drsCeilPoints,
        stars: ceilingsBefore.drsCeilStars,
        devicePixelRatioOverride: 4,
      });

      // 1) Probe the high end first: if still above target, we can only produce a lower bound.
      calibState.total = maxIters;
      calibState.step = 1;
      const hi = await measureAtPr(prHi);
      if (!hi) return;
      calibState.fps = hi.fps;

      if (hi.fps >= targetFps - tolFps) {
        const throughput = hi.workMpx * hi.fps;
        calib = { mpxPerSec: throughput, atFps: targetFps, ts: Date.now(), note: "未到瓶颈(下界)" };
        try {
          window.localStorage.setItem(CALIB_STORE_KEY, JSON.stringify(calib));
        } catch {
          // ignore
        }
        return;
      }

      // 2) Ensure the low end can meet the target; otherwise the target is unreachable.
      calibState.step = 2;
      const lo0 = await measureAtPr(prLo);
      if (!lo0) return;
      if (lo0.fps < targetFps - tolFps) {
        const throughput = lo0.workMpx * lo0.fps;
        calib = { mpxPerSec: throughput, atFps: targetFps, ts: Date.now(), note: "目标过高(下界)" };
        try {
          window.localStorage.setItem(CALIB_STORE_KEY, JSON.stringify(calib));
        } catch {
          // ignore
        }
        return;
      }

      // 3) Binary search the largest pr that still keeps FPS >= targetFps - tolFps.
      let lo = prLo;
      let hiPr = prHi;
      let best = lo0;
      for (let i = 0; i < maxIters; i++) {
        if (signal.aborted) return;
        calibState.step = i + 1;
        const mid = (lo + hiPr) * 0.5;
        const s = await measureAtPr(mid);
        if (!s) return;
        calibState.fps = s.fps;
        if (s.fps >= targetFps - tolFps) {
          best = s;
          lo = mid;
        } else {
          hiPr = mid;
        }
        if (Math.abs(s.fps - targetFps) <= 0.9 && hiPr - lo <= 0.04) break;
      }

      const throughput = best.workMpx * best.fps;
      calib = { mpxPerSec: throughput, atFps: targetFps, ts: Date.now() };
      try {
        window.localStorage.setItem(CALIB_STORE_KEY, JSON.stringify(calib));
      } catch {
        // ignore
      }
    } finally {
      // Restore user state.
      engine.setConfig({ ...cfgBefore, devicePixelRatioOverride: undefined });
      drsEnabled = drsEnabledBefore;
      syncPanelFromState();
      calibState = { running: false, step: 0, total: 0, pr: 0, fps: 0, msg: "" };
      btnCalibrate.textContent = "一键校准";
      setPanelDisabled(false);
      calibAbort = null;
    }
  };

  btnApply.addEventListener("click", () => {
    if (calibState.running) return;
    const nextStyle = selStyle.value as NebulaStyleMode;
    if (nextStyle !== "gallery") lastSingleStyle = nextStyle;
    // Update "ceiling" values if user tweaks quality while DRS is enabled.
    const pointsCeil = toInt(inpPoints.value, initialState.points);
    const starsCeil = toInt(inpStars.value, initialState.stars);
    const bloomStrengthCeil = toFloat(inpBloomStrength.value, initialState.bloomStrength);
    drsCeilPoints = pointsCeil;
    drsCeilStars = starsCeil;
    drsCeilBloomStrength = bloomStrengthCeil;
    drsCeilDpr = toFloat(inpMaxPixelRatio.value, initialState.maxPixelRatio);
    drsCeilBloomDS = toFloat(inpBloomDownsample.value, initialState.bloomDownsample);
    drsCeilHazeScale = toFloat(inpHazeResScale.value, initialState.hazeResScale);
    drsCeilDustScale = toFloat(inpDustResScale.value, initialState.dustResScale);
    drsCeilHazeSizeMul = toFloat(inpHazeSizeMul.value, initialState.hazeSizeMul);
    drsCeilHazeAlphaMul = toFloat(inpHazeAlphaMul.value, initialState.hazeAlphaMul);
    drsCeilDustSizeMul = toFloat(inpDustSizeMul.value, initialState.dustSizeMul);
    drsCeilDustAlphaMul = toFloat(inpDustAlphaMul.value, initialState.dustAlphaMul);
    drsCeilFogCutoff = toFloat(inpFogAlphaCutoff.value, initialState.fogAlphaCutoff);
    drsCeilFogEvery = clamp(toInt(inpFogUpdateEvery.value, initialState.fogUpdateEvery), 1, 8);

    drsMaxPixels = clamp(toInt(inpDrsMaxPixels.value, drsInitMaxPixels), 300_000, 80_000_000);
    drsBudgetPct = clamp(toFloat(inpDrsBudgetPct.value, drsInitBudgetPct), 10, 100);
    drsFpsMax = clamp(toFloat(inpDrsFpsMax.value, drsInitFpsMax), 10, 120);
    drsFpsMin = clamp(toFloat(inpDrsFpsMin.value, drsInitFpsMin), 10, drsFpsMax);
    drsFpsSoftMin = clamp(toFloat(inpDrsFpsSoftMin.value, drsInitFpsSoftMin), drsFpsMin, drsFpsMax);
    drsMinFogScale = clamp(toFloat(inpDrsMinFogScale.value, drsInitMinFogScale), 0.25, 1.0);
    // Targets changed -> restart the DRS integrator so it converges quickly & stably.
    drsLastTs = 0;
    drsLowMs = 0;
    drsHighMs = 0;
    engine.setConfig({
      points: drsEnabled ? Math.min(pointsCeil, engine.getConfig().points) : pointsCeil,
      stars: drsEnabled ? Math.min(starsCeil, engine.getConfig().stars) : starsCeil,
      galaxies: toInt(inpGalaxies.value, initialState.galaxies),
      galaxySpacing: toInt(inpSpacing.value, initialState.galaxySpacing),
      clustersPerGalaxy: toInt(inpClusters.value, initialState.clustersPerGalaxy),
      controlsMode: selControlsMode.value as UniverseEngineConfig["controlsMode"],
      style: nextStyle,
      exposure: toFloat(inpExposure.value, initialState.exposure),
      bloomStrength: drsEnabled ? Math.min(bloomStrengthCeil, engine.getConfig().bloomStrength) : bloomStrengthCeil,
      maxPixelRatio: drsEnabled ? Math.min(drsCeilDpr, engine.getConfig().maxPixelRatio) : drsCeilDpr,
      bloomDownsample: drsEnabled ? Math.min(drsCeilBloomDS, engine.getConfig().bloomDownsample) : drsCeilBloomDS,
      hazeResScale: drsEnabled ? Math.min(drsCeilHazeScale, engine.getConfig().hazeResScale) : drsCeilHazeScale,
      dustResScale: drsEnabled ? Math.min(drsCeilDustScale, engine.getConfig().dustResScale) : drsCeilDustScale,
      fogPointWeight: toFloat(inpFogPointWeight.value, initialState.fogPointWeight),
      hazeSizeMul: drsEnabled ? Math.min(drsCeilHazeSizeMul, engine.getConfig().hazeSizeMul) : drsCeilHazeSizeMul,
      hazeAlphaMul: drsEnabled ? Math.min(drsCeilHazeAlphaMul, engine.getConfig().hazeAlphaMul) : drsCeilHazeAlphaMul,
      dustSizeMul: drsEnabled ? Math.min(drsCeilDustSizeMul, engine.getConfig().dustSizeMul) : drsCeilDustSizeMul,
      dustAlphaMul: drsEnabled ? Math.min(drsCeilDustAlphaMul, engine.getConfig().dustAlphaMul) : drsCeilDustAlphaMul,
      fogAlphaCutoff: drsEnabled ? Math.max(drsCeilFogCutoff, engine.getConfig().fogAlphaCutoff) : drsCeilFogCutoff,
      fogCompositeMode: selFogCompositeMode.value as UniverseEngineConfig["fogCompositeMode"],
      fogUpdateEvery: drsEnabled ? Math.max(drsCeilFogEvery, engine.getConfig().fogUpdateEvery) : drsCeilFogEvery,
      fogTemporalBlend: toFloat(inpFogTemporalBlend.value, initialState.fogTemporalBlend),
      bloomRadius: toFloat(inpBloomRadius.value, initialState.bloomRadius),
      bloomThreshold: toFloat(inpBloomThreshold.value, initialState.bloomThreshold),
      starBrightness: toFloat(inpStarBrightness.value, initialState.starBrightness),
      starAlpha: toFloat(inpStarAlpha.value, initialState.starAlpha),
      starBandMix: toFloat(inpBandMix.value, initialState.starBandMix),
      starBandThickness: toFloat(inpBandThick.value, initialState.starBandThickness),
    });
    syncPanelFromState();
  });

  btnCalibrate.addEventListener("click", () => {
    void runCalibration();
  });

  btnReset.addEventListener("click", () => {
    if (calibState.running) return;
    engine.setConfig({ ...initialState, galaxyMode: "split", autoRotate: true });
    engine.resetView();
    drsCeilPoints = initialState.points;
    drsCeilStars = initialState.stars;
    drsCeilBloomStrength = initialState.bloomStrength;
    drsCeilDpr = initialState.maxPixelRatio;
    drsCeilBloomDS = initialState.bloomDownsample;
    drsCeilHazeScale = initialState.hazeResScale;
    drsCeilDustScale = initialState.dustResScale;
    drsCeilHazeSizeMul = initialState.hazeSizeMul;
    drsCeilHazeAlphaMul = initialState.hazeAlphaMul;
    drsCeilDustSizeMul = initialState.dustSizeMul;
    drsCeilDustAlphaMul = initialState.dustAlphaMul;
    drsCeilFogCutoff = initialState.fogAlphaCutoff;
    drsCeilFogEvery = initialState.fogUpdateEvery;
    drsMaxPixels = drsInitMaxPixels;
    drsBudgetPct = drsInitBudgetPct;
    drsFpsMax = drsInitFpsMax;
    drsFpsMin = drsInitFpsMin;
    drsFpsSoftMin = drsInitFpsSoftMin;
    drsMinFogScale = drsInitMinFogScale;
    syncPanelFromState();
  });

  btnClose.addEventListener("click", () => setPanelOpen(false));
  setPanelOpen(false);

  // HUD stats (simple).
  let lastHudTs = 0;
  let lastFrameTs = performance.now();
  let fpsAvg = 60;
  // Expose some DRS internal state in HUD so we can diagnose "why isn't it changing".
  let drsDbg = {
    idleMs: 0,
    interacting: false,
    allowRecover: false,
    budgetCeil: 0,
    dynCeilDpr: 0,
    lowThresh: 0,
    highThresh: 0,
    cooldownLeft: 0,
  };

  // Discrete rungs for fog RT resolution scaling (stable, predictable knobs).
  const FOG_RUNG = [0.25, 0.5, 0.75, 1.0];
  const fogStepDown = (v: number) => {
    const min = drsMinFogScale;
    for (let i = FOG_RUNG.length - 1; i >= 0; i--) {
      const r = FOG_RUNG[i];
      if (r < min - 1e-6) continue;
      if (v > r + 1e-3) return r;
    }
    return v;
  };
  const fogStepUp = (v: number, ceil: number) => {
    const min = drsMinFogScale;
    if (v >= ceil - 1e-3) return v;
    let next = ceil;
    for (let i = 0; i < FOG_RUNG.length; i++) {
      const r = FOG_RUNG[i];
      if (r < min - 1e-6) continue;
      if (r > v + 1e-3) {
        next = Math.min(r, ceil);
        break;
      }
    }
    return clamp(next, min, ceil);
  };
  const tick = () => {
    const now = performance.now();
    const dt = Math.max(1e-3, now - lastFrameTs);
    lastFrameTs = now;
    const fps = 1000 / dt;
    fpsAvg = fpsAvg * 0.9 + fps * 0.1;

    // DRS update loop (low-pass + cooldown to avoid oscillation).
    if (drsEnabled && now >= drsCooldownUntil) {
      const updateEvery = 250;
      if (drsLastTs <= 0) drsLastTs = now;
      if (now - drsLastTs >= updateEvery) {
        const stepDt = now - drsLastTs;
        drsLastTs = now;
        const c = engine.getConfig();

        const idleMs = now - lastUserInputAt;
        const interacting = idleMs < 450; // interaction window
        const allowRecover = idleMs > 900; // "static recover" window

        // Pixel budget -> dynamic ceiling (depends on window size).
        const w = Math.max(1, window.innerWidth);
        const h = Math.max(1, window.innerHeight);
        const effMaxPixels = drsMaxPixels * (drsBudgetPct / 100);
        const budgetCeil = Math.sqrt(effMaxPixels / Math.max(1, w * h));
        const dynCeilDpr = clamp(Math.min(drsCeilDpr, budgetCeil), drsMinDpr, drsCeilDpr);

        // Debug snapshot (shown in HUD).
        const lowThresh = interacting ? drsFpsSoftMin : drsFpsMin;
        // "Static recover": when idle we want to slowly push quality back up while keeping FPS >= drsFpsMin.
        // So we only need a small headroom above drsFpsMin, instead of requiring near-60fps.
        const highThresh = allowRecover ? drsFpsMin + 1.2 : 1e9;
        drsDbg = {
          idleMs,
          interacting,
          allowRecover,
          budgetCeil,
          dynCeilDpr,
          lowThresh,
          highThresh,
          cooldownLeft: Math.max(0, drsCooldownUntil - now),
        };

        // If window gets huge / moves to HiDPI, enforce the ceiling quickly.
        if (c.maxPixelRatio > dynCeilDpr + 1e-3) {
          engine.setConfig({ maxPixelRatio: dynCeilDpr });
          drsCooldownUntil = now + 450;
          drsLowMs = 0;
          drsHighMs = 0;
        } else {

        const low = fpsAvg < lowThresh;
        const high = allowRecover && fpsAvg > highThresh;
        if (low) {
          drsLowMs += stepDt;
          drsHighMs = 0;
        } else if (high) {
          drsHighMs += stepDt;
          drsLowMs = 0;
        } else {
          drsLowMs = 0;
          drsHighMs = 0;
        }

        const downHold = interacting ? 260 : 520;
        const upHold = 2200; // recover slowly to avoid oscillation
        const cooldown = 650;

        if (drsLowMs >= downHold) {
          drsLowMs = 0;
          // Error-driven step: very low FPS -> bigger steps.
          const ref = interacting ? drsFpsMax : drsFpsMin;
          const err = clamp((ref - fpsAvg) / Math.max(1, ref), 0, 3);
          const dprStep = interacting ? clamp(0.04 + err * 0.24, 0.04, 0.28) : clamp(0.03 + err * 0.16, 0.03, 0.22);
          const dsStep = interacting ? clamp(0.04 + err * 0.2, 0.04, 0.25) : clamp(0.03 + err * 0.14, 0.03, 0.2);

          if (c.maxPixelRatio > drsMinDpr + 1e-3) {
            engine.setConfig({ maxPixelRatio: Math.max(drsMinDpr, c.maxPixelRatio - dprStep) });
            drsCooldownUntil = now + cooldown;
          } else if (c.bloomDownsample > drsMinBloomDS + 1e-3) {
            engine.setConfig({ bloomDownsample: Math.max(drsMinBloomDS, c.bloomDownsample - dsStep) });
            drsCooldownUntil = now + cooldown;
          } else {
            // Discrete fog RT downscale: biggest win when fill-rate is the bottleneck.
            const nextHaze = fogStepDown(c.hazeResScale);
            const nextDust = fogStepDown(c.dustResScale);
            if (nextHaze !== c.hazeResScale || nextDust !== c.dustResScale) {
              engine.setConfig({ hazeResScale: nextHaze, dustResScale: nextDust });
              drsCooldownUntil = now + cooldown;
            } else if (c.bloomStrength > Math.min(drsCeilBloomStrength, drsMinBloomStrength) + 1e-3) {
              // Disabling bloom completely can be a large win once downsample is already at min.
              const step = interacting ? clamp(0.08 + err * 0.42, 0.08, 0.65) : clamp(0.06 + err * 0.28, 0.06, 0.5);
              const floor = Math.min(drsCeilBloomStrength, drsMinBloomStrength);
              engine.setConfig({ bloomStrength: Math.max(floor, c.bloomStrength - step) });
              drsCooldownUntil = now + cooldown;
            } else if (c.fogUpdateEvery < Math.max(drsMaxFogEvery, drsCeilFogEvery)) {
              const next = Math.min(Math.max(drsMaxFogEvery, drsCeilFogEvery), c.fogUpdateEvery + 1);
              engine.setConfig({ fogUpdateEvery: next });
              drsCooldownUntil = now + cooldown;
            } else if (c.fogAlphaCutoff < Math.max(drsMaxFogCutoff, drsCeilFogCutoff) - 1e-6) {
              const step = interacting ? clamp(0.004 + err * 0.01, 0.004, 0.03) : clamp(0.003 + err * 0.007, 0.003, 0.02);
              const ceil = Math.max(drsMaxFogCutoff, drsCeilFogCutoff);
              engine.setConfig({ fogAlphaCutoff: Math.min(ceil, c.fogAlphaCutoff + step) });
              drsCooldownUntil = now + cooldown;
            } else if (
              c.hazeSizeMul > Math.min(drsCeilHazeSizeMul, drsMinFogSizeMul) + 1e-3 ||
              c.dustSizeMul > Math.min(drsCeilDustSizeMul, drsMinFogSizeMul) + 1e-3
            ) {
              const factor = interacting ? 0.86 : 0.9;
              const hazeFloor = Math.min(drsCeilHazeSizeMul, drsMinFogSizeMul);
              const dustFloor = Math.min(drsCeilDustSizeMul, drsMinFogSizeMul);
              engine.setConfig({
                hazeSizeMul: Math.max(hazeFloor, c.hazeSizeMul * factor),
                dustSizeMul: Math.max(dustFloor, c.dustSizeMul * factor),
              });
              drsCooldownUntil = now + cooldown;
            } else if (
              c.hazeAlphaMul > Math.min(drsCeilHazeAlphaMul, drsMinFogAlphaMul) + 1e-3 ||
              c.dustAlphaMul > Math.min(drsCeilDustAlphaMul, drsMinFogAlphaMul) + 1e-3
            ) {
              const factor = interacting ? 0.86 : 0.9;
              const hazeFloor = Math.min(drsCeilHazeAlphaMul, drsMinFogAlphaMul);
              const dustFloor = Math.min(drsCeilDustAlphaMul, drsMinFogAlphaMul);
              engine.setConfig({
                hazeAlphaMul: Math.max(hazeFloor, c.hazeAlphaMul * factor),
                dustAlphaMul: Math.max(dustFloor, c.dustAlphaMul * factor),
              });
              drsCooldownUntil = now + cooldown;
            } else if (c.stars > Math.min(drsCeilStars, drsMinStars) + 10) {
              const floor = Math.min(drsCeilStars, drsMinStars);
              const next = Math.max(floor, Math.floor(c.stars * 0.85));
              engine.setConfig({ stars: next });
              drsCooldownUntil = now + cooldown * 2;
            } else if (c.points > Math.min(drsCeilPoints, drsMinPoints) + 10) {
              const floor = Math.min(drsCeilPoints, drsMinPoints);
              const next = Math.max(floor, Math.floor(c.points * 0.85));
              engine.setConfig({ points: next });
              drsCooldownUntil = now + cooldown * 2;
            }
          }
        } else if (drsHighMs >= upHold) {
          drsHighMs = 0;
          // In idle-recover mode we treat drsFpsMin as the "budget" and increase quality slowly
          // while keeping FPS above that floor.
          const headroom = clamp((fpsAvg - drsFpsMin) / Math.max(1, drsFpsMin), 0, 3);
          const dprStep = clamp(0.02 + headroom * 0.06, 0.02, 0.12);
          const dsStep = clamp(0.02 + headroom * 0.05, 0.02, 0.12);

          // Restore quality up to user-selected ceilings (slowly).
          if (c.maxPixelRatio < dynCeilDpr - 1e-3) {
            engine.setConfig({ maxPixelRatio: Math.min(dynCeilDpr, c.maxPixelRatio + dprStep) });
            drsCooldownUntil = now + cooldown;
          } else if (c.bloomDownsample < drsCeilBloomDS - 1e-3) {
            engine.setConfig({ bloomDownsample: Math.min(drsCeilBloomDS, c.bloomDownsample + dsStep) });
            drsCooldownUntil = now + cooldown;
          } else if (c.hazeResScale < drsCeilHazeScale - 1e-3 || c.dustResScale < drsCeilDustScale - 1e-3) {
            const nextHaze = fogStepUp(c.hazeResScale, drsCeilHazeScale);
            const nextDust = fogStepUp(c.dustResScale, drsCeilDustScale);
            engine.setConfig({ hazeResScale: nextHaze, dustResScale: nextDust });
            drsCooldownUntil = now + cooldown;
          } else if (c.fogUpdateEvery > drsCeilFogEvery) {
            engine.setConfig({ fogUpdateEvery: Math.max(drsCeilFogEvery, c.fogUpdateEvery - 1) });
            drsCooldownUntil = now + cooldown;
          } else if (c.fogAlphaCutoff > drsCeilFogCutoff + 1e-6) {
            const step = clamp(0.003 + headroom * 0.012, 0.003, 0.03);
            engine.setConfig({ fogAlphaCutoff: Math.max(drsCeilFogCutoff, c.fogAlphaCutoff - step) });
            drsCooldownUntil = now + cooldown;
          } else if (c.hazeSizeMul < drsCeilHazeSizeMul - 1e-3 || c.dustSizeMul < drsCeilDustSizeMul - 1e-3) {
            const factor = clamp(1.05 + headroom * 0.06, 1.05, 1.25);
            engine.setConfig({
              hazeSizeMul: Math.min(drsCeilHazeSizeMul, c.hazeSizeMul * factor),
              dustSizeMul: Math.min(drsCeilDustSizeMul, c.dustSizeMul * factor),
            });
            drsCooldownUntil = now + cooldown;
          } else if (c.hazeAlphaMul < drsCeilHazeAlphaMul - 1e-3 || c.dustAlphaMul < drsCeilDustAlphaMul - 1e-3) {
            const factor = clamp(1.05 + headroom * 0.06, 1.05, 1.25);
            engine.setConfig({
              hazeAlphaMul: Math.min(drsCeilHazeAlphaMul, c.hazeAlphaMul * factor),
              dustAlphaMul: Math.min(drsCeilDustAlphaMul, c.dustAlphaMul * factor),
            });
            drsCooldownUntil = now + cooldown;
          } else if (c.bloomStrength < drsCeilBloomStrength - 1e-3) {
            const step = clamp(0.03 + headroom * 0.12, 0.03, 0.35);
            engine.setConfig({ bloomStrength: Math.min(drsCeilBloomStrength, c.bloomStrength + step) });
            drsCooldownUntil = now + cooldown;
          } else if (c.stars < drsCeilStars - 10) {
            const factor = clamp(1.06 + headroom * 0.06, 1.06, 1.25);
            const next = Math.min(drsCeilStars, Math.max(c.stars + 3_000, Math.floor(c.stars * factor)));
            engine.setConfig({ stars: next });
            drsCooldownUntil = now + cooldown * 2;
          } else if (c.points < drsCeilPoints - 10) {
            const factor = clamp(1.06 + headroom * 0.06, 1.06, 1.25);
            const next = Math.min(drsCeilPoints, Math.max(c.points + 2_000, Math.floor(c.points * factor)));
            engine.setConfig({ points: next });
            drsCooldownUntil = now + cooldown * 2;
          }
        }
        }
      }
    }

    if (now - lastHudTs > 220) {
      lastHudTs = now;
      const c = engine.getConfig();
      const st = engine.getStats();
      const dpr = Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 1;
      const hazeLabel =
        st.hazeBufferWidth > 0 && st.hazeBufferHeight > 0
          ? `${st.hazeBufferWidth}x${st.hazeBufferHeight}`
          : c.hazeResScale >= 0.999
            ? "main"
            : "off";
      const dustLabel =
        st.dustBufferWidth > 0 && st.dustBufferHeight > 0
          ? `${st.dustBufferWidth}x${st.dustBufferHeight}`
          : c.dustResScale >= 0.999
            ? "main"
            : "off";

      // A lightweight "budget meter" so users can *see* their device headroom.
      // workMpx is an approximate per-frame pixel workload (incl. bloom + optional low-res fog RTs).
      const workMpx = computeWorkMpx(c, st);
      // Estimated capacity under the selected FPS floor (lower bound if VSYNC caps FPS).
      const capLowerBound = (workMpx * Math.max(1, fpsAvg)) / Math.max(1, drsFpsMin);
      const capFromCal = calib ? calib.mpxPerSec / Math.max(1, drsFpsMin) : null;
      const capMpxAtTarget = capFromCal ?? capLowerBound;
      const capTag = calib ? (calib.note ? "cap>=" : "cap≈") : "cap>=";
      const capSuffix = calib?.note ? `(${calib.note})` : "";
      const capEffMpxAtTarget = capMpxAtTarget * (drsBudgetPct / 100);
      const utilPct = capEffMpxAtTarget > 1e-6 ? (workMpx / capEffMpxAtTarget) * 100 : 0;

      const dbg =
        drsEnabled
          ? ` | idle=${drsDbg.idleMs.toFixed(0)}ms${drsDbg.interacting ? ":I" : ""}${drsDbg.allowRecover ? ":R" : ""} | ceil=${drsDbg.dynCeilDpr.toFixed(2)}(budget=${drsDbg.budgetCeil.toFixed(2)}) | th=${drsDbg.lowThresh.toFixed(1)}/${drsDbg.highThresh.toFixed(1)}`
          : "";
      const calDbg = calibState.running
        ? ` | CAL ${calibState.step}/${Math.max(1, calibState.total)} pr=${calibState.pr.toFixed(2)} fps~${calibState.fps.toFixed(0)}`
        : "";
      const budTag = drsBudgetPct < 99.5 ? ` | bud=${drsBudgetPct.toFixed(0)}%(~${capEffMpxAtTarget.toFixed(2)}MPx)` : "";
      const bloomOn = c.bloomStrength > 0.001;
      statsEl.innerHTML = `<div class="muted">FPS ~ ${fpsAvg.toFixed(0)} | points=${c.points.toLocaleString()} | stars=${c.stars.toLocaleString()} | galaxies=${c.galaxies} | mode=${c.galaxyMode} | ctrl=${c.controlsMode} | pr=${st.rendererPixelRatio.toFixed(2)}/${dpr.toFixed(2)} | dpr<=${c.maxPixelRatio.toFixed(2)} | bloom=${bloomOn ? "on" : "off"}(S=${c.bloomStrength.toFixed(2)}) | bloomDS=${c.bloomDownsample.toFixed(2)} | haze=${hazeLabel} | dust=${dustLabel} | fogW=${c.fogPointWeight.toFixed(2)} | fogComp=${c.fogCompositeMode} | fogEvery=${c.fogUpdateEvery} | ema=${c.fogTemporalBlend.toFixed(2)} | cut=${c.fogAlphaCutoff.toFixed(3)} | work~${workMpx.toFixed(2)}MPx | ${capTag}${capMpxAtTarget.toFixed(2)}MPx@${drsFpsMin.toFixed(0)}${capSuffix}${budTag} | util~${utilPct.toFixed(0)}% | buf=${st.drawingBufferWidth}x${st.drawingBufferHeight} | bloomRT=${st.bloomBufferWidth}x${st.bloomBufferHeight} | DRS=${drsEnabled ? "on" : "off"}${dbg}${calDbg}</div>`;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  const onResize = () => {
    engine.resize(window.innerWidth, window.innerHeight);
  };
  window.addEventListener("resize", onResize);

  window.addEventListener("keydown", (e) => {
    const active = document.activeElement as HTMLElement | null;
    const inInput =
      active && (active.tagName === "INPUT" || active.tagName === "SELECT" || active.tagName === "TEXTAREA");

    if (calibState.running) {
      if (e.key === "Escape") stopCalibration();
      return;
    }

    if (!inInput && (e.key === "p" || e.key === "P")) {
      setPanelOpen(!panelOpen);
      return;
    }
    if (!inInput && (e.key === "d" || e.key === "D")) {
      drsEnabled = !drsEnabled;
      // When disabling DRS, restore user-selected ceilings.
      if (!drsEnabled)
        engine.setConfig({
          points: drsCeilPoints,
          stars: drsCeilStars,
          bloomStrength: drsCeilBloomStrength,
          maxPixelRatio: drsCeilDpr,
          bloomDownsample: drsCeilBloomDS,
          hazeResScale: drsCeilHazeScale,
          dustResScale: drsCeilDustScale,
          hazeSizeMul: drsCeilHazeSizeMul,
          hazeAlphaMul: drsCeilHazeAlphaMul,
          dustSizeMul: drsCeilDustSizeMul,
          dustAlphaMul: drsCeilDustAlphaMul,
          fogAlphaCutoff: drsCeilFogCutoff,
          fogUpdateEvery: drsCeilFogEvery,
        });
      else {
        const c = engine.getConfig();
        drsCeilPoints = c.points;
        drsCeilStars = c.stars;
        drsCeilBloomStrength = c.bloomStrength;
        drsCeilDpr = c.maxPixelRatio;
        drsCeilBloomDS = c.bloomDownsample;
        drsCeilHazeScale = c.hazeResScale;
        drsCeilDustScale = c.dustResScale;
        drsCeilHazeSizeMul = c.hazeSizeMul;
        drsCeilHazeAlphaMul = c.hazeAlphaMul;
        drsCeilDustSizeMul = c.dustSizeMul;
        drsCeilDustAlphaMul = c.dustAlphaMul;
        drsCeilFogCutoff = c.fogAlphaCutoff;
        drsCeilFogEvery = c.fogUpdateEvery;
        drsLastTs = 0;
        drsLowMs = 0;
        drsHighMs = 0;
        drsCooldownUntil = performance.now() + 350;
      }
      syncPanelFromState();
      return;
    }
    if (e.key === "Escape") {
      if (panelOpen) {
        setPanelOpen(false);
        return;
      }
    }
    if (panelOpen) return;

    if (e.key === "g" || e.key === "G") {
      const c = engine.getConfig();
      const next = c.style === "gallery" ? lastSingleStyle : "gallery";
      engine.setConfig({ style: next });
      syncPanelFromState();
      return;
    }
    if (/^[1-9]$/.test(e.key)) {
      const idx = Number(e.key) - 1;
      const next = STYLE_ORDER[idx];
      lastSingleStyle = next;
      engine.setConfig({ style: next });
      syncPanelFromState();
      return;
    }
    if (e.key === "m" || e.key === "M") {
      const c = engine.getConfig();
      engine.setConfig({ galaxyMode: c.galaxyMode === "split" ? "mix" : "split" });
      syncPanelFromState();
      return;
    }
    if (e.key === "b" || e.key === "B") {
      const c = engine.getConfig();
      if (c.bloomStrength > 0.001) {
        bloomRestore = c.bloomStrength;
        // Ensure DRS won't "recover" bloom back on after the user explicitly disables it.
        drsCeilBloomStrength = 0;
        engine.setConfig({ bloomStrength: 0 });
      } else {
        const next = Math.max(0, bloomRestore);
        drsCeilBloomStrength = next;
        engine.setConfig({ bloomStrength: next });
      }
      drsLastTs = 0;
      drsLowMs = 0;
      drsHighMs = 0;
      drsCooldownUntil = performance.now() + 250;
      syncPanelFromState();
      return;
    }
    if (e.key === "r" || e.key === "R") {
      const c = engine.getConfig();
      engine.setConfig({ autoRotate: !c.autoRotate });
      syncPanelFromState();
      return;
    }
    if (e.key === "0") {
      engine.resetView();
      return;
    }
  });

}

main();

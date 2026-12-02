// In-browser runner for the output-strategy decision experiment. For one
// project (the nested time-remap sample) it compiles several export
// strategies per REAL target player, mounts each artifact, seeks every
// authored check frame and measures target pixels against the Canvas2D
// reference with the shared pixel metric code. Nothing here is fabricated:
// every deviation number is computed from a live lottie-web / Blink-SMIL
// rasterization and every size number is the encoded artifact byte length.
//
// Strategies per target:
//   lottie:
//     - vector-baked @60/30/15 fps (subtree stays vector; descendant tracks
//       re-sampled onto a linear frame grid through the remap evaluator)
//     - raster-baked @60/30/15 fps (whole subtree -> PNG image sequence)
//   svg:
//     - native-curve (SMIL splines where legal; remap descendants are still
//       force-sampled because SMIL has no per-group time warp)
//     - vector-baked @30/15 fps (coarser explicit sample grids)
// The Node driver (scripts/decision-experiment.mjs) awaits window.__MX_EXP__
// and persists test/reports/decision-experiment.json.

import { PROJECTS } from '../src/core/projects.js';
import { exportAsset } from '../src/compile/index.js';
import { compileLottie, lottieJsonString } from '../src/compile/to-lottie.js';
import { compileSvg } from '../src/compile/to-svg.js';
import { bakeSubtree } from '../src/compile/bake.js';
import { checkExport } from '../src/core/capabilities.js';
import { pixelMetrics } from '../src/core/diff.js';
import * as cap from '../web/capture.js';

const W = 960;
const H = 600;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function waitForDomLoaded(anim, timeoutMs = 15000) {
  return Promise.race([
    new Promise((resolve) => anim.addEventListener('DOMLoaded', resolve)),
    new Promise((_, reject) => setTimeout(() => reject(new Error('lottie DOMLoaded timeout')), timeoutMs)),
  ]);
}

function compact(m) {
  return {
    mae: m.mae, rmse: m.rmse, maxChannel: m.maxChannel,
    diffPixels: m.diffPixels, diffRatio: m.diffRatio,
  };
}

function aggregate(metrics) {
  const max = (k) => Math.max(...metrics.map((m) => m[k]));
  const mean = (k) => metrics.reduce((s, m) => s + m[k], 0) / metrics.length;
  return {
    frames: metrics.length,
    maeMean: mean('mae'), maeMax: max('mae'),
    rmseMean: mean('rmse'), rmseMax: max('rmse'),
    maxChannel: max('maxChannel'),
    diffRatioMean: mean('diffRatio'), diffRatioMax: max('diffRatio'),
  };
}

async function mountLottie(container, lottieDoc) {
  const anim = window.lottie.loadAnimation({
    container,
    renderer: 'svg',
    loop: false,
    autoplay: false,
    animationData: lottieDoc,
    rendererSettings: { preserveAspectRatio: 'xMidYMid meet', progressiveLoad: false },
  });
  container.__mxAnim = anim;
  await waitForDomLoaded(anim);
  await cap.nextAnimationFrame();
  return anim;
}

async function measureLottie(project, lottieDoc, times) {
  const host = window.document.getElementById('stage-host');
  const container = window.document.createElement('div');
  container.style.width = `${W}px`;
  container.style.height = `${H}px`;
  container.style.position = 'relative';
  host.appendChild(container);
  const anim = await mountLottie(container, lottieDoc);
  await wait(300);
  try {
    const perFrame = [];
    for (const t of times) {
      const ref = cap.captureReferenceFrame(project, t);
      const target = await cap.captureLottieFrame(container, t, project.fps, W, H);
      perFrame.push({ t, ...compact(pixelMetrics(ref.imageData, target)) });
    }
    return perFrame;
  } finally {
    try { anim.destroy(); } catch { /* ignore */ }
    container.remove();
  }
}

async function measureSvg(project, svgString, times) {
  const perFrame = [];
  for (const t of times) {
    const ref = cap.captureReferenceFrame(project, t);
    const target = await cap.captureSvgStringAtTime(svgString, t, W, H);
    perFrame.push({ t, ...compact(pixelMetrics(ref.imageData, target)) });
  }
  return perFrame;
}

// Raster-baked Lottie: force the remap subtree into the bake plan, bake it at
// the requested fps, then hand the frames to the same Lottie compiler.
async function buildRasterLottie(project, bakeFps, rasterizer) {
  const check = checkExport(project, 'lottie', { bake: true, bakeFps, vectorBake: false });
  const plans = check.bakePlan.filter((p) => p.timeRemap);
  const bakes = [];
  for (const plan of plans) {
    const bake = await bakeSubtree(project, plan.rootId, {
      bakeFps,
      createCanvas: rasterizer.createCanvas,
      encodeDataUrl: rasterizer.encodeDataUrl,
    });
    bakes.push(bake);
  }
  const doc = compileLottie(project, { bakes });
  const content = lottieJsonString(doc);
  const pngBytes = bakes.reduce(
    (sum, b) => sum + b.frames.reduce((s, f) => s + f.dataUrl.length, 0),
    0,
  );
  return { doc, content, pngBytes, bakeFrameCount: bakes.reduce((n, b) => n + b.frames.length, 0) };
}

async function run() {
  const project = PROJECTS.find((p) => p.id === 'time-remap-nested');
  const rasterizer = cap.browserRasterizer();
  const times = project.checkFrames.map((f) => f / project.fps);
  // Authored check frames all land exactly on even a 15fps grid, so on-grid
  // metrics cannot expose the linear re-sampling error of a coarse grid. Add
  // half/quarter-frame offsets that fall between grid samples at every rate;
  // these probe the worst-case interpolation deviation the chosen grid adds.
  const probeTimes = [
    ...times,
    ...[36, 84, 144, 198].map((f) => (f + 0.5) / project.fps),
    ...[36, 84, 144, 198].map((f) => (f + 0.25) / project.fps),
  ].sort((a, b) => a - b);
  const onGridSet = new Set(times.map((t) => t.toFixed(6)));
  const summarize = (perFrame) => ({
    all: aggregate(perFrame),
    onGrid: aggregate(perFrame.filter((f) => onGridSet.has(f.t.toFixed(6)))),
    offGrid: aggregate(perFrame.filter((f) => !onGridSet.has(f.t.toFixed(6)))),
  });
  const strategies = [];

  // ---- Lottie: vector bake at several grid rates --------------------------
  for (const sampleFps of [60, 30, 15]) {
    const result = await exportAsset(project, 'lottie', { rasterizer, sampleFps });
    const perFrame = await measureLottie(project, result.document, probeTimes);
    strategies.push({
      target: 'lottie', strategy: 'vector-baked', sampleFps,
      editability: 'subtree vector geometry/fill/stroke stay editable; keyframe times, tangents and the time-remap curve are lost',
      contentBytes: result.report.contentBytes,
      decisions: result.report.expressionDecisions,
      lossyRoundTrip: result.report.lossyRoundTrip,
      aggregate: summarize(perFrame).all,
      onGrid: summarize(perFrame).onGrid,
      offGrid: summarize(perFrame).offGrid,
      perFrame,
    });
  }

  // ---- Lottie: raster bake (whole remap subtree -> PNG sequence) ----------
  for (const bakeFps of [60, 30, 15]) {
    const built = await buildRasterLottie(project, bakeFps, rasterizer);
    const perFrame = await measureLottie(project, built.doc, probeTimes);
    const textBytes = new TextEncoder().encode(built.content).length;
    const sums = summarize(perFrame);
    strategies.push({
      target: 'lottie', strategy: 'raster-baked', sampleFps: bakeFps,
      editability: 'entire subtree flattened to pixels; all vector/keyframe/remap edit semantics are lost',
      contentBytes: textBytes, embeddedPngBytes: built.pngBytes, bakeFrameCount: built.bakeFrameCount,
      decisions: [{ kind: 'time-remap', nodeId: 'warpRoot', strategy: 'raster-baked' }],
      lossyRoundTrip: [{ nodeId: 'warpRoot', reason: 'time-remap', targetStrategy: 'raster-baked' }],
      aggregate: sums.all, onGrid: sums.onGrid, offGrid: sums.offGrid, perFrame,
    });
  }

  // ---- SVG: native-curve baseline (project fps grid for remap) ------------
  {
    const result = await exportAsset(project, 'svg');
    const perFrame = await measureSvg(project, result.content, probeTimes);
    const sums = summarize(perFrame);
    strategies.push({
      target: 'svg', strategy: 'native-curve', sampleFps: project.fps,
      editability: 'SMIL splines retained where easing stays in [0,1]; remap descendants force a frame grid because SMIL has no time warp',
      contentBytes: result.report.contentBytes,
      decisions: result.report.expressionDecisions,
      lossyRoundTrip: result.report.lossyRoundTrip,
      aggregate: sums.all, onGrid: sums.onGrid, offGrid: sums.offGrid, perFrame,
    });
  }

  // ---- SVG: explicit vector grids at coarser rates ------------------------
  for (const sampleFps of [30, 15]) {
    const svgString = compileSvg(project, { sampleFps });
    const perFrame = await measureSvg(project, svgString, probeTimes);
    const sums = summarize(perFrame);
    strategies.push({
      target: 'svg', strategy: 'vector-baked', sampleFps,
      editability: 'native SMIL wrappers retained but remap/unsafe-easing tracks use a coarser linear slot grid',
      contentBytes: new TextEncoder().encode(svgString).length,
      decisions: [{ kind: 'time-remap', nodeId: 'warpRoot', strategy: 'vector-baked', sampleFps }],
      lossyRoundTrip: [{ nodeId: 'warpRoot', reason: 'time-remap', targetStrategy: 'vector-baked' }],
      aggregate: sums.all, onGrid: sums.onGrid, offGrid: sums.offGrid, perFrame,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    project: { id: project.id, fps: project.fps, duration: project.duration, checkFrames: project.checkFrames },
    probe: { onGridFrames: times.length, offGridFrames: probeTimes.length - times.length, note: 'off-grid probes use +0.25/+0.5 frame offsets to expose between-sample linear interpolation error' },
    runtime: {
      lottie: window.lottie?.version || null,
      userAgent: navigator.userAgent,
    },
    strategyCount: strategies.length,
    strategies,
  };
}

window.__MX_EXP__ = run();

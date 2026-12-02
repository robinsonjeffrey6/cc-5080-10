// In-browser runtime acceptance runner. Executes every built-in sample against
// BOTH target runtimes at the project's authored check frames (arbitrary,
// mostly off-keyframe moments). For each moment it captures REAL target
// pixels (lottie-web SVG renderer / Blink SMIL), computes pixel metrics
// against the internal Canvas2D reference, and reads back matrix/opacity
// properties from the live target DOM. The Node driver (runtime.acceptance.js)
// awaits window.__MX_RUN__ and writes the JSON report + artifact PNGs.

import { PROJECTS } from '../src/core/projects.js';
import { exportAsset } from '../src/compile/index.js';
import { pixelMetrics, metricsPassThresholds, summarizePropertyRows } from '../src/core/diff.js';
import { thresholdsFor } from '../src/core/thresholds.js';
import * as cap from '../web/capture.js';

const W = 960;
const H = 600;
const svgNS = 'http://www.w3.org/2000/svg';

const statusEl = document.getElementById('status');
const logEl = document.getElementById('log');

function hlog(message, kind = '') {
  const line = document.createElement('div');
  if (kind) line.className = kind;
  line.textContent = `[${new Date().toISOString().slice(11, 23)}] ${message}`;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
  // eslint-disable-next-line no-console
  console.log(`[mx-harness] ${message}`);
}

function setStatus(text) {
  statusEl.textContent = text;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function waitForDomLoaded(anim, timeoutMs = 15000) {
  return Promise.race([
    new Promise((resolve) => anim.addEventListener('DOMLoaded', resolve)),
    new Promise((_, reject) => setTimeout(() => reject(new Error('lottie DOMLoaded timeout')), timeoutMs)),
  ]);
}

function collectProbe() {
  let canvas2d = false;
  try {
    const c = document.createElement('canvas');
    canvas2d = !!c.getContext('2d');
  } catch { /* ignore */ }
  const svgProbe = document.createElementNS(svgNS, 'svg');
  return {
    collectedAt: new Date().toISOString(),
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    language: navigator.language,
    viewport: { width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio },
    lottie: { present: !!window.lottie, version: window.lottie?.version || null },
    smil: {
      setCurrentTime: typeof SVGSVGElement !== 'undefined' && typeof SVGSVGElement.prototype.setCurrentTime === 'function',
      pauseAnimations: typeof SVGSVGElement !== 'undefined' && typeof SVGSVGElement.prototype.pauseAnimations === 'function',
      animateElement: !!document.createElementNS(svgNS, 'animate'),
      animateTransformElement: !!document.createElementNS(svgNS, 'animateTransform'),
      animateMotionElement: !!document.createElementNS(svgNS, 'animateMotion'),
      svgInDom: !!svgProbe,
    },
    domMatrix: typeof DOMMatrix !== 'undefined',
    canvas2d,
    imageData: typeof ImageData !== 'undefined',
    colorManagement: 'Chromium launched with --force-color-profile=srgb by runtime.acceptance.js',
  };
}

function compactMetrics(m) {
  return {
    width: m.width, height: m.height, pixels: m.pixels,
    mae: m.mae, rmse: m.rmse, maxChannel: m.maxChannel,
    perChannelMax: m.perChannelMax,
    diffPixels: m.diffPixels, diffRatio: m.diffRatio,
    meanPixelChannelDiff: m.meanPixelChannelDiff,
    bbox: m.bbox,
  };
}

function serializeRow(row) {
  if (row.kind === 'matrix') {
    return {
      label: row.label, kind: 'matrix', pass: row.pass, tol: row.tol,
      expected: row.expected, actual: row.actual,
      maxDelta: Math.max(...row.componentRows.map((r) => r.delta ?? 0)),
      failures: row.failures,
      components: row.componentRows.map((r) => ({
        label: r.label, expected: r.expected, actual: r.actual, delta: r.delta, pass: r.pass,
      })),
    };
  }
  return {
    label: row.label, kind: 'scalar', pass: row.pass, tol: row.tol,
    expected: row.expected, actual: row.actual, delta: row.delta,
  };
}

const compiledCache = new Map(); // caseKey -> { project, targetId, result }

async function mountCase(project, targetId, result) {
  const host = document.getElementById('stage-host');
  const container = document.createElement('div');
  container.style.width = `${W}px`;
  container.style.height = `${H}px`;
  container.style.position = 'relative';
  host.appendChild(container);

  if (targetId === 'lottie') {
    if (!window.lottie) throw new Error('window.lottie unavailable');
    const anim = window.lottie.loadAnimation({
      container,
      renderer: 'svg',
      loop: false,
      autoplay: false,
      animationData: result.document,
      rendererSettings: { preserveAspectRatio: 'xMidYMid meet', progressiveLoad: false },
    });
    container.__mxAnim = anim;
    await waitForDomLoaded(anim);
    await cap.nextAnimationFrame();
    if (result.report.bakes.length > 0) await wait(400);
    return { kind: 'lottie', container, anim };
  }

  const svg = cap.mountSvgLive(container, result.content);
  try { svg.pauseAnimations(); } catch { /* ignore */ }
  await cap.nextAnimationFrame();
  return { kind: 'svg', container, svg };
}

async function evaluateTime(project, targetId, mounted, t) {
  const ref = cap.captureReferenceFrame(project, t);
  let targetImage;
  if (targetId === 'lottie') {
    targetImage = await cap.captureLottieFrame(mounted.container, t, project.fps, W, H);
  } else {
    mounted.svg.setCurrentTime(Math.max(0, t));
    await cap.nextAnimationFrame();
    targetImage = await cap.captureSvgStringAtTime(mounted.svg.__mxCompiled, t, W, H);
  }

  const metrics = pixelMetrics(ref.imageData, targetImage);
  const thresholds = thresholdsFor(project.id, targetId);
  const verdict = metricsPassThresholds(metrics, thresholds);
  const rows = cap.buildPropertyRows(project, t, {
    target: targetId,
    svgRoot: document,
    lottieAnim: mounted.kind === 'lottie' ? mounted.anim : null,
    bakeCrops: compiledCache.get(`${project.id}:${targetId}`)?.result.report.bakes || [],
  });
  const flat = rows.flatMap((r) => (r.kind === 'matrix' ? r.componentRows : [r]));
  const summary = summarizePropertyRows(flat);

  return {
    t: Number(t.toFixed(6)),
    frame: Math.round(t * project.fps),
    metrics: compactMetrics(metrics),
    thresholds: verdict.thresholds,
    pixelPass: verdict.pass,
    pixelFailures: verdict.failures,
    propertySummary: { total: summary.total, passed: summary.passed, failed: summary.failed },
    propertyRows: rows.map(serializeRow),
  };
}

async function runCase(project, targetId) {
  const key = `${project.id}:${targetId}`;
  hlog(`=== case ${key} ===`);
  const caseResult = {
    key, projectId: project.id, projectName: project.name, target: targetId,
    runtime: targetId === 'lottie'
      ? { player: 'lottie-web', version: window.lottie?.version || null, renderer: 'svg' }
      : { player: 'browser-native-smil', version: navigator.userAgent.match(/Chromium\/(\d+[\d.]*)/)?.[1] || null },
    checkFrames: project.checkFrames || [],
    times: [],
    diagnostics: [],
    bakes: [],
    pass: false,
    error: null,
  };

  let mounted = null;
  try {
    const result = await exportAsset(project, targetId, {
      rasterizer: cap.browserRasterizer(),
      onProgress: (e) => {
        if (e.phase === 'bake') setStatus(`${key} bake ${e.rootId} ${e.done}/${e.total}`);
      },
    });
    compiledCache.set(key, { project, targetId, result });
    caseResult.diagnostics = result.report.diagnostics.map((d) => ({
      code: d.code, severity: d.severity, message: d.message, loc: d.loc,
    }));
    caseResult.bakes = result.report.bakes.map((b) => ({
      rootId: b.rootId, reason: b.reason, fps: b.fps, frameCount: b.frameCount, crop: b.crop, pngBytes: b.pngBytes,
    }));
    caseResult.contentBytes = result.report.contentBytes;

    mounted = await mountCase(project, targetId, result);
    if (mounted.kind === 'svg') mounted.svg.__mxCompiled = result.content;

    const times = (project.checkFrames || []).map((f) => f / (project.fps || 60));
    for (let i = 0; i < times.length; i += 1) {
      const t = times[i];
      setStatus(`${key} time ${i + 1}/${times.length} t=${t.toFixed(3)}s`);
      const tr = await evaluateTime(project, targetId, mounted, t);
      caseResult.times.push(tr);
      hlog(`  t=${t.toFixed(3)} frame=${tr.frame} MAE=${tr.metrics.mae.toFixed(2)} RMSE=${tr.metrics.rmse.toFixed(2)} diff%=${(tr.metrics.diffRatio * 100).toFixed(2)} pixelPass=${tr.pixelPass} props=${tr.propertySummary.passed}/${tr.propertySummary.total}`,
        tr.pixelPass && tr.propertySummary.failed === 0 ? 'ok' : 'bad');
      if (!tr.pixelPass) hlog(`    pixel failures: ${tr.pixelFailures.join('; ')}`, 'warn');
      const failedRows = tr.propertyRows.filter((r) => !r.pass);
      for (const fr of failedRows.slice(0, 12)) {
        hlog(`    PROP FAIL ${fr.label} delta=${fr.maxDelta ?? fr.delta}`, 'bad');
      }
    }

    caseResult.pass = caseResult.times.every((tr) => tr.pixelPass && tr.propertySummary.failed === 0);
  } catch (err) {
    caseResult.error = { message: err.message, stack: String(err.stack || '').split('\n').slice(0, 8).join('\n') };
    caseResult.pass = false;
    hlog(`CASE ERROR ${key}: ${err.message}`, 'bad');
  } finally {
    try { mounted?.anim?.destroy(); } catch { /* ignore */ }
    mounted?.container?.remove();
  }
  return caseResult;
}

async function runAll() {
  const probe = collectProbe();
  hlog(`probe lottie=${probe.lottie.version} smil.setCurrentTime=${probe.smil.setCurrentTime} domMatrix=${probe.domMatrix}`);
  const cases = [];
  for (const project of PROJECTS) {
    for (const targetId of ['lottie', 'svg']) {
      cases.push(await runCase(project, targetId));
    }
  }
  const summary = {
    totalCases: cases.length,
    passedCases: cases.filter((c) => c.pass).length,
    totalMoments: cases.reduce((n, c) => n + c.times.length, 0),
    passedMoments: cases.reduce((n, c) => n + c.times.filter((t) => t.pixelPass && t.propertySummary.failed === 0).length, 0),
    totalPropertyRows: cases.reduce((n, c) => n + c.times.reduce((m, t) => m + t.propertySummary.total, 0), 0),
    failedPropertyRows: cases.reduce((n, c) => n + c.times.reduce((m, t) => m + t.propertySummary.failed, 0), 0),
    casesWithErrors: cases.filter((c) => c.error).length,
  };
  const report = { generatedAt: new Date().toISOString(), probe, summary, cases };
  window.__MX_REPORT__ = report;
  setStatus(`DONE ${summary.passedCases}/${summary.totalCases} cases passed`);
  hlog(`DONE ${JSON.stringify(summary)}`, summary.passedCases === summary.totalCases ? 'ok' : 'bad');
  document.title = 'MX_HARNESS_DONE';
  return report;
}

// Artifact capture for the Node driver: re-mount one cached case at a chosen
// time and return PNG data URLs for reference / target / heatmap.
window.__MX_CAPTURE_ARTIFACTS__ = async function captureArtifacts(caseKey, timeIndex = 0) {
  const cached = compiledCache.get(caseKey);
  if (!cached) throw new Error(`no cached compilation for ${caseKey}; run __MX_RUN__ first`);
  const { project, targetId, result } = cached;
  const mounted = await mountCase(project, targetId, result);
  if (mounted.kind === 'svg') mounted.svg.__mxCompiled = result.content;
  try {
    const times = (project.checkFrames || []).map((f) => f / (project.fps || 60));
    const t = times[Math.min(timeIndex, times.length - 1)] ?? 0;
    const ref = cap.captureReferenceFrame(project, t);
    let targetImage;
    if (targetId === 'lottie') {
      targetImage = await cap.captureLottieFrame(mounted.container, t, project.fps, W, H);
    } else {
      mounted.svg.setCurrentTime(t);
      await cap.nextAnimationFrame();
      targetImage = await cap.captureSvgStringAtTime(result.content, t, W, H);
    }
    const { metrics, heatmap } = cap.compareFrames(project, t, targetImage, ref.imageData);
    return {
      caseKey, t,
      metrics: compactMetrics(metrics),
      refPng: cap.imageDataToPngDataUrl(ref.imageData),
      targetPng: cap.imageDataToPngDataUrl(targetImage),
      heatPng: cap.heatmapToDataUrl(heatmap),
    };
  } finally {
    try { mounted.anim?.destroy(); } catch { /* ignore */ }
    mounted.container?.remove();
  }
};

window.__MX_RUN__ = runAll();

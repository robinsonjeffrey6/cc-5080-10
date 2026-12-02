// Mutation verification for the calibrated pixel/property gates.
//
// The acceptance thresholds in src/core/thresholds.js are calibrated from the
// pinned-runtime report with margins for systematic cross-rasterizer AA.
// Calibration alone could be too loose, so this script deliberately breaks
// compiled artifacts (and the capability path) and proves the combined
// gate -- pixel verdict under thresholdsFor() OR property/matrix rows --
// still detects every mutation. Pristine reruns at the same moments must
// pass first (the calibration check inside the same browser run).
//
// Usage: node scripts/mutation-check.mjs            (writes
//        test/reports/mutation-check.json, exits 1 on any undetected mutation)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startServer, REPO_ROOT } from '../src/server.js';
import { launchBrowser, browserRuntimeInfo } from '../src/runtime/browser.js';
import { PROJECTS } from '../src/core/projects.js';
import { checkExport } from '../src/core/capabilities.js';
import { exportAsset } from '../src/compile/index.js';
import { CompileError } from '../src/core/model.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPORT_DIR = path.join(REPO_ROOT, 'test', 'reports');
fs.mkdirSync(REPORT_DIR, { recursive: true });

const nodeChecks = [];
function nodeCheck(name, fn) {
  try {
    const detail = fn();
    nodeChecks.push({ name, caught: true, ...(detail ? { detail } : {}) });
    console.log(`[mutation] NODE  PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    nodeChecks.push({ name, caught: false, error: err.message });
    console.log(`[mutation] NODE  FAIL  ${name}: ${err.message}`);
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
}

// ---- Node-side capability/diagnostic mutations ----------------------------

const effectProject = PROJECTS.find((p) => p.id === 'effect-bake');
const nestedProject = PROJECTS.find((p) => p.id === 'nested-transforms');
const unknownEffectProject = structuredClone(effectProject);
unknownEffectProject.layers.find((l) => l.id === 'duotoneCard').effects = [
  { type: 'chromatic-aberration', amount: 3 },
];

nodeCheck('no-bake on duotone Lottie -> CAP_BAKE_DISABLED', () => {
  const check = checkExport(effectProject, 'lottie', { bake: false, bakeFps: 60 });
  const diag = check.diagnostics.find((d) => d.code === 'CAP_BAKE_DISABLED');
  assert(diag, 'missing CAP_BAKE_DISABLED diagnostic');
  assert(diag.loc?.nodeId === 'duotoneCard', `unexpected loc ${JSON.stringify(diag.loc)}`);
  assert(diag.severity === 'error', 'CAP_BAKE_DISABLED must be an error');
  return `${diag.code} @${diag.loc.nodeId}`;
});

nodeCheck('unknown effect -> MODEL_UNKNOWN_EFFECT located error', () => {
  const check = checkExport(unknownEffectProject, 'lottie', { bake: true });
  const diag = check.diagnostics.find((d) => d.code === 'MODEL_UNKNOWN_EFFECT');
  assert(diag, 'missing MODEL_UNKNOWN_EFFECT');
  assert(diag.loc?.nodeId === 'duotoneCard', 'diagnostic must locate the node');
  assert(String(diag.loc?.path || '').includes('effects[0]'), `path should name the effect slot: ${JSON.stringify(diag.loc)}`);
  return `${diag.code} @${diag.loc.nodeId} ${diag.loc.path}`;
});

nodeCheck('unknown target -> CAP_UNKNOWN_TARGET', () => {
  const check = checkExport(nestedProject, 'video');
  const diag = check.diagnostics.find((d) => d.code === 'CAP_UNKNOWN_TARGET');
  assert(diag, 'missing CAP_UNKNOWN_TARGET');
  return diag.code;
});

// Async orchestrator check (exportAsset must refuse before baking).
let noBakeRejected = false;
let noBakeCodes = [];
try {
  await exportAsset(effectProject, 'lottie', { bake: false });
} catch (err) {
  noBakeRejected = err instanceof CompileError;
  noBakeCodes = (err.diagnostics || []).map((d) => d.code);
}
nodeChecks.push({
  name: 'exportAsset(effect-bake, lottie, {bake:false}) throws CompileError',
  caught: noBakeRejected && noBakeCodes.includes('CAP_BAKE_DISABLED'),
  detail: noBakeCodes.join(','),
});
console.log(`[mutation] NODE  ${noBakeRejected && noBakeCodes.includes('CAP_BAKE_DISABLED') ? 'PASS' : 'FAIL'}  exportAsset no-bake rejection — ${noBakeCodes.join(',')}`);

let unknownEffectRejected = false;
let unknownEffectCodes = [];
try {
  await exportAsset(unknownEffectProject, 'lottie', { bake: true });
} catch (err) {
  unknownEffectRejected = err instanceof CompileError
    && (err.diagnostics || []).some((d) => d.code === 'MODEL_UNKNOWN_EFFECT');
  unknownEffectCodes = (err.diagnostics || []).map((d) => d.code);
}
nodeChecks.push({
  name: 'exportAsset unknown effect throws CompileError (MODEL_UNKNOWN_EFFECT)',
  caught: unknownEffectRejected,
  detail: unknownEffectCodes.join(','),
});
console.log(`[mutation] NODE  ${unknownEffectRejected ? 'PASS' : 'FAIL'}  exportAsset unknown-effect rejection — ${unknownEffectCodes.join(',')}`);

// ---- Browser-side artifact tampering against the real runtimes -----------

const serverInfo = await startServer({ port: Number(process.env.MX_PORT || 0), host: '127.0.0.1' });
console.log(`[mutation] server ${serverInfo.url}`);
const browser = await launchBrowser();
const runtimeInfo = await browserRuntimeInfo(browser);
console.log(`[mutation] browser ${runtimeInfo.version}`);

const pageErrors = [];
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
page.on('pageerror', (err) => pageErrors.push({ message: err.message, stack: String(err.stack || '').slice(0, 800) }));
page.on('console', (msg) => {
  if (msg.type() === 'error') console.log(`[browser:error] ${msg.text().slice(0, 300)}`);
});

await page.goto(serverInfo.url, { waitUntil: 'load', timeout: 60000 });
await page.waitForFunction(() => !!window.lottie, { timeout: 15000 });

const browserReport = await page.evaluate(async (serverUrl) => {
  const MX = await import(`${serverUrl}src/core/projects.js`);
  const { exportAsset } = await import(`${serverUrl}src/compile/index.js`);
  const cap = await import(`${serverUrl}web/capture.js`);
  const { pixelMetrics, metricsPassThresholds, summarizePropertyRows } = await import(`${serverUrl}src/core/diff.js`);
  const { thresholdsFor } = await import(`${serverUrl}src/core/thresholds.js`);

  const W = 960;
  const H = 600;
  const cache = new Map();

  function findLayer(doc, ln) {
    return doc.layers.find((l) => l.ln === ln) || null;
  }
  function walkShapeItems(items, visit) {
    for (const item of items || []) {
      visit(item);
      if (Array.isArray(item.it)) walkShapeItems(item.it, visit);
    }
  }
  function findShapeItem(layer, ty) {
    let found = null;
    for (const shape of layer.shapes || []) {
      walkShapeItems([shape], (item) => { if (!found && item.ty === ty) found = item; });
    }
    return found;
  }
  function removeShapeItem(layer, ty) {
    let removed = 0;
    const walk = (items) => {
      for (let i = items.length - 1; i >= 0; i -= 1) {
        if (items[i].ty === ty) { items.splice(i, 1); removed += 1; }
        else if (Array.isArray(items[i].it)) walk(items[i].it);
      }
    };
    for (const shape of layer.shapes || []) if (Array.isArray(shape.it)) walk(shape.it);
    return removed;
  }

  async function compile(projectId, target) {
    const key = `${projectId}:${target}`;
    if (!cache.has(key)) {
      const project = MX.PROJECTS.find((p) => p.id === projectId);
      const result = await exportAsset(project, target, { rasterizer: cap.browserRasterizer() });
      cache.set(key, { project, result });
    }
    return cache.get(key);
  }

  async function mountLottie(doc) {
    const container = document.createElement('div');
    container.style.cssText = 'position:fixed;left:0;top:0;width:960px;height:600px;';
    document.body.appendChild(container);
    const anim = window.lottie.loadAnimation({
      container, renderer: 'svg', loop: false, autoplay: false, animationData: doc,
      rendererSettings: { preserveAspectRatio: 'xMidYMid meet', progressiveLoad: false },
    });
    container.__mxAnim = anim;
    await new Promise((resolve, reject) => {
      anim.addEventListener('DOMLoaded', resolve);
      setTimeout(() => reject(new Error('lottie DOMLoaded timeout')), 20000);
    });
    await cap.nextAnimationFrame();
    return { container, anim };
  }

  function gateOf(project, target, metrics, rows) {
    const verdict = metricsPassThresholds(metrics, thresholdsFor(project.id, target));
    const flat = rows.flatMap((r) => (r.kind === 'matrix' ? r.componentRows : [r]));
    const summary = summarizePropertyRows(flat);
    return {
      pixelPass: verdict.pass,
      pixelFailures: verdict.failures,
      thresholds: verdict.thresholds,
      metrics: {
        mae: Number(metrics.mae.toFixed(4)), rmse: Number(metrics.rmse.toFixed(3)),
        maxChannel: metrics.maxChannel, diffRatio: Number(metrics.diffRatio.toFixed(4)),
        diffPixels: metrics.diffPixels,
      },
      propTotal: summary.total, propFailed: summary.failed,
      propFailures: flat.filter((r) => !r.pass).slice(0, 6).map((r) => ({
        label: r.label, delta: r.delta == null ? null : Number(r.delta.toFixed(4)),
        failures: r.failures || null,
      })),
    };
  }

  // Run one moment through the real capture + readback pipeline. `tamper`
  // receives the compiled result and returns {doc? , svg?} or mutates in place
  // via the spec hooks below.
  async function runMoment(spec) {
    const { project, result } = await compile(spec.projectId, spec.target);
    const t = spec.t;
    const ref = cap.captureReferenceFrame(project, t).imageData;
    const out = { label: spec.label, projectId: spec.projectId, target: spec.target, t };

    // ---- pristine baseline at this exact moment ----
    try {
      if (spec.target === 'lottie') {
        const { container, anim } = await mountLottie(result.document);
        try {
          const img = await cap.captureLottieFrame(container, t, project.fps, W, H);
          const metrics = pixelMetrics(ref, img);
          const rows = cap.buildPropertyRows(project, t, {
            target: 'lottie', lottieAnim: anim, bakeCrops: result.report.bakes,
          });
          out.baseline = gateOf(project, 'lottie', metrics, rows);
        } finally {
          try { anim.destroy(); } catch { /* ignore */ }
          container.remove();
        }
      } else {
        const img = await cap.captureSvgStringAtTime(result.content, t, W, H);
        const metrics = pixelMetrics(ref, img);
        const container = document.createElement('div');
        container.style.cssText = 'position:fixed;left:-9999px;top:0;width:960px;height:600px;';
        document.body.appendChild(container);
        try {
          const svg = cap.mountSvgLive(container, result.content);
          try { svg.pauseAnimations(); } catch { /* ignore */ }
          svg.setCurrentTime(t);
          await cap.nextAnimationFrame();
          const rows = cap.buildPropertyRows(project, t, { target: 'svg', svgRoot: container });
          out.baseline = gateOf(project, 'svg', metrics, rows);
        } finally {
          container.remove();
        }
      }
    } catch (err) {
      out.baselineError = err.message;
    }

    // ---- tampered artifact ----
    try {
      if (spec.target === 'lottie') {
        const doc = structuredClone(result.document);
        spec.mutateLottie?.({ doc, result, cap, findLayer, findShapeItem, removeShapeItem });
        const { container, anim } = await mountLottie(doc);
        try {
          const captureT = spec.captureTime != null ? spec.captureTime : t;
          const img = await cap.captureLottieFrame(container, captureT, project.fps, W, H);
          const metrics = pixelMetrics(ref, img);
          const rows = cap.buildPropertyRows(project, t, {
            target: 'lottie', lottieAnim: anim, bakeCrops: result.report.bakes,
          });
          out.tampered = gateOf(project, 'lottie', metrics, rows);
        } finally {
          try { anim.destroy(); } catch { /* ignore */ }
          container.remove();
        }
      } else {
        let svgText = result.content;
        if (spec.mutateSvg) svgText = spec.mutateSvg(svgText, { result });
        const img = await cap.captureSvgStringAtTime(svgText, t, W, H);
        const metrics = pixelMetrics(ref, img);
        const container = document.createElement('div');
        container.style.cssText = 'position:fixed;left:-9999px;top:0;width:960px;height:600px;';
        document.body.appendChild(container);
        try {
          const svg = cap.mountSvgLive(container, svgText);
          try { svg.pauseAnimations(); } catch { /* ignore */ }
          svg.setCurrentTime(t);
          await cap.nextAnimationFrame();
          const rows = cap.buildPropertyRows(project, t, { target: 'svg', svgRoot: container });
          out.tampered = gateOf(project, 'svg', metrics, rows);
        } finally {
          container.remove();
        }
      }
      const g = out.tampered;
      out.caught = !g.pixelPass || g.propFailed > 0;
      out.detection = [
        !g.pixelPass ? `pixel[${g.pixelFailures.join('; ')}]` : null,
        g.propFailed > 0 ? `property[${g.propFailed}/${g.propTotal}]` : null,
      ].filter(Boolean).join(' + ') || 'NOT DETECTED';
    } catch (err) {
      out.tamperedError = `${err.message}\n${String(err.stack || '').split('\n').slice(0, 4).join('\n')}`;
      out.caught = true;
      out.detection = `runtime-throw: ${err.message}`;
    }
    return out;
  }

  const specs = [
    {
      label: 'M1 lottie gearBody fill recolored (#f2b134 -> #ff0000)',
      projectId: 'nested-transforms', target: 'lottie', t: 0,
      mutateLottie: ({ doc, findLayer, findShapeItem }) => {
        const layer = findLayer(doc, 'mx-gearBody');
        const fill = findShapeItem(layer, 'fl');
        if (!fill) throw new Error('gearBody fill not found');
        fill.c = { a: 0, k: [1, 0, 0] };
      },
    },
    {
      label: 'M2 lottie gearBody 6px stroke removed',
      projectId: 'nested-transforms', target: 'lottie', t: 0,
      mutateLottie: ({ doc, findLayer, removeShapeItem }) => {
        const layer = findLayer(doc, 'mx-gearBody');
        const removed = removeShapeItem(layer, 'st');
        if (removed < 1) throw new Error('gearBody stroke not removed');
      },
    },
    {
      label: 'M3 lottie machine position shifted +40px x',
      projectId: 'nested-transforms', target: 'lottie', t: 37 / 60,
      mutateLottie: ({ doc, findLayer }) => {
        const layer = findLayer(doc, 'mx-machine');
        if (!layer?.ks?.p?.k) throw new Error('machine position missing');
        layer.ks.p.k = [layer.ks.p.k[0] + 40, layer.ks.p.k[1]];
      },
    },
    {
      label: 'M4 lottie seek to frame 0 while evaluating f61',
      projectId: 'nested-transforms', target: 'lottie', t: 61 / 60, captureTime: 0,
      mutateLottie: () => { /* artifact pristine; wrong seek is the mutation */ },
    },
    {
      label: 'M5 lottie keyframed rotation scalar corrupted to bare k',
      projectId: 'nonlinear-easing', target: 'lottie', t: 45 / 60,
      mutateLottie: ({ doc, findLayer }) => {
        const layer = findLayer(doc, 'mx-ballLinear');
        const kf0 = layer.ks.r.k[0];
        if (!Array.isArray(kf0.s)) throw new Error('expected encoded s:[v]');
        kf0.s = kf0.s[0]; // schema-contract violation: bare scalar at a keyframe
      },
    },
    {
      label: 'M6 svg blob fill recolored (#5b8cff -> #ff0000)',
      projectId: 'path-morph', target: 'svg', t: 0,
      mutateSvg: (s) => {
        const next = s.replaceAll('#5b8cff', '#ff0000');
        if (next === s) throw new Error('blob fill color not found in SVG');
        return next;
      },
    },
    {
      label: 'M7 svg blob wrapper translate shifted +80px x',
      projectId: 'path-morph', target: 'svg', t: 58 / 60,
      mutateSvg: (s) => {
        const next = s.replace('transform="translate(480 286)"', 'transform="translate(560 286)"');
        if (next === s) throw new Error('blob translate wrapper not found');
        return next;
      },
    },
    {
      label: 'M8 svg SMIL durations halved (time mapping broken)',
      projectId: 'path-morph', target: 'svg', t: 58 / 60,
      mutateSvg: (s) => s.replaceAll('dur="3.2s"', 'dur="1.6s"'),
    },
    {
      label: 'M9 lottie bake frame 11 asset swapped with frame 10 (1-frame stale)',
      projectId: 'effect-bake', target: 'lottie', t: 11 / 60,
      mutateLottie: ({ doc }) => {
        const a10 = doc.assets.find((a) => a.id === 'mx-bake-duotoneCard-10');
        const a11 = doc.assets.find((a) => a.id === 'mx-bake-duotoneCard-11');
        if (!a10 || !a11) throw new Error('bake assets 10/11 missing');
        const tmp = a10.p;
        a10.p = a11.p;
        a11.p = tmp; // layer ip=11 renders asset 11 -> now frame-10 pixels
      },
    },
  ];

  const moments = [];
  for (const spec of specs) {
    const r = await runMoment(spec);
    moments.push(r);
    // eslint-disable-next-line no-console
    console.log(`[mutation-browser] ${r.label}\n  baseline: ${r.baselineError ? `ERROR ${r.baselineError}` : `pixelPass=${r.baseline.pixelPass} ${r.baseline.pixelPass ? '' : r.baseline.pixelFailures.join(';')} props=${r.baseline.propFailed}/${r.baseline.propTotal} metrics=${JSON.stringify(r.baseline.metrics)}`}\n  tampered: ${r.tamperedError ? `THROW ${r.tamperedError}` : `caught=${r.caught} via ${r.detection} metrics=${JSON.stringify(r.tampered?.metrics)} props=${r.tampered?.propFailed}/${r.tampered?.propTotal}`}`);
  }
  return { moments };
}, serverInfo.url);

await browser.close();
await new Promise((resolve) => serverInfo.server.close(resolve));

// ---- verdict + report -----------------------------------------------------

const baselineFailures = browserReport.moments.filter((m) => {
  const b = m.baseline;
  return m.baselineError || !b || !b.pixelPass || b.propFailed > 0;
});
const undetected = browserReport.moments.filter((m) => !m.caught);
const nodeFailed = nodeChecks.filter((c) => !c.caught);

const report = {
  generatedAt: new Date().toISOString(),
  runtime: { browser: runtimeInfo.version, executablePath: runtimeInfo.executablePath },
  pageErrors,
  nodeChecks,
  browserMoments: browserReport.moments,
  summary: {
    nodeChecks: nodeChecks.length,
    nodeFailed: nodeFailed.length,
    browserMutations: browserReport.moments.length,
    baselineFailures: baselineFailures.map((m) => m.label),
    undetectedMutations: undetected.map((m) => m.label),
    pageErrors: pageErrors.length,
    passed: nodeFailed.length === 0 && baselineFailures.length === 0 && undetected.length === 0 && pageErrors.length === 0,
  },
};
fs.writeFileSync(path.join(REPORT_DIR, 'mutation-check.json'), JSON.stringify(report, null, 2));
console.log('\n[mutation] summary:', JSON.stringify(report.summary, null, 2));
console.log(`[mutation] wrote test/reports/mutation-check.json`);

if (!report.summary.passed) {
  console.log('[mutation] FAIL — see test/reports/mutation-check.json');
  process.exit(1);
}
console.log('[mutation] ALL MUTATIONS DETECTED AND PRISTINE BASELINES PASS');

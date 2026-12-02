// Graphical-entry end-to-end smoke for the 动画交换台 workbench (web/app.js).
// Drives the REAL GUI in the pinned provisioned Chromium via Puppeteer:
//   1. page loads at the server root, runtime badges pin lottie 5.12.2/SMIL;
//   2. the default landing project auto-exports to Lottie and gets a real
//      pixel+property verdict;
//   3. selecting effect-bake runs the in-browser 180-frame minimal-subtree
//      bake and the calibrated gate passes at t=0 and at the formerly stale
//      odd bake frame t=11/60 (the M9 regression signature);
//   4. switching to SVG compiles the native duotone filter and passes;
//   5. invalid JSON is surfaced in the UI error banner (no silent failure);
//   6. download controls are enabled, screenshots + JSON report are written.
// Exits non-zero when any functional assertion or page error fails.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startServer, REPO_ROOT } from '../src/server.js';
import { launchBrowser, browserRuntimeInfo } from '../src/runtime/browser.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPORT_DIR = path.join(HERE, 'reports');
const SHOT_MAIN = path.join(REPORT_DIR, 'gui-smoke.png');
const SHOT_JSON = path.join(REPORT_DIR, 'gui-smoke-json-error.png');
const SHOT_FAIL = path.join(REPORT_DIR, 'gui-smoke-failure.png');
const REPORT_FILE = path.join(REPORT_DIR, 'gui-smoke-report.json');

fs.mkdirSync(REPORT_DIR, { recursive: true });

const pageErrors = [];
const consoleErrors = [];
const steps = [];
const observations = {};
const failures = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function record(name, ok, detail = null) {
  steps.push({ name, ok: Boolean(ok), detail: detail == null ? null : JSON.parse(JSON.stringify(detail)) });
  const tag = ok ? 'PASS' : 'FAIL';
  console.log(`[gui-smoke] ${tag} ${name}${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 400)}` : ''}`);
  if (!ok) failures.push(`${name}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}

async function waitFor(predicate, { timeout = 180000, interval = 500, label = '' } = {}) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(interval);
  }
  throw new Error(`waitFor timed out${label ? ` (${label})` : ''}${lastError ? `: ${lastError.message}` : ''}`);
}

async function snapshot(page) {
  return page.evaluate(() => window.__MX_GUI__.snapshot());
}

async function guiEpoch(page) {
  return (await snapshot(page)).compareEpoch ?? 0;
}

async function waitBusyIdle(page, timeout = 300000) {
  await waitFor(async () => {
    const busy = await page.evaluate(() => window.__MX_GUI__.state.busy);
    return busy === false;
  }, { timeout, interval: 250, label: 'GUI export idle' });
}

// Wait for a comparison that (a) belongs to the requested project/target,
// (b) is at the requested time and (c) completed AFTER epoch `afterEpoch`,
// so a previous case's stale lastCompare can never satisfy the wait.
async function waitCompare(page, projectId, targetId, t = null, afterEpoch = 0, timeout = 240000) {
  return waitFor(async () => {
    const s = await snapshot(page);
    if (!s.hasResult || s.projectId !== projectId || s.targetId !== targetId) return null;
    if ((s.compareEpoch ?? 0) <= afterEpoch) return null;
    const lc = s.lastCompare;
    if (!lc || !lc.verdict) return null;
    if (t != null && Math.abs(lc.t - t) > 1e-6) return null;
    return s;
  }, { timeout, label: `${projectId}/${targetId}@${t} epoch>${afterEpoch}` });
}

async function domState(page) {
  return page.evaluate(() => ({
    badgeLottie: document.getElementById('badgeLottie').textContent,
    badgeSmil: document.getElementById('badgeSmil').textContent,
    lottieVersion: window.lottie?.version || null,
    projectItems: document.querySelectorAll('.project-item').length,
    projectIds: [...document.querySelectorAll('.project-item')].map((b) => b.dataset.id),
    targetCards: [...document.querySelectorAll('.target-card')].map((c) => c.dataset.target),
    metricCards: document.querySelectorAll('#metricsCards .metric-card').length,
    passClass: document.getElementById('passBanner').className,
    passText: document.getElementById('passBanner').textContent,
    failCells: document.querySelectorAll('#propTableBody td.row-fail').length,
    propRows: document.querySelectorAll('#propTableBody tr').length,
    bakeText: document.querySelector('.bake-card')?.textContent || null,
    diagText: document.getElementById('diagnostics').textContent,
    assetDisabled: document.getElementById('btnDownloadAsset').disabled,
    reportDisabled: document.getElementById('btnDownloadReport').disabled,
    logLines: document.getElementById('log').children.length,
    stageHasSvg: !!document.querySelector('#targetStage svg'),
    filterInStage: !!document.querySelector('#targetStage svg #mx-filter-duotoneCard'),
    filterHookInStage: !!document.querySelector('#targetStage svg [filter="url(#mx-filter-duotoneCard)"]'),
    runState: document.getElementById('runStateDot')?.dataset.state || null,
    runStateText: document.getElementById('runStateText')?.textContent || null,
    decisionCards: [...document.querySelectorAll('#decisionPanel .decision-card')].map((c) => ({
      strategy: c.dataset.strategy,
      node: c.querySelector('.decision-node')?.textContent || null,
      lossy: !!c.querySelector('.lossy-tag'),
      lostItems: c.querySelectorAll('.decision-loss li').length,
    })),
    decisionText: document.getElementById('decisionPanel').textContent,
    anomalyHidden: document.getElementById('anomalyBanner').hidden,
    anomalyText: document.getElementById('anomalyBanner').textContent,
    anomalyCards: document.querySelectorAll('#metricsCards .metric-card.anomaly').length,
    errorHidden: document.getElementById('errorBanner').hidden,
    errorText: document.getElementById('errorText').textContent,
  }));
}

function summarizeCompare(s) {
  return {
    t: s.lastCompare.t,
    pass: s.lastCompare.verdict.pass,
    failures: s.lastCompare.verdict.failures,
    metrics: s.lastCompare.metrics ? {
      mae: s.lastCompare.metrics.mae,
      rmse: s.lastCompare.metrics.rmse,
      maxChannel: s.lastCompare.metrics.maxChannel,
      diffRatio: s.lastCompare.metrics.diffRatio,
      diffPixels: s.lastCompare.metrics.diffPixels,
    } : null,
    propertyRows: s.lastCompare.propertyRows.length,
    propertyFailures: s.lastCompare.propertyRows.filter((r) => !r.pass).map((r) => r.label),
  };
}

async function main() {
  const serverInfo = await startServer({ port: Number(process.env.MX_PORT || 0), host: '127.0.0.1' });
  console.log(`[gui-smoke] server ${serverInfo.url} (port ${serverInfo.port})`);

  const browser = await launchBrowser();
  const runtimeInfo = await browserRuntimeInfo(browser);
  console.log(`[gui-smoke] browser ${runtimeInfo.version} @ ${runtimeInfo.executablePath}`);

  let page;
  let fatal = null;
  try {
    page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push({ text: msg.text().slice(0, 600), location: msg.location?.url || null });
        console.log(`[browser:error] ${msg.text().slice(0, 300)}`);
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push({ message: err.message, stack: String(err.stack || '').slice(0, 1200) });
      console.log(`[pageerror] ${err.message}`);
    });

    await page.goto(serverInfo.url, { waitUntil: 'load', timeout: 60000 });
    await page.evaluate(() => window.__MX_GUI__.ready);

    // ---- Step 1: runtime badges and project/target catalogue -----------
    const initialDom = await waitFor(async () => {
      const d = await domState(page);
      return d.lottieVersion === '5.12.2' && d.projectItems === 5 && d.targetCards.length === 2 ? d : null;
    }, { timeout: 30000, label: 'GUI ready badges/list' });
    record('runtime badges pin lottie-web 5.12.2 and SMIL availability',
      /5\.12\.2/.test(initialDom.badgeLottie) && initialDom.lottieVersion === '5.12.2' && /SMIL/.test(initialDom.badgeSmil),
      { badgeLottie: initialDom.badgeLottie, badgeSmil: initialDom.badgeSmil, lottieVersion: initialDom.lottieVersion });
    record('project list exposes all five samples and both targets',
      JSON.stringify(initialDom.projectIds) === JSON.stringify(['nested-transforms', 'nonlinear-easing', 'path-morph', 'effect-bake', 'time-remap-nested'])
        && JSON.stringify(initialDom.targetCards) === JSON.stringify(['lottie', 'svg']),
      { projectIds: initialDom.projectIds, targetCards: initialDom.targetCards });

    // ---- Step 2: default landing auto-export (nested -> lottie) --------
    const nestedCmp = await waitCompare(page, 'nested-transforms', 'lottie', 0, 0, 120000);
    observations.nestedLottieT0 = summarizeCompare(nestedCmp);
    await waitBusyIdle(page);
    const nestedDom = await domState(page);
    record('landing auto-export nested-transforms/lottie passes pixel gate',
      nestedCmp.lastCompare.verdict.pass, observations.nestedLottieT0);
    record('landing result renders four metric cards, passing banner, no failed property rows',
      nestedDom.metricCards === 4 && nestedDom.passClass.includes('pass') && nestedDom.failCells === 0 && nestedDom.propRows > 10,
      { metricCards: nestedDom.metricCards, passClass: nestedDom.passClass, failCells: nestedDom.failCells, propRows: nestedDom.propRows });

    // ---- Step 3: effect-bake -> Lottie with real in-browser bake ------
    const effectEpochBefore = await guiEpoch(page);
    await page.evaluate(() => window.__MX_GUI__.selectProjectById('effect-bake'));
    const bakeT0 = await waitCompare(page, 'effect-bake', 'lottie', 0, effectEpochBefore, 300000);
    await waitFor(async () => page.$eval('#btnDownloadAsset', (el) => !el.disabled), { timeout: 15000, label: 'asset download enabled' });
    await waitBusyIdle(page);
    observations.effectLottieT0 = summarizeCompare(bakeT0);
    const bakeDom = await domState(page);
    record('effect-bake/lottie (180-frame browser bake) passes at t=0',
      bakeT0.lastCompare.verdict.pass && bakeT0.lastCompare.propertyRows.length > 5,
      observations.effectLottieT0);
    record('bake card + located CAP_BAKE_PLANNED diagnostic render with root and 180 frames',
      !!bakeDom.bakeText && bakeDom.bakeText.includes('duotoneCard') && bakeDom.bakeText.includes('180')
        && bakeDom.diagText.includes('CAP_BAKE_PLANNED') && bakeDom.diagText.includes('node=duotoneCard'),
      { bakeText: bakeDom.bakeText, diagHasPlan: bakeDom.diagText.includes('CAP_BAKE_PLANNED') });
    record('effect-bake lottie UI shows pass banner, four cards, zero failed property rows, enabled downloads',
      bakeDom.metricCards === 4 && bakeDom.passClass.includes('pass') && bakeDom.failCells === 0
        && !bakeDom.assetDisabled && !bakeDom.reportDisabled && bakeDom.logLines > 0,
      { passClass: bakeDom.passClass, failCells: bakeDom.failCells, propRows: bakeDom.propRows, assetDisabled: bakeDom.assetDisabled });

    // ---- Step 4: arbitrary time at the stale odd bake frame 11/60 -----
    const oddT = 11 / 60;
    const t11EpochBefore = await guiEpoch(page);
    await page.evaluate(async (t) => { await window.__MX_GUI__.setTime(t); }, oddT);
    const bakeT11 = await waitCompare(page, 'effect-bake', 'lottie', oddT, t11EpochBefore, 90000);
    observations.effectLottieT11 = summarizeCompare(bakeT11);
    const oddDom = await domState(page);
    record('GUI seek to t=11/60 (former odd-frame staleness) still passes the calibrated gate',
      bakeT11.lastCompare.verdict.pass && oddDom.failCells === 0 && oddDom.passClass.includes('pass'),
      observations.effectLottieT11);

    // ---- Step 5: switch to native SVG target ---------------------------
    await waitBusyIdle(page);
    const svgEpochBefore = await guiEpoch(page);
    await page.evaluate(() => window.__MX_GUI__.selectTarget('svg'));
    const svgCmp = await waitCompare(page, 'effect-bake', 'svg', oddT, svgEpochBefore, 120000);
    await waitFor(async () => page.$eval('#btnDownloadAsset', (el) => !el.disabled), { timeout: 15000, label: 'svg download enabled' });
    observations.effectSvgT11 = summarizeCompare(svgCmp);
    const svgDom = await domState(page);
    record('effect-bake/svg (native SMIL + duotone filter) passes at t=11/60',
      svgCmp.lastCompare.verdict.pass && svgDom.stageHasSvg && svgDom.failCells === 0
        && svgDom.passClass.includes('pass'),
      observations.effectSvgT11);
    record('SVG stage contains the exact duotone filter and hooked node; CAP_NATIVE_FILTER shown',
      svgDom.filterInStage && svgDom.filterHookInStage && svgDom.diagText.includes('CAP_NATIVE_FILTER'),
      { filterInStage: svgDom.filterInStage, filterHookInStage: svgDom.filterHookInStage, diag: svgDom.diagText.slice(0, 300) });

    // ---- Step 5b: time-remap nested sample -> decision/lossy panel ------
    await waitBusyIdle(page);
    const remapEpochBefore = await guiEpoch(page);
    // The running-state dot must show "running" while the export is in flight.
    const runningDotSeen = page.evaluate(async () => {
      window.__MX_GUI__.selectProjectById('time-remap-nested');
      let saw = false;
      for (let i = 0; i < 40; i += 1) {
        if (document.getElementById('runStateDot').dataset.state === 'running') { saw = true; break; }
        await new Promise((r) => setTimeout(r, 25));
      }
      return saw;
    });
    const remapCmp = await waitCompare(page, 'time-remap-nested', 'svg', 0, remapEpochBefore, 300000);
    await waitBusyIdle(page);
    observations.remapSvgT0 = summarizeCompare(remapCmp);
    const remapDom = await domState(page);
    record('time-remap-nested/svg passes the pixel+property gate at t=0',
      remapCmp.lastCompare.verdict.pass && remapDom.failCells === 0 && remapDom.passClass.includes('pass'),
      observations.remapSvgT0);
    record('running-state indicator transitions running -> ok across the export',
      (await runningDotSeen) === true && remapDom.runState === 'ok' && /导出完成/.test(remapDom.runStateText || ''),
      { finalState: remapDom.runState, text: remapDom.runStateText });
    record('expression-decision panel shows the warpRoot vector-baked decision with a lossy round-trip tag',
      remapDom.decisionCards.length === 1
        && remapDom.decisionCards[0].strategy === 'vector-baked'
        && remapDom.decisionCards[0].node === 'warpRoot'
        && remapDom.decisionCards[0].lossy === true
        && remapDom.decisionCards[0].lostItems >= 1
        && remapDom.diagText.includes('CAP_REMAP_VECTOR_SAMPLED'),
      remapDom.decisionCards);

    // Seek onto a check frame inside the freeze plateau (frame 90 -> t=1.5s);
    // content must stay frozen and the gate must still pass with no anomaly.
    const freezeEpochBefore = await guiEpoch(page);
    const freezeT = 90 / 60;
    await page.evaluate(async (t) => { await window.__MX_GUI__.setTime(t); }, freezeT);
    const freezeCmp = await waitCompare(page, 'time-remap-nested', 'svg', freezeT, freezeEpochBefore, 120000);
    const freezeDom = await domState(page);
    observations.remapSvgFreeze = summarizeCompare(freezeCmp);
    record('time-remap freeze plateau t=1.5s passes and shows no diff-anomaly banner',
      freezeCmp.lastCompare.verdict.pass && freezeDom.anomalyHidden === true && freezeDom.anomalyCards === 0,
      { anomalyHidden: freezeDom.anomalyHidden, anomalyCards: freezeDom.anomalyCards, metrics: observations.remapSvgFreeze.metrics });

    // Switch the same sample to Lottie: decision stays vector-baked (no
    // rasterization needed) and the panel/lossy ledger remain consistent.
    await waitBusyIdle(page);
    const remapLEpochBefore = await guiEpoch(page);
    await page.evaluate(() => window.__MX_GUI__.selectTarget('lottie'));
    const remapLottie = await waitCompare(page, 'time-remap-nested', 'lottie', freezeT, remapLEpochBefore, 300000);
    await waitBusyIdle(page);
    const remapLDom = await domState(page);
    observations.remapLottieFreeze = summarizeCompare(remapLottie);
    record('time-remap-nested/lottie vector-bakes (no PNG) and passes at the freeze frame',
      remapLottie.lastCompare.verdict.pass
        && remapLDom.decisionCards.length === 1
        && remapLDom.decisionCards[0].strategy === 'vector-baked'
        && remapLDom.bakeText === null
        && remapLDom.failCells === 0,
      { decision: remapLDom.decisionCards, bakeText: remapLDom.bakeText, metrics: observations.remapLottieFreeze.metrics });

    // ---- Step 5c: diff-anomaly marker must flag a perturbed capture ------
    const anomalyEpochBefore = await guiEpoch(page);
    await page.evaluate(() => window.__MX_GUI__.__perturbNextCapture());
    await page.evaluate(async (tt) => { await window.__MX_GUI__.setTime(tt); }, freezeT);
    const anomalyCmp = await waitCompare(page, 'time-remap-nested', 'lottie', freezeT, anomalyEpochBefore, 120000);
    const anomalyDom = await domState(page);
    record('perturbed target capture is marked with a visible diff-anomaly banner and outlined metric cards',
      anomalyCmp.lastCompare.verdict.pass === false
        && anomalyDom.anomalyHidden === false
        && /差异异常/.test(anomalyDom.anomalyText)
        && anomalyDom.anomalyCards >= 1
        && anomalyDom.passClass.includes('fail'),
      { anomalyText: anomalyDom.anomalyText.slice(0, 200), anomalyCards: anomalyDom.anomalyCards, pass: anomalyCmp.lastCompare.verdict.pass });
    await page.screenshot({ path: SHOT_FAIL, fullPage: true });

    // Main evidence screenshot (passing SVG result).
    await page.screenshot({ path: SHOT_MAIN, fullPage: true });
    record('main GUI screenshot written', fs.existsSync(SHOT_MAIN), path.relative(REPO_ROOT, SHOT_MAIN));

    // ---- Step 6: invalid JSON must surface in the UI banner ------------
    await page.evaluate(() => { document.querySelector('.json-editor').open = true; });
    await page.$eval('#jsonEditor', (el) => { el.value = '{not valid json'; });
    await page.click('#btnApplyJson');
    const jsonErr = await waitFor(async () => {
      const d = await domState(page);
      return !d.errorHidden && d.errorText.includes('JSON 解析失败') ? d : null;
    }, { timeout: 15000, label: 'invalid JSON error banner' });
    record('invalid project JSON surfaces a visible located-style error banner',
      !jsonErr.errorHidden && jsonErr.errorText.length > 20,
      { errorText: jsonErr.errorText.slice(0, 240) });
    await page.screenshot({ path: SHOT_JSON, fullPage: true });
    record('JSON-error screenshot written', fs.existsSync(SHOT_JSON), path.relative(REPO_ROOT, SHOT_JSON));

    // ---- Final DOM sanity: no page errors happened --------------------
    record('no uncaught page errors during the whole GUI session', pageErrors.length === 0, pageErrors);
  } catch (err) {
    fatal = err;
    console.error('[gui-smoke] fatal:', err);
    if (page) {
      try { await page.screenshot({ path: SHOT_FAIL, fullPage: true }); } catch { /* screenshot best effort */ }
    }
    record('GUI smoke driver completed without fatal exception', false, String(err?.stack || err));
  } finally {
    const passed = failures.length === 0 && pageErrors.length === 0 && !fatal;
    const report = {
      generatedAt: new Date().toISOString(),
      passed,
      failures,
      fatal: fatal ? String(fatal.stack || fatal) : null,
      runtime: { ...runtimeInfo, launchOptions: 'src/runtime/browser.js launchOptions()' },
      driver: { node: process.version, platform: process.platform, arch: process.arch, serverUrl: serverInfo.url },
      steps,
      observations,
      pageErrors,
      consoleErrors: consoleErrors.slice(-50),
      screenshots: [SHOT_MAIN, SHOT_JSON, SHOT_FAIL].filter((f) => fs.existsSync(f)).map((f) => path.relative(REPO_ROOT, f)),
    };
    fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2));
    console.log(`[gui-smoke] wrote ${path.relative(REPO_ROOT, REPORT_FILE)}`);
    try { await browser.close(); } catch { /* ignore */ }
    await new Promise((resolve) => serverInfo.server.close(resolve));
    console.log(passed ? 'GUI_SMOKE_PASS' : 'GUI_SMOKE_FAIL');
    process.exitCode = passed ? 0 : 1;
  }
}

main().catch((err) => {
  console.error('[gui-smoke] outer fatal:', err);
  process.exit(1);
});

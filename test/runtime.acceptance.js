// Reproducible independent-runtime acceptance.
// Starts the Motion Exchange static server, drives the provisioned arm64
// Chromium via Puppeteer (src/runtime/browser.js resolves the pinned
// rootless runtime), runs test/harness.html which exercises all samples x
// targets at their check frames, then writes:
//   test/reports/runtime-report.json   (full numeric + property report)
//   test/reports/artifacts/*.png        (reference / target / heatmap)
//   docs/runtime-support.json           (version + actual support scope)
// Exits non-zero when any case fails.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startServer, REPO_ROOT } from '../src/server.js';
import { launchBrowser, browserRuntimeInfo } from '../src/runtime/browser.js';
import { capabilityEvidenceSkeleton } from '../src/core/capabilities.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPORT_DIR = path.join(HERE, 'reports');
const ARTIFACT_DIR = path.join(REPORT_DIR, 'artifacts');
const DOCS_DIR = path.join(REPO_ROOT, 'docs');

fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
fs.mkdirSync(DOCS_DIR, { recursive: true });

const consoleMessages = [];
const pageErrors = [];

function dataUrlToBuffer(dataUrl) {
  const comma = dataUrl.indexOf(',');
  return Buffer.from(dataUrl.slice(comma + 1), 'base64');
}

async function main() {
  const serverInfo = await startServer({ port: Number(process.env.MX_PORT || 0), host: '127.0.0.1' });
  console.log(`[acceptance] server ${serverInfo.url} (port ${serverInfo.port})`);

  const browser = await launchBrowser();
  const runtimeInfo = await browserRuntimeInfo(browser);
  console.log(`[acceptance] browser ${runtimeInfo.version} @ ${runtimeInfo.executablePath}`);

  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  page.on('console', (msg) => {
    const text = msg.text();
    consoleMessages.push({ type: msg.type(), text });
    if (msg.type() === 'error') console.log(`[browser:error] ${text}`);
  });
  page.on('pageerror', (err) => {
    pageErrors.push({ message: err.message, stack: String(err.stack || '').slice(0, 1200) });
    console.log(`[pageerror] ${err.message}`);
  });

  const harnessUrl = `${serverInfo.url}test/harness.html`;
  console.log(`[acceptance] opening ${harnessUrl}`);
  await page.goto(harnessUrl, { waitUntil: 'load', timeout: 60000 });

  // The harness kicks off window.__MX_RUN__ at module eval; await its result.
  const report = await page.evaluate(async () => {
    if (!window.__MX_RUN__) throw new Error('harness module did not start (check /test/harness.js loading)');
    return await window.__MX_RUN__;
  });

  console.log(`[acceptance] harness finished: ${JSON.stringify(report.summary)}`);

  // Artifact PNGs for one representative moment per case.
  const artifacts = [];
  for (const c of report.cases) {
    try {
      const art = await page.evaluate(async (key) => window.__MX_CAPTURE_ARTIFACTS__(key, 0), c.key);
      const base = c.key.replace(/[^a-z0-9]+/gi, '-');
      const files = {
        ref: path.join(ARTIFACT_DIR, `${base}.ref.png`),
        target: path.join(ARTIFACT_DIR, `${base}.target.png`),
        heat: path.join(ARTIFACT_DIR, `${base}.heat.png`),
      };
      fs.writeFileSync(files.ref, dataUrlToBuffer(art.refPng));
      fs.writeFileSync(files.target, dataUrlToBuffer(art.targetPng));
      fs.writeFileSync(files.heat, dataUrlToBuffer(art.heatPng));
      artifacts.push({
        caseKey: c.key, t: art.t,
        metrics: art.metrics,
        files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, path.relative(REPO_ROOT, v)])),
      });
      console.log(`[acceptance] artifacts ${c.key} t=${art.t.toFixed(3)} MAE=${art.metrics.mae.toFixed(2)} diff%=${(art.metrics.diffRatio * 100).toFixed(2)}`);
    } catch (err) {
      console.log(`[acceptance] artifact capture failed for ${c.key}: ${err.message}`);
      artifacts.push({ caseKey: c.key, error: err.message });
    }
  }

  const fullReport = {
    ...report,
    runtime: { ...runtimeInfo, launchOptions: 'src/runtime/browser.js launchOptions()' },
    driver: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      serverUrl: serverInfo.url,
      harnessUrl,
      consoleErrors: consoleMessages.filter((m) => m.type === 'error').slice(-50),
      pageErrors,
      artifacts,
    },
  };
  fs.writeFileSync(path.join(REPORT_DIR, 'runtime-report.json'), JSON.stringify(fullReport, null, 2));
  console.log(`[acceptance] wrote ${path.relative(REPO_ROOT, path.join(REPORT_DIR, 'runtime-report.json'))}`);

  // Reproducible support scope document (machine-readable).
  const support = capabilityEvidenceSkeleton();
  support.generatedAt = new Date().toISOString();
  support.runtime = {
    browser: runtimeInfo.version,
    executablePath: runtimeInfo.executablePath,
    provisioned: runtimeInfo.provisioned,
    userAgent: report.probe.userAgent,
    node: process.version,
    arch: process.arch,
  };
  support.probe = report.probe;
  support.thresholds = 'src/core/thresholds.js (DEFAULT_PIXEL_THRESHOLDS + per-case overrides)';
  support.cases = report.cases.map((c) => ({
    key: c.key,
    projectId: c.projectId,
    target: c.target,
    runtime: c.runtime,
    pass: c.pass,
    error: c.error,
    checkFrames: c.checkFrames,
    moments: c.times.map((t) => ({
      t: t.t, frame: t.frame,
      pixelPass: t.pixelPass, pixelFailures: t.pixelFailures,
      metrics: t.metrics,
      property: t.propertySummary,
      propertyFailures: t.propertyRows.filter((r) => !r.pass).map((r) => ({ label: r.label, delta: r.maxDelta ?? r.delta, failures: r.failures })),
    })),
    bakes: c.bakes,
    diagnostics: c.diagnostics,
  }));
  support.summary = report.summary;
  fs.writeFileSync(path.join(DOCS_DIR, 'runtime-support.json'), JSON.stringify(support, null, 2));
  console.log(`[acceptance] wrote docs/runtime-support.json`);

  await browser.close();
  await new Promise((resolve) => serverInfo.server.close(resolve));

  const failedCases = report.cases.filter((c) => !c.pass);
  if (pageErrors.length > 0) {
    console.log(`[acceptance] FAIL: ${pageErrors.length} page error(s)`);
    process.exitCode = 1;
  }
  if (failedCases.length > 0) {
    console.log(`[acceptance] FAIL: ${failedCases.length}/${report.cases.length} cases did not pass:`);
    for (const c of failedCases) {
      console.log(`  - ${c.key}${c.error ? ` ERROR ${c.error.message}` : ''}`);
      for (const t of c.times.filter((x) => !x.pixelPass || x.propertySummary.failed > 0)) {
        console.log(`    t=${t.t}: pixel=${t.pixelPass} [${t.pixelFailures.join('; ')}] props=${t.propertySummary.failed} failed`);
        for (const pr of t.propertyRows.filter((r) => !r.pass).slice(0, 20)) {
          console.log(`      PROP ${pr.label} delta=${pr.maxDelta ?? pr.delta} ${pr.failures?.join(' | ') || ''}`);
        }
      }
    }
    process.exitCode = 1;
  } else {
    console.log(`[acceptance] ALL ${report.summary.passedCases} CASES PASS across ${report.summary.totalMoments} moments, ${report.summary.totalPropertyRows} property row checks`);
  }
}

main().catch((err) => {
  console.error('[acceptance] fatal:', err);
  process.exit(1);
});

// Node driver for the output-strategy decision experiment.
//
// Starts the loopback static server, launches the pinned provisioned
// Chromium, opens test/decision-experiment.html, awaits window.__MX_EXP__
// (real lottie-web 5.12.2 + Blink SMIL pixel measurements vs the Canvas2D
// reference) and writes:
//   test/reports/decision-experiment.json   raw code-computed evidence
//   test/reports/decision-experiment.md     human-readable trade-off table
// All deviation and size figures originate in the browser run; this script
// only relays and tabulates them. It never invents a number.
//
// Usage: node scripts/decision-experiment.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startServer, REPO_ROOT } from '../src/server.js';
import { launchBrowser, browserRuntimeInfo } from '../src/runtime/browser.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPORT_DIR = path.join(REPO_ROOT, 'test', 'reports');
fs.mkdirSync(REPORT_DIR, { recursive: true });

const pageErrors = [];

function bytesLabel(n) {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} B`;
}

function renderMarkdown(report) {
  const lines = [];
  lines.push('# 动画输出策略决策实验 (output-strategy decision experiment)');
  lines.push('');
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push(`Project: ${report.project.id} (${report.project.fps}fps, ${report.project.duration}s, check frames ${report.project.checkFrames.join(', ')})`);
  lines.push(`Real runtimes: lottie-web ${report.runtime.lottie} (SVG renderer) + Blink native SMIL on ${report.runtime.userAgent}`);
  lines.push('');
  lines.push('Reference side is the isomorphic Canvas2D renderer; target pixels are captured from the real players.');
  lines.push('MAE/RMSE are per-channel 0..255; maxChannel is the largest single-channel delta; diffRatio is the fraction of pixels that differ at all.');
  lines.push('');
  lines.push('| target | strategy | grid fps | content bytes | on-grid MAE/maxCh | OFF-grid MAE/maxCh | OFF-grid maxChannel | diffRatio max | editability retained |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const s of report.strategies) {
    lines.push([
      s.target,
      s.strategy,
      s.sampleFps,
      bytesLabel(s.contentBytes),
      `${s.onGrid.maeMax.toFixed(3)} / ${s.onGrid.maxChannel}`,
      `${s.offGrid.maeMax.toFixed(3)} / ${s.offGrid.maxChannel}`,
      s.offGrid.maxChannel,
      `${(s.aggregate.diffRatioMax * 100).toFixed(2)}%`,
      s.editability,
    ].join(' | '));
  }
  lines.push('');
  lines.push(`On-grid = ${report.probe.onGridFrames} authored check frames (exact samples on every grid).`);
  lines.push(`Off-grid = ${report.probe.offGridFrames} +0.25/+0.5 frame probes that land between grid samples; their deviation is the interpolation cost of a coarser grid. ${report.probe.note}.`);
  lines.push('');
  lines.push('## Per-frame maxChannel (freeze plateau spans t=1.0s..2.0s; * = off-grid probe)');
  lines.push('');
  const onGrid = new Set(report.project.checkFrames.map((f) => (f / report.project.fps).toFixed(6)));
  const header = ['strategy', ...report.strategies[0].perFrame.map((f) => `t=${f.t.toFixed(3)}${onGrid.has(f.t.toFixed(6)) ? '' : '*'}`)].join(' | ');
  lines.push(`| ${header} |`);
  lines.push(`| ${report.strategies[0].perFrame.map(() => '---').join(' | ')} |`);
  for (const s of report.strategies) {
    const label = `${s.target}:${s.strategy}@${s.sampleFps}`;
    lines.push(`| ${[label, ...s.perFrame.map((f) => f.maxChannel)].join(' | ')} |`);
  }
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const serverInfo = await startServer({ port: Number(process.env.MX_PORT || 0), host: '127.0.0.1' });
  console.log(`[decision] server ${serverInfo.url}`);
  const browser = await launchBrowser();
  const runtimeInfo = await browserRuntimeInfo(browser);
  console.log(`[decision] browser ${runtimeInfo.version}`);

  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  page.on('pageerror', (err) => {
    pageErrors.push({ message: err.message, stack: String(err.stack || '').slice(0, 1200) });
    console.log(`[pageerror] ${err.message}`);
  });

  const url = `${serverInfo.url}test/decision-experiment.html`;
  await page.goto(url, { waitUntil: 'load', timeout: 60000 });
  const report = await page.evaluate(async () => {
    if (!window.__MX_EXP__) throw new Error('experiment module did not start');
    return await window.__MX_EXP__;
  });

  if (pageErrors.length > 0) {
    report.pageErrors = pageErrors;
  }
  report.driver = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    browser: runtimeInfo.version,
    executablePath: runtimeInfo.executablePath,
  };

  const jsonPath = path.join(REPORT_DIR, 'decision-experiment.json');
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  console.log(`[decision] wrote ${path.relative(REPO_ROOT, jsonPath)}`);

  const mdPath = path.join(REPORT_DIR, 'decision-experiment.md');
  fs.writeFileSync(mdPath, renderMarkdown(report));
  console.log(`[decision] wrote ${path.relative(REPO_ROOT, mdPath)}`);

  for (const s of report.strategies) {
    const a = s.aggregate;
    console.log(
      `[decision] ${s.target.padEnd(6)} ${s.strategy.padEnd(13)} @${String(s.sampleFps).padStart(2)}fps`
      + `  bytes=${String(s.contentBytes).padStart(9)}`
      + `  onGridMaxCh=${String(s.onGrid.maxChannel).padStart(3)} offGridMaxCh=${String(s.offGrid.maxChannel).padStart(3)}`
      + `  offGridMAE=${s.offGrid.maeMax.toFixed(3)} diff%=${(a.diffRatioMax * 100).toFixed(2)}`,
    );
  }

  await browser.close();
  await new Promise((r) => serverInfo.server.close(r));

  if (pageErrors.length > 0) {
    console.error(`[decision] FAIL: ${pageErrors.length} page error(s)`);
    process.exit(1);
  }
  console.log('[decision] DECISION_EXPERIMENT_OK');
}

main().catch((err) => {
  console.error('[decision] fatal:', err);
  process.exit(1);
});

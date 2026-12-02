#!/usr/bin/env node
// Motion Exchange CLI — auxiliary entry point. The primary product entry is
// the graphical workbench served by `serve` (or `npm start`) at
// http://127.0.0.1:4173/. This CLI only assists with serving, checking the
// environment, exporting assets and building the deliverable asset tree.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { PROJECTS, getProject } from './core/projects.js';
import { listTargets } from './core/capabilities.js';
import { CompileError } from './core/model.js';
import { exportAsset } from './compile/index.js';
import { createNodeRasterizer } from './node/raster.js';
import { startServer, REPO_ROOT } from './server.js';
import { resolveChromeBin, chromeLibraryPath, runtimeDir } from './runtime/browser.js';

const VERSION = '1.0.0';

function printHelp() {
  console.log(`
Motion Exchange (动画交换台) v${VERSION}

图形入口 (推荐):
  npm start                 启动动画交换编辑界面并打开 http://127.0.0.1:4173/

命令行 (辅助):
  serve [--port 4173]                 启动 GUI / harness 静态服务器
  list                                列出内置样例项目与目标格式
  doctor                              检查 Node / lottie-web / 光栅器 / 独立浏览器运行时
  export <projectId|project.json> --target lottie|svg [--out dir]
                                     [--no-bake] [--bake-fps 60]
                                     [--sample-fps 60] [--raster-bake]
  build-assets [--out dist/assets]    构建全部样例 × 全部目标到 dist/
  help                                显示本帮助

测试:
  npm test                 单元 / 编译器 / 差异度量
  npm run test:runtime     Puppeteer + 独立 Chromium 运行时验收
  npm run test:gui         图形界面端到端冒烟
`);
}

function parseOptions(argv) {
  const opts = { positional: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next == null || next.startsWith('--')) {
        opts.flags[key] = true;
      } else {
        opts.flags[key] = next;
        i += 1;
      }
    } else {
      opts.positional.push(a);
    }
  }
  return opts;
}

function loadProjectArg(arg) {
  if (arg && fs.existsSync(arg) && fs.statSync(arg).isFile()) {
    const text = fs.readFileSync(arg, 'utf8');
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new Error(`无法解析项目 JSON ${arg}: ${err.message}`);
    }
  }
  const project = getProject(arg || '');
  if (!project) {
    throw new Error(`未知项目 id "${arg}"。内置项目: ${PROJECTS.map((p) => p.id).join(', ')}；也可以传入 .json 文件路径。`);
  }
  return project;
}

function formatDiagnostic(d) {
  const loc = d.loc?.nodeId ? ` @${d.loc.nodeId}${d.loc.path ? ` (${d.loc.path})` : ''}` : (d.loc?.path ? ` @${d.loc.path}` : '');
  const time = d.loc?.time != null ? ` [t=${d.loc.time}s]` : '';
  return `  [${d.severity.toUpperCase()}] ${d.code}${loc}${time}: ${d.message}`;
}

function printReportSummary(result) {
  const r = result.report;
  const bySeverity = { error: 0, warning: 0, info: 0 };
  for (const d of r.diagnostics) bySeverity[d.severity] = (bySeverity[d.severity] || 0) + 1;
  console.log(`  目标: ${r.targetLabel}`);
  console.log(`  产物: ${result.filename} (${r.contentBytes} bytes)`);
  console.log(`  诊断: ${bySeverity.error} error / ${bySeverity.warning} warning / ${bySeverity.info} info`);
  for (const d of r.diagnostics) console.log(formatDiagnostic(d));
  for (const b of r.bakes) {
    console.log(`  烘焙子树 ${b.rootId}: ${b.frameCount} 帧 @${b.fps}fps, crop={x:${b.crop.x},y:${b.crop.y},w:${b.crop.w},h:${b.crop.h}}, PNG ≈ ${(b.pngBytes / 1024).toFixed(0)} KB`);
  }
}

async function cmdServe(opts) {
  const port = Number(opts.flags.port || process.env.MX_PORT || 4173);
  const { url, server } = await startServer({ port });
  console.log('');
  console.log('  Motion Exchange · 动态图形资产编译器 / 动画交换台');
  console.log(`  图形入口 (在浏览器打开): ${url}`);
  console.log(`  健康检查:                 ${url}api/health`);
  console.log(`  内置样例 ${PROJECTS.length} 个 × 目标 ${listTargets().length} 个 (lottie / svg)`);
  console.log('  按 Ctrl+C 停止服务器。');
  console.log('');
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function cmdList() {
  console.log('\n内置项目 (内部可编辑模型 motion-exchange@1):');
  for (const p of PROJECTS) {
    const frames = p.checkFrames?.length ?? 0;
    console.log(`  ${p.id.padEnd(20)} ${p.width}x${p.height}@${p.fps}fps ${p.duration.toFixed(2)}s checkFrames=${frames}`);
    console.log(`  ${"".padEnd(20)} ${p.name}`);
    console.log(`  ${"".padEnd(20)} ${p.description || ''}`);
  }
  console.log('\n目标格式 (真实播放器):');
  for (const t of listTargets()) {
    console.log(`  ${t.id.padEnd(8)} ${t.label}`);
    console.log(`  ${"".padEnd(8)} runtime: ${t.runtime.player} ${t.runtime.version}`);
  }
  console.log('');
}

async function cmdDoctor() {
  console.log('Motion Exchange doctor\n');
  console.log(`  node:           ${process.version} (${process.platform}-${process.arch})`);
  console.log(`  repo:           ${REPO_ROOT}`);

  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'node_modules/lottie-web/package.json'), 'utf8'));
    console.log(`  lottie-web:     ${pkg.version} (pinned target runtime)`);
  } catch {
    console.log('  lottie-web:     MISSING — run npm install');
  }

  try {
    const { createCanvas } = await import('@napi-rs/canvas');
    const c = createCanvas(8, 8);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(0, 0, 8, 8);
    const url = c.toDataURL('image/png');
    console.log(`  @napi-rs/canvas: OK (png data-url ${url.length} chars)`);
  } catch (err) {
    console.log(`  @napi-rs/canvas: FAIL — ${err.message}`);
  }

  try {
    const bin = resolveChromeBin();
    const env = { ...process.env };
    if (fs.existsSync(path.join(runtimeDir(), 'root'))) {
      env.LD_LIBRARY_PATH = `${chromeLibraryPath()}${env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : ''}`;
    }
    const version = execFileSync(bin, ['--version'], { env, encoding: 'utf8' }).trim();
    console.log(`  chromium:        ${version}`);
    console.log(`  binary:          ${bin}`);
  } catch (err) {
    console.log(`  chromium:        NOT READY (${err.message.split('\n')[0]})`);
    console.log('                   run `npm run setup:runtime` to provision the arm64 runtime');
  }

  console.log('\n能力检查 (样例 × 目标):');
  const { checkExport } = await import('./core/capabilities.js');
  for (const p of PROJECTS) {
    for (const t of listTargets()) {
      const check = checkExport(p, t.id);
      const errors = check.diagnostics.filter((d) => d.severity === 'error').length;
      const warnings = check.diagnostics.filter((d) => d.severity === 'warning').length;
      console.log(`  ${p.id.padEnd(20)} -> ${t.id.padEnd(7)} errors=${errors} warnings=${warnings} bakePlans=${check.bakePlan.length}`);
    }
  }
  console.log('\n图形入口: npm start  →  http://127.0.0.1:4173/\n');
}

async function cmdExport(opts) {
  const [projectArg] = opts.positional;
  if (!projectArg) {
    console.error('用法: motion-exchange export <projectId|project.json> --target lottie|svg [--out dir] [--no-bake]');
    process.exit(2);
  }
  const target = String(opts.flags.target || '').toLowerCase();
  if (target !== 'lottie' && target !== 'svg') {
    console.error('--target 必须是 lottie 或 svg');
    process.exit(2);
  }
  const outDir = path.resolve(REPO_ROOT, String(opts.flags.out || 'dist/exports'));
  fs.mkdirSync(outDir, { recursive: true });

  const project = loadProjectArg(projectArg);
  const bake = opts.flags['no-bake'] !== true && opts.flags.bake !== false;
  const bakeFps = Number(opts.flags['bake-fps'] || project.fps || 60);
  // Vector re-sample grid for remapped/frame-composed tracks; defaults to the
  // project fps. --raster-bake forces the remap subtree to a PNG sequence.
  const sampleFps = Number(opts.flags['sample-fps'] || project.fps || 60);
  const vectorBake = opts.flags['raster-bake'] !== true;

  console.log(`导出 ${project.id} -> ${target} (bake=${bake}, bakeFps=${bakeFps}, sampleFps=${sampleFps}, vectorBake=${vectorBake})`);
  try {
    const result = await exportAsset(project, target, {
      bake,
      bakeFps,
      sampleFps,
      vectorBake,
      rasterizer: createNodeRasterizer(),
      onProgress: (e) => {
        if (e.phase === 'bake') {
          process.stderr.write(`\r  烘焙 ${e.rootId}: ${e.done}/${e.total} 帧`);
          if (e.done === e.total) process.stderr.write('\n');
        }
      },
    });
    const assetPath = path.join(outDir, result.filename);
    const reportPath = path.join(outDir, `${project.id}.${target}.report.json`);
    fs.writeFileSync(assetPath, result.content, 'utf8');
    fs.writeFileSync(reportPath, JSON.stringify(result.report, null, 2), 'utf8');
    printReportSummary(result);
    console.log(`\n  已写入: ${assetPath}`);
    console.log(`  报告:   ${reportPath}\n`);
  } catch (err) {
    if (err instanceof CompileError) {
      console.error('\n导出被能力/校验诊断阻止:');
      for (const d of err.diagnostics) console.error(formatDiagnostic(d));
      process.exit(1);
    }
    console.error(`\n导出失败: ${err?.stack || err?.message || err}`);
    process.exit(1);
  }
}

async function cmdBuildAssets(opts) {
  const outDir = path.resolve(REPO_ROOT, String(opts.flags.out || 'dist/assets'));
  const reportDir = path.join(path.dirname(outDir), 'reports');
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(reportDir, { recursive: true });
  const rasterizer = createNodeRasterizer();
  const manifest = [];

  console.log(`构建全部资产 -> ${outDir}\n`);
  for (const project of PROJECTS) {
    for (const target of ['svg', 'lottie']) {
      const result = await exportAsset(project, target, {
        rasterizer,
        onProgress: (e) => {
          if (e.phase === 'bake') process.stderr.write(`\r  ${project.id}->${target} bake ${e.rootId} ${e.done}/${e.total}`);
        },
      });
      if (process.stderr.isTTY) process.stderr.write('\n');
      fs.writeFileSync(path.join(outDir, result.filename), result.content, 'utf8');
      const reportFile = `${project.id}.${target}.report.json`;
      fs.writeFileSync(path.join(reportDir, reportFile), JSON.stringify(result.report, null, 2), 'utf8');
      const counts = { error: 0, warning: 0, info: 0 };
      for (const d of result.report.diagnostics) counts[d.severity] += 1;
      manifest.push({
        projectId: project.id,
        projectName: project.name,
        target,
        filename: result.filename,
        bytes: result.report.contentBytes,
        diagnostics: counts,
        bakes: result.report.bakes,
        report: `../reports/${reportFile}`,
      });
      console.log(`  ${project.id.padEnd(20)} ${target.padEnd(7)} ${result.filename.padEnd(28)} ${String(result.report.contentBytes).padStart(9)} B  diag ${counts.error}E/${counts.warning}W`);
    }
  }
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify({
    generatedAt: new Date().toISOString(),
    generator: 'motion-exchange cli build-assets',
    assets: manifest,
  }, null, 2), 'utf8');
  console.log(`\n  清单: ${path.join(outDir, 'manifest.json')}`);
  console.log(`  报告: ${reportDir}\n`);
}

async function main() {
  const opts = parseOptions(args);
  const command = opts.positional[0] || 'serve';
  const rest = opts.positional.slice(1);
  const subOpts = { ...opts, positional: rest };

  switch (command) {
    case 'serve':
    case 'start':
      await cmdServe(opts);
      break;
    case 'list':
      cmdList();
      break;
    case 'doctor':
      await cmdDoctor();
      break;
    case 'export':
      await cmdExport(subOpts);
      break;
    case 'build-assets':
    case 'build':
      await cmdBuildAssets(subOpts);
      break;
    case 'help':
    case '--help':
    case '-h':
      printHelp();
      break;
    default:
      console.error(`未知命令: ${command}\n`);
      printHelp();
      process.exit(2);
  }
}

const args = process.argv.slice(2);

main().catch((err) => {
  console.error(`致命错误: ${err?.stack || err?.message || err}`);
  process.exit(1);
});

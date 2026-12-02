// Motion Exchange workbench (graphical entry point).
// Drives the SAME isomorphic pipeline as the CLI and acceptance harness:
// capability check -> optional browser-side minimal-subtree bake -> compile
// -> real target player (lottie-web UMD / native SMIL) -> frame capture ->
// actual pixel metrics + runtime property readback. All errors surface in
// the UI banner and log.

import { PROJECTS } from '../src/core/projects.js';
import { listTargets } from '../src/core/capabilities.js';
import { validateProject, CompileError } from '../src/core/model.js';
import { exportAsset } from '../src/compile/index.js';
import { metricsPassThresholds } from '../src/core/diff.js';
import { thresholdsFor } from '../src/core/thresholds.js';
import { DEFAULT_CHECK_TIMES } from '../src/core/time.js';
import { renderFrame } from '../src/core/render.js';
import * as cap from './capture.js';

const $ = (id) => document.getElementById(id);
const W = 960;
const H = 600;

const state = {
  project: PROJECTS[0],
  targetId: 'lottie',
  result: null,
  anim: null,
  svgEl: null,
  t: 0,
  playing: false,
  raf: null,
  lastTs: 0,
  exportToken: 0,
  compareToken: 0,
  compareEpoch: 0,
  compareTimer: null,
  busy: false,
  lastCompare: null,
};

const initialReady = (async function init() {
  initRuntimeBadges();
  renderProjectList();
  renderTargetCards();
  bindControls();
  selectProject(PROJECTS[0], { autoExport: true });
})();

window.__MX_GUI__ = {
  state,
  ready: initialReady,
  runExport: () => runExport(),
  setTime: (t) => { setTime(Number(t), true); return runComparison(); },
  selectProjectById: (id) => {
    const p = PROJECTS.find((x) => x.id === id);
    if (!p) throw new Error(`unknown project ${id}`);
    return selectProject(p, { autoExport: true });
  },
  selectTarget: (id) => selectTarget(id),
  // Test-only: inject a synthetic pixel perturbation into the next target
  // capture so the diff-anomaly marker can be exercised without depending on
  // a naturally failing (cross-rasterizer-flaky) sample. Resets after one use.
  __perturbNextCapture: () => { state.perturbNextCapture = true; },
  snapshot: () => ({
    projectId: state.project.id,
    targetId: state.targetId,
    t: state.t,
    busy: state.busy,
    compareEpoch: state.compareEpoch,
    hasResult: !!state.result,
    lastCompare: state.lastCompare ? {
      t: state.lastCompare.t,
      metrics: state.lastCompare.metrics,
      verdict: state.lastCompare.verdict,
      propertyRows: state.lastCompare.rows.map((r) => ({
        label: r.label, pass: r.pass,
        delta: r.delta ?? (r.kind === 'matrix' ? Math.max(...r.componentRows.map((c) => c.delta)) : null),
      })),
    } : null,
    diagnostics: state.result?.report?.diagnostics ?? null,
  }),
};

// --------------------------------------------------------------------------
// Logging / errors
// --------------------------------------------------------------------------

function log(message, kind = '') {
  const el = $('log');
  const line = document.createElement('div');
  if (kind) line.className = `log-${kind}`;
  const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  line.textContent = `[${stamp}] ${message}`;
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
  while (el.children.length > 200) el.removeChild(el.firstChild);
}

function showError(err, context = '操作失败') {
  const banner = $('errorBanner');
  const text = $('errorText');
  let message = err?.message || String(err);
  if (err instanceof CompileError && err.diagnostics?.length) {
    message = `${context}：\n${err.diagnostics
      .filter((d) => d.severity === 'error')
      .map((d) => `• [${d.code}]${d.loc?.nodeId ? ` @${d.loc.nodeId}` : ''} ${d.message}`)
      .join('\n')}`;
  } else if (err?.diagnostics) {
    message = `${context}：\n${err.diagnostics.map((d) => `• [${d.code}] ${d.message}`).join('\n')}`;
  } else if (err?.stack) {
    message = `${context}：${message}\n${err.stack.split('\n').slice(1, 4).join('\n')}`;
  }
  text.textContent = message;
  banner.hidden = false;
  log(message.split('\n')[0], 'err');
}

window.addEventListener('error', (e) => showError(e.error || new Error(e.message), '页面运行异常'));
window.addEventListener('unhandledrejection', (e) => showError(e.reason || new Error('unhandled rejection'), '异步异常'));

$('btnDismissError').addEventListener('click', () => { $('errorBanner').hidden = true; });

// --------------------------------------------------------------------------
// Runtime badges
// --------------------------------------------------------------------------

function initRuntimeBadges() {
  const lottieVersion = window.lottie?.version || null;
  const badgeL = $('badgeLottie');
  if (lottieVersion) {
    badgeL.textContent = `lottie-web ${lottieVersion} · UMD 真实播放器`;
    badgeL.className = `badge ${lottieVersion === '5.12.2' ? 'ok' : 'bad'}`;
  } else {
    badgeL.textContent = 'lottie-web 未加载（/vendor/lottie.js）';
    badgeL.className = 'badge bad';
  }
  const svgNS = 'http://www.w3.org/2000/svg';
  const smilOk = typeof SVGSVGElement !== 'undefined'
    && typeof SVGSVGElement.prototype.setCurrentTime === 'function'
    && !!document.createElementNS(svgNS, 'animateTransform');
  const badgeS = $('badgeSmil');
  badgeS.textContent = smilOk ? '原生 SMIL / SVG2 可用（Chromium）' : 'SMIL 不可用';
  badgeS.className = `badge ${smilOk ? 'ok' : 'bad'}`;
  fetch('/api/health').then((r) => r.json()).then((h) => {
    $('badgeServer').textContent = `本地服务 · lottie ${h.lottieVersion || '?'}`;
  }).catch(() => { /* static file opening still works for some flows */ });
  log(`GUI 初始化：lottie-web=${lottieVersion || 'missing'}，SMIL=${smilOk}`);
}

// --------------------------------------------------------------------------
// Project / target selection UI
// --------------------------------------------------------------------------

function renderProjectList() {
  const list = $('projectList');
  list.innerHTML = '';
  for (const p of PROJECTS) {
    const btn = document.createElement('button');
    btn.className = 'project-item';
    btn.dataset.id = p.id;
    btn.setAttribute('role', 'listitem');
    btn.innerHTML = '';
    const name = document.createElement('div');
    name.className = 'pi-name';
    const nameTxt = document.createElement('span');
    nameTxt.textContent = p.name;
    const idTxt = document.createElement('span');
    idTxt.className = 'pi-id';
    idTxt.textContent = p.id;
    name.append(nameTxt, idTxt);
    const desc = document.createElement('div');
    desc.className = 'pi-desc';
    desc.textContent = p.description || '';
    btn.append(name, desc);
    btn.addEventListener('click', () => selectProject(p, { autoExport: true }));
    list.appendChild(btn);
  }
}

function renderTargetCards() {
  const wrap = $('targetCards');
  wrap.innerHTML = '';
  for (const t of listTargets()) {
    const card = document.createElement('button');
    card.className = 'target-card';
    card.dataset.target = t.id;
    const title = document.createElement('div');
    title.className = 'tc-title';
    const radio = document.createElement('span');
    radio.className = 'tc-radio';
    const titleTxt = document.createElement('span');
    titleTxt.textContent = t.label;
    title.append(radio, titleTxt);
    const rt = document.createElement('div');
    rt.className = 'tc-runtime';
    rt.textContent = `${t.runtime.player} ${t.runtime.version}`;
    const ul = document.createElement('ul');
    for (const [k, v] of Object.entries(t.capabilities).slice(0, 6)) {
      const li = document.createElement('li');
      li.textContent = `${k}: ${v}`;
      ul.appendChild(li);
    }
    card.append(title, rt, ul);
    card.addEventListener('click', () => selectTarget(t.id));
    wrap.appendChild(card);
  }
  updateTargetCards();
}

function updateTargetCards() {
  for (const card of document.querySelectorAll('.target-card')) {
    card.classList.toggle('active', card.dataset.target === state.targetId);
  }
  $('targetStageLabel').textContent = state.result
    ? `${state.result.report.runtime.player} ${state.result.report.runtime.version}`
    : '未加载';
}

function selectTarget(id) {
  if (id !== 'lottie' && id !== 'svg') return;
  state.targetId = id;
  updateTargetCards();
  log(`选择目标格式：${id}`);
  if (state.project) runExport();
}

function selectProject(project, { autoExport = false } = {}) {
  state.project = project;
  state.t = 0;
  state.result = null;
  destroyTargetPlayer();
  for (const btn of document.querySelectorAll('.project-item')) {
    btn.classList.toggle('active', btn.dataset.id === project.id);
  }
  $('jsonEditor').value = JSON.stringify(project, null, 2);
  const slider = $('timeSlider');
  slider.max = String(project.duration);
  slider.step = String(1 / project.fps || 1 / 60);
  slider.value = '0';
  updateTimeLabel();
  renderCheckChips(project);
  $('projectMeta').innerHTML = '';
  const meta = $('projectMeta');
  for (const line of [
    `id: ${project.id}`,
    `canvas: ${project.width} × ${project.height} px`,
    `fps: ${project.fps} · duration: ${project.duration.toFixed(3)}s`,
    `colorSpace: ${project.colorSpace || 'sRGB'} · background: ${project.background || '—'}`,
    `nodes: ${countNodes(project)}`,
  ]) {
    const div = document.createElement('div');
    div.textContent = line;
    meta.appendChild(div);
  }
  $('decisionPanel').innerHTML = '<p class="muted">导出后在此显示逐段表达决策（保留曲线 / 矢量采样 / 光栅烘焙）与无法无损回导的节点台账。</p>';
  $('diagnostics').innerHTML = '<p class="muted">导出后在此显示带节点 / 属性 / 时间定位的诊断；无法表达的效果绝不静默删除。</p>';
  $('propTableBody').innerHTML = '<tr><td colspan="5" class="muted">导出并选择时刻后，这里显示矩阵 / 透明度逐项比对。</td></tr>';
  $('metricsCards').innerHTML = '';
  $('passBanner').className = 'pass-banner';
  $('passBanner').textContent = '等待比较…';
  $('anomalyBanner').hidden = true;
  $('anomalyBanner').textContent = '';
  $('anomalyBanner').classList.remove('severe');
  $('heatMeta').textContent = '';
  const heatCtx = $('heatCanvas').getContext('2d');
  heatCtx.clearRect(0, 0, $('heatCanvas').width, $('heatCanvas').height);
  $('btnDownloadAsset').disabled = true;
  $('btnDownloadReport').disabled = true;
  setStatus(`已载入项目 ${project.id}。${autoExport ? '正在自动执行能力检查与导出…' : '点击“能力检查 · 导出并预览”。'}`, '');
  renderReference();
  setTargetPlaceholder('选择目标并导出后，真实播放器将在此渲染。');
  if (autoExport) runExport();
}

function countNodes(project) {
  let n = 0;
  const walk = (nodes) => { for (const x of nodes || []) { n += 1; walk(x.children); } };
  walk(project.layers);
  return n;
}

function renderCheckChips(project) {
  const wrap = $('checkFrames');
  wrap.innerHTML = '';
  const times = Array.isArray(project.checkFrames) && project.checkFrames.length
    ? project.checkFrames.map((f) => f / (project.fps || 60))
    : DEFAULT_CHECK_TIMES;
  times.forEach((t, i) => {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.dataset.t = String(t);
    chip.textContent = `#${i + 1} ${t.toFixed(3)}s`;
    chip.addEventListener('click', () => {
      setTime(t, true);
      runComparison();
    });
    wrap.appendChild(chip);
  });
}

// --------------------------------------------------------------------------
// Controls
// --------------------------------------------------------------------------

function bindControls() {
  $('btnExport').addEventListener('click', () => runExport());
  $('btnPlay').addEventListener('click', togglePlay);
  $('timeSlider').addEventListener('input', (e) => setTime(Number(e.target.value), true));
  $('btnOpenFile').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', onOpenFile);
  $('btnApplyJson').addEventListener('click', onApplyJson);
  $('btnDownloadAsset').addEventListener('click', downloadAsset);
  $('btnDownloadReport').addEventListener('click', downloadReport);
}

async function onOpenFile(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const project = JSON.parse(text);
    applyProjectJson(project, `文件 ${file.name}`);
  } catch (err) {
    showError(err, '打开项目失败');
  } finally {
    e.target.value = '';
  }
}

function onApplyJson() {
  try {
    const project = JSON.parse($('jsonEditor').value);
    applyProjectJson(project, 'JSON 编辑器');
  } catch (err) {
    showError(err, 'JSON 解析失败');
  }
}

function applyProjectJson(project, source) {
  const validation = validateProject(project);
  const errors = validation.errors || validation.all.filter((d) => d.severity === 'error');
  if (errors.length > 0) {
    showError(new CompileError(validation.all), `项目校验失败（${source}）`);
    return;
  }
  log(`已从${source}载入项目 ${project.id}`, 'ok');
  $('errorBanner').hidden = true;
  selectProject(project, { autoExport: true });
}

function setStatus(text, kind = '') {
  const el = $('exportStatus');
  el.className = `export-status${kind ? ` ${kind}` : ''}`;
  $('runStateText').textContent = text;
  const dot = $('runStateDot');
  const stateByKind = { busy: 'running', ok: 'ok', error: 'error' };
  dot.dataset.state = stateByKind[kind] || 'idle';
}

function setRunState(running, text, kind = 'busy') {
  state.busy = running;
  $('btnExport').disabled = running;
  setStatus(text, running ? kind : '');
}

function setTargetPlaceholder(text) {
  const stage = $('targetStage');
  stage.innerHTML = '';
  const div = document.createElement('div');
  div.className = 'mx-loading';
  div.textContent = text;
  stage.appendChild(div);
  $('targetStageLabel').textContent = '未加载';
}

function destroyTargetPlayer() {
  if (state.anim) {
    try { state.anim.destroy(); } catch { /* already gone */ }
    state.anim = null;
  }
  state.svgEl = null;
  delete $('targetStage').__mxAnim;
}

// --------------------------------------------------------------------------
// Export + mount
// --------------------------------------------------------------------------

async function runExport() {
  if (state.busy) {
    log('已有导出在进行，忽略重复点击', 'warn');
    return;
  }
  const token = ++state.exportToken;
  state.busy = true;
  $('btnExport').disabled = true;
  $('btnDownloadAsset').disabled = true;
  $('btnDownloadReport').disabled = true;
  destroyTargetPlayer();
  setTargetPlaceholder('能力检查与编译中…');
  $('errorBanner').hidden = true;
  try {
    log(`开始导出：${state.project.id} -> ${state.targetId}`);
    setStatus('执行导出前目标能力检查…', 'busy');
    const result = await exportAsset(state.project, state.targetId, {
      rasterizer: cap.browserRasterizer(),
      onProgress: (e) => {
        if (e.phase === 'bake') {
          setStatus(`烘焙无法原生表达的最小子树 ${e.rootId}：${e.done}/${e.total} 帧`, 'busy');
        }
      },
    });
    if (token !== state.exportToken) return;
    state.result = result;
    renderDecisions(result.report);
    renderDiagnostics(result.report);
    await mountTarget(result, token);
    if (token !== state.exportToken) return;
    $('btnDownloadAsset').disabled = false;
    $('btnDownloadReport').disabled = false;
    const warnCount = result.report.diagnostics.filter((d) => d.severity === 'warning').length;
    setStatus(`导出完成：${result.filename} · ${result.report.contentBytes} B · ${warnCount} 条警告（含烘焙计划）。开始逐时刻比对。`, 'ok');
    log(`导出成功 ${result.filename} (${result.report.contentBytes} B)，诊断 ${result.report.diagnostics.length} 条`, 'ok');
    updateTargetCards();
    await runComparison();
  } catch (err) {
    if (token === state.exportToken) {
      setStatus('导出被诊断阻止或运行失败，见左侧诊断与顶部异常条。', 'error');
      renderDecisions(null);
      renderDiagnostics(err.diagnostics || (err instanceof CompileError ? err.diagnostics : []));
      showError(err, '导出失败');
      setTargetPlaceholder('导出失败，请查看诊断 / 异常信息。');
    }
  } finally {
    if (token === state.exportToken) {
      state.busy = false;
      $('btnExport').disabled = false;
    }
  }
}

async function mountTarget(result, token) {
  const stage = $('targetStage');
  stage.innerHTML = '';
  if (state.targetId === 'lottie') {
    if (!window.lottie) throw new Error('window.lottie 不存在：/vendor/lottie.js 未加载');
    const loading = document.createElement('div');
    loading.className = 'mx-loading';
    loading.textContent = `lottie-web ${window.lottie.version} 正在加载编译后的 JSON…`;
    stage.appendChild(loading);
    const anim = window.lottie.loadAnimation({
      container: stage,
      renderer: 'svg',
      loop: false,
      autoplay: false,
      animationData: result.document,
      rendererSettings: { preserveAspectRatio: 'xMidYMid meet', progressiveLoad: false },
    });
    state.anim = anim;
    stage.__mxAnim = anim;
    await Promise.race([
      new Promise((resolve) => anim.addEventListener('DOMLoaded', resolve)),
      new Promise((_, reject) => setTimeout(() => reject(new Error('lottie DOMLoaded 超时（10s）')), 10000)),
    ]);
    if (token !== state.exportToken) return;
    await cap.nextAnimationFrame();
    if (result.report.bakes.length) {
      // Give embedded data-URI PNG sequences a moment to decode.
      await new Promise((r) => setTimeout(r, 300));
    }
    log('lottie-web SVG 播放器已挂载并定位到首帧', 'ok');
  } else {
    const svg = cap.mountSvgLive(stage, result.content);
    state.svgEl = svg;
    try { svg.pauseAnimations(); svg.setCurrentTime(state.t); } catch { /* seeked per comparison */ }
    await cap.nextAnimationFrame();
    log('原生 SMIL SVG 已注入并暂停在时间轴', 'ok');
  }
  $('targetStageLabel').textContent = `${result.report.runtime.player} ${result.report.runtime.version}`;
}

// Surface the per-segment expression decisions and the lossy round-trip
// ledger (nodes whose editable semantics cannot be reconstructed from the
// emitted target artifact). Driven entirely from the export report.
function renderDecisions(report) {
  const wrap = $('decisionPanel');
  wrap.innerHTML = '';
  const decisions = report?.expressionDecisions || [];
  const lossy = report?.lossyRoundTrip || [];
  if (decisions.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = '本项目在当前目标上全部走原生曲线映射，无需采样/烘焙，无不可无损回导节点。';
    wrap.appendChild(p);
    return;
  }
  const lossyById = new Map(lossy.map((l) => [l.nodeId, l]));
  for (const d of decisions) {
    const card = document.createElement('div');
    card.className = 'decision-card';
    card.dataset.strategy = d.strategy;

    const head = document.createElement('div');
    head.className = 'decision-head';
    const strat = document.createElement('span');
    strat.className = `decision-strategy ${d.strategy}`;
    strat.textContent = d.strategy;
    const node = document.createElement('span');
    node.className = 'decision-node';
    node.textContent = d.nodeId;
    head.append(strat, node);
    if (lossyById.has(d.nodeId)) {
      const tag = document.createElement('span');
      tag.className = 'lossy-tag';
      tag.textContent = '不可无损回导';
      head.appendChild(tag);
    }

    const meta = document.createElement('div');
    meta.className = 'decision-meta';
    const metaParts = [
      d.kind,
      `${d.segments} 段`,
      d.hasHold ? '含停顿/冻结' : null,
      d.nonLinear ? '非线性本地时间' : null,
    ].filter(Boolean);
    meta.textContent = metaParts.join(' · ');

    card.append(head, meta);
    const loss = lossyById.get(d.nodeId);
    if (loss?.lostSemantics?.length) {
      const lossBox = document.createElement('div');
      lossBox.className = 'decision-loss';
      lossBox.textContent = '丢失的可编辑语义：';
      const ul = document.createElement('ul');
      for (const item of loss.lostSemantics) {
        const li = document.createElement('li');
        li.textContent = item;
        ul.appendChild(li);
      }
      lossBox.appendChild(ul);
      card.appendChild(lossBox);
    }
    wrap.appendChild(card);
  }
}

function renderDiagnostics(reportOrDiagnostics) {
  const diags = Array.isArray(reportOrDiagnostics)
    ? reportOrDiagnostics
    : reportOrDiagnostics?.diagnostics || [];
  const bakes = Array.isArray(reportOrDiagnostics) ? [] : reportOrDiagnostics?.bakes || [];
  const wrap = $('diagnostics');
  wrap.innerHTML = '';

  for (const b of bakes) {
    const card = document.createElement('div');
    card.className = 'bake-card';
    card.innerHTML = '';
    const title = document.createElement('div');
    title.innerHTML = '';
    const code = document.createElement('code');
    code.textContent = `BAKE ${b.rootId}`;
    title.append(code, document.createTextNode(` · ${b.reason} · ${b.frameCount} 帧 @${b.fps}fps`));
    const crop = document.createElement('div');
    crop.className = 'diag-loc';
    crop.textContent = `crop={x:${b.crop.x}, y:${b.crop.y}, w:${b.crop.w}, h:${b.crop.h}} · PNG ≈ ${(b.pngBytes / 1024).toFixed(0)} KB · 其余节点保持矢量`;
    card.append(title, crop);
    wrap.appendChild(card);
  }

  if (diags.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = '能力检查通过：当前目标可表达本项目全部内容，无需烘焙。';
    wrap.appendChild(p);
    return;
  }
  for (const d of diags) {
    const box = document.createElement('div');
    box.className = `diag ${d.severity}`;
    const head = document.createElement('div');
    const code = document.createElement('span');
    code.className = 'diag-code';
    code.textContent = d.code;
    head.appendChild(code);
    const msg = document.createElement('div');
    msg.textContent = d.message;
    const loc = document.createElement('div');
    loc.className = 'diag-loc';
    const locParts = [];
    if (d.loc?.nodeId) locParts.push(`node=${d.loc.nodeId}`);
    if (d.loc?.path) locParts.push(`path=${d.loc.path}`);
    if (d.loc?.property) locParts.push(`property=${d.loc.property}`);
    if (d.loc?.time != null) locParts.push(`time=${d.loc.time}s`);
    loc.textContent = locParts.length ? `定位：${locParts.join(' · ')}` : '定位：项目级';
    box.append(head, msg, loc);
    wrap.appendChild(box);
  }
}

// --------------------------------------------------------------------------
// Time transport
// --------------------------------------------------------------------------

function updateTimeLabel() {
  $('timeLabel').textContent = `${state.t.toFixed(3)}s / ${state.project.duration.toFixed(2)}s`;
  for (const chip of $('checkFrames').children) {
    chip.classList.toggle('active', Math.abs(Number(chip.dataset.t) - state.t) < 0.002);
  }
}

function setTime(t, fromUser = false) {
  const dur = state.project.duration;
  state.t = Math.max(0, Math.min(dur, t));
  const slider = $('timeSlider');
  if (fromUser || Number(slider.value) !== state.t) slider.value = String(state.t);
  updateTimeLabel();
  renderReference();
  if (state.result) scheduleComparison();
}

function togglePlay() {
  state.playing = !state.playing;
  const btn = $('btnPlay');
  btn.textContent = state.playing ? '暂停' : '播放';
  btn.classList.toggle('playing', state.playing);
  if (state.playing) {
    state.lastTs = 0;
    cancelAnimationFrame(state.raf);
    state.raf = requestAnimationFrame(playLoop);
    log('开始播放（内部参考与目标播放器同步驱动）');
  } else {
    cancelAnimationFrame(state.raf);
    log('暂停播放');
  }
}

function playLoop(ts) {
  if (!state.playing) return;
  if (!state.lastTs) state.lastTs = ts;
  const dt = Math.min(0.1, (ts - state.lastTs) / 1000);
  state.lastTs = ts;
  let t = state.t + dt;
  if (t > state.project.duration) t = t % state.project.duration;
  setTime(t);
  state.raf = requestAnimationFrame(playLoop);
}

function renderReference() {
  const canvas = $('refCanvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  renderFrame(state.project, state.t, ctx, { createCanvas: cap.createBrowserCanvas });
}

function scheduleComparison() {
  clearTimeout(state.compareTimer);
  state.compareTimer = setTimeout(() => { runComparison(); }, 35);
}

// --------------------------------------------------------------------------
// Comparison + rendering of results
// --------------------------------------------------------------------------

async function runComparison() {
  if (!state.result) return;
  const token = ++state.compareToken;
  const t = state.t;
  try {
    const ref = cap.captureReferenceFrame(state.project, t);
    let targetData;
    if (state.targetId === 'lottie') {
      targetData = await cap.captureLottieFrame($('targetStage'), t, state.project.fps, W, H);
    } else {
      if (state.svgEl) {
        cap.seekSvgLive(state.svgEl, t);
        await cap.nextAnimationFrame();
      }
      targetData = await cap.captureSvgStringAtTime(state.result.content, t, W, H);
    }
    if (token !== state.compareToken) return;

    if (state.perturbNextCapture) {
      state.perturbNextCapture = false;
      // Paint a solid high-contrast block into the target capture so the
      // pixel gate and anomaly marker are guaranteed to trip deterministically.
      const data = targetData.data;
      const bw = Math.min(120, targetData.width);
      const bh = Math.min(80, targetData.height);
      for (let y = 0; y < bh; y += 1) {
        for (let x = 0; x < bw; x += 1) {
          const i = (y * targetData.width + x) * 4;
          data[i] = 255; data[i + 1] = 0; data[i + 2] = 0; data[i + 3] = 255;
        }
      }
    }

    const { metrics, heatmap } = cap.compareFrames(state.project, t, targetData, ref.imageData);
    const thresholds = thresholdsFor(state.project.id, state.targetId);
    const verdict = metricsPassThresholds(metrics, thresholds);
    const rows = cap.buildPropertyRows(state.project, t, {
      target: state.targetId,
      lottieAnim: state.targetId === 'lottie' ? state.anim : null,
      bakeCrops: state.result.report.bakes || [],
    });
    if (token !== state.compareToken) return;

    state.lastCompare = { t, metrics, verdict, rows, thresholds };
    renderMetrics(metrics, verdict, thresholds, t);
    renderHeatmap(heatmap);
    renderPropTable(rows);
    // Bumped only after the result and all result DOM are rendered, so test
    // drivers can wait for the comparison belonging to the latest export.
    state.compareEpoch += 1;
  } catch (err) {
    if (token === state.compareToken) showError(err, '帧捕获 / 比对失败');
  }
}

function metricClass(value, limit, lowerBetter = true) {
  return lowerBetter ? (value <= limit ? 'good' : value <= limit * 2 ? 'warn' : 'bad') : 'good';
}

function renderMetrics(m, verdict, thresholds, t) {
  const cards = [
    { label: 'MAE 平均通道差', value: m.mae.toFixed(3), sub: `阈值 ≤ ${thresholds.mae}`, cls: metricClass(m.mae, thresholds.mae), over: m.mae > thresholds.mae },
    { label: 'RMSE', value: m.rmse.toFixed(3), sub: `阈值 ≤ ${thresholds.rmse}`, cls: metricClass(m.rmse, thresholds.rmse), over: m.rmse > thresholds.rmse },
    { label: '最大通道差', value: String(m.maxChannel), sub: `阈值 ≤ ${thresholds.maxChannel}`, cls: metricClass(m.maxChannel, thresholds.maxChannel), over: m.maxChannel > thresholds.maxChannel },
    { label: '差异像素占比', value: `${(m.diffRatio * 100).toFixed(2)}%`, sub: `阈值 ≤ ${(thresholds.diffRatio * 100).toFixed(1)}%`, cls: metricClass(m.diffRatio, thresholds.diffRatio), over: m.diffRatio > thresholds.diffRatio },
  ];
  const wrap = $('metricsCards');
  wrap.innerHTML = '';
  for (const c of cards) {
    const card = document.createElement('div');
    card.className = `metric-card ${c.cls}${c.over ? ' anomaly' : ''}`;
    const label = document.createElement('div');
    label.className = 'mc-label';
    label.textContent = c.label;
    const value = document.createElement('div');
    value.className = 'mc-value';
    value.textContent = c.value;
    const sub = document.createElement('div');
    sub.className = 'mc-sub';
    sub.textContent = c.over ? `${c.sub} · 超阈值` : c.sub;
    card.append(label, value, sub);
    wrap.appendChild(card);
  }

  const banner = $('passBanner');
  banner.className = `pass-banner ${verdict.pass ? 'pass' : 'fail'}`;
  banner.textContent = verdict.pass
    ? `时刻 t=${t.toFixed(3)}s：像素验收通过（${m.diffPixels}/${m.pixels} 像素有差异，bbox=${m.bbox ? `${m.bbox.x},${m.bbox.y} ${m.bbox.width}×${m.bbox.height}` : '无'}）`
    : `时刻 t=${t.toFixed(3)}s：未通过 — ${verdict.failures.join('；')}`;

  renderAnomalyBanner(m, verdict, t);

  $('heatMeta').textContent = [
    `尺寸 ${m.width}×${m.height}`,
    `差异像素 ${m.diffPixels} / ${m.pixels}`,
    `平均色差 ${m.meanPixelChannelDiff.toFixed(2)}/255`,
    `每通道最大 [${m.perChannelMax.join(', ')}]`,
  ].join('\n');
}

// Explicitly mark target-vs-original diff anomalies: list every metric that
// crossed its calibrated threshold and localize the discrepancy bbox. This is
// separate from the pass/fail banner so a near-miss edge-band anomaly stays
// visible even when the aggregate verdict passes.
function renderAnomalyBanner(m, verdict, t) {
  const el = $('anomalyBanner');
  const anomalies = [];
  if (m.mae > verdict.thresholds.mae) anomalies.push(`MAE ${m.mae.toFixed(3)} > ${verdict.thresholds.mae}`);
  if (m.rmse > verdict.thresholds.rmse) anomalies.push(`RMSE ${m.rmse.toFixed(3)} > ${verdict.thresholds.rmse}`);
  if (m.maxChannel > verdict.thresholds.maxChannel) anomalies.push(`最大通道差 ${m.maxChannel} > ${verdict.thresholds.maxChannel}`);
  if (m.diffRatio > verdict.thresholds.diffRatio) anomalies.push(`差异像素占比 ${(m.diffRatio * 100).toFixed(2)}% > ${(verdict.thresholds.diffRatio * 100).toFixed(1)}%`);
  if (anomalies.length === 0) {
    el.hidden = true;
    el.textContent = '';
    el.classList.remove('severe');
    return;
  }
  el.hidden = false;
  el.classList.toggle('severe', !verdict.pass);
  const bbox = m.bbox ? `差异区域 bbox=(${m.bbox.x},${m.bbox.y}) ${m.bbox.width}×${m.bbox.height}px` : '无连通差异区域';
  el.innerHTML = `<strong>目标 vs 原图形差异异常 @ t=${t.toFixed(3)}s</strong><br/>${anomalies.join('；')}<br/>${bbox}`;
}

function renderHeatmap(heat) {
  const canvas = $('heatCanvas');
  const off = document.createElement('canvas');
  off.width = heat.width;
  off.height = heat.height;
  off.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(heat.data), heat.width, heat.height), 0, 0);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(off, 0, 0, canvas.width, canvas.height);
}

function fmtMatrix(m) {
  if (!m) return '—';
  const f = (n) => (Math.abs(n) < 0.0005 ? '0' : n.toFixed(3));
  return `matrix(${f(m.a)}, ${f(m.b)}, ${f(m.c)}, ${f(m.d)}, ${f(m.e)}, ${f(m.f)})`;
}

function fmtVal(v) {
  if (v == null) return '—';
  if (typeof v === 'number') return v.toFixed(4);
  if (typeof v === 'object') return fmtMatrix(v);
  return String(v);
}

function renderPropTable(rows) {
  const body = $('propTableBody');
  body.innerHTML = '';
  let failCount = 0;
  for (const row of rows) {
    const tr = document.createElement('tr');

    const tdLabel = document.createElement('td');
    tdLabel.className = 'prop-label';
    tdLabel.textContent = row.label;

    const tdExp = document.createElement('td');
    tdExp.className = 'prop-val';
    tdExp.textContent = row.kind === 'matrix' ? fmtMatrix(row.expected) : fmtVal(row.expected);

    const tdAct = document.createElement('td');
    tdAct.className = 'prop-val';
    tdAct.textContent = row.kind === 'matrix' ? fmtMatrix(row.actual) : fmtVal(row.actual);

    const tdDelta = document.createElement('td');
    tdDelta.className = 'prop-delta';
    let delta;
    if (row.kind === 'matrix') {
      delta = Math.max(...row.componentRows.map((r) => r.delta ?? 0));
    } else {
      delta = row.delta;
    }
    tdDelta.textContent = delta == null ? '—' : delta.toFixed(4);

    const tdPass = document.createElement('td');
    tdPass.className = row.pass ? 'row-pass' : 'row-fail';
    tdPass.textContent = row.pass ? '通过' : '不一致';
    if (!row.pass) {
      failCount += 1;
      const detail = document.createElement('span');
      detail.className = 'row-fail-detail';
      detail.textContent = row.kind === 'matrix'
        ? (row.failures || []).join(' | ')
        : `期望 ${fmtVal(row.expected)} / 读回 ${fmtVal(row.actual)} (tol ${row.tol})`;
      tdPass.appendChild(detail);
    }
    tr.append(tdLabel, tdExp, tdAct, tdDelta, tdPass);
    body.appendChild(tr);
  }
  log(`属性读回 ${rows.length} 行，不一致 ${failCount} 行 @ t=${state.t.toFixed(3)}s`, failCount ? 'warn' : 'ok');
}

// --------------------------------------------------------------------------
// Downloads
// --------------------------------------------------------------------------

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  log(`下载 ${filename}`, 'ok');
}

function downloadAsset() {
  if (!state.result) return;
  downloadBlob(new Blob([state.result.content], { type: state.result.mime }), state.result.filename);
}

function downloadReport() {
  if (!state.result) return;
  const report = {
    ...state.result.report,
    lastComparison: state.lastCompare ? {
      t: state.lastCompare.t,
      metrics: state.lastCompare.metrics,
      verdict: state.lastCompare.verdict,
      propertyRows: state.lastCompare.rows,
    } : null,
  };
  downloadBlob(
    new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }),
    `${state.project.id}.${state.targetId}.report.json`,
  );
}

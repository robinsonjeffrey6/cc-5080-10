// One-off diagnostic: compare getCTM() readback of the CSS-scaled live SVG
// inside the GUI stage against a natural-size 960x600 offscreen mount and the
// isomorphic model's world matrices. Run: node scripts/probe-svg-ctm.mjs
import { startServer } from '../src/server.js';
import { launchBrowser } from '../src/runtime/browser.js';
import { PROJECTS } from '../src/core/projects.js';
import { evalScene } from '../src/core/eval.js';

const IDS = ['bg', 'safeFrame', 'accent', 'duotoneCard', 'dtCircleRed', 'dtCircleYellow', 'dtCircleCyan', 'dtBar', 'dtDot'];
const T = 11 / 60;

const serverInfo = await startServer({ port: 0, host: '127.0.0.1' });
const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.goto(serverInfo.url, { waitUntil: 'load' });
  await page.evaluate(() => window.__MX_GUI__.ready);

  const snap = async () => page.evaluate(() => window.__MX_GUI__.snapshot());
  const waitFor = async (pred, timeout = 240000, label = '') => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const v = await pred();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(`waitFor timeout ${label}`);
  };
  const waitIdle = () => waitFor(async () => (await page.evaluate(() => window.__MX_GUI__.state.busy)) === false, 240000, 'busy idle');
  const waitEpochAfter = async (after, label) => {
    await waitFor(async () => (await snap()).compareEpoch > after, 240000, label);
    await waitIdle();
  };

  await waitFor(async () => {
    const s = await snap();
    return s.hasResult && s.projectId === 'nested-transforms' && s.compareEpoch >= 1;
  }, 120000, 'landing nested compare');
  await waitIdle();

  let e0 = (await snap()).compareEpoch;
  await page.evaluate(() => window.__MX_GUI__.selectProjectById('effect-bake'));
  await waitEpochAfter(e0, 'effect lottie compare');

  e0 = (await snap()).compareEpoch;
  await page.evaluate(async (t) => { await window.__MX_GUI__.setTime(t); }, T);
  await waitFor(async () => (await snap()).lastCompare?.t !== undefined && Math.abs((await snap()).lastCompare.t - T) < 1e-6 && (await snap()).compareEpoch > e0, 90000, 't11 compare');
  await waitIdle();

  e0 = (await snap()).compareEpoch;
  await page.evaluate(() => window.__MX_GUI__.selectTarget('svg'));
  await waitFor(async () => {
    const s = await snap();
    return s.targetId === 'svg' && s.compareEpoch > e0 && Math.abs(s.lastCompare.t - T) < 1e-6;
  }, 120000, 'effect svg compare');
  await waitIdle();
  await new Promise((r) => setTimeout(r, 500));

  const probe = await page.evaluate(({ ids, t }) => {
    const dm = (m) => (m ? { a: +m.a.toFixed(6), b: +m.b.toFixed(6), c: +m.c.toFixed(6), d: +m.d.toFixed(6), e: +m.e.toFixed(6), f: +m.f.toFixed(6) } : null);
    const out = { t, live: {}, probe: {} };
    const svg = document.querySelector('#targetStage svg');
    const rect = svg.getBoundingClientRect();
    out.box = { width: +rect.width.toFixed(3), height: +rect.height.toFixed(3), left: +rect.left.toFixed(3), top: +rect.top.toFixed(3) };
    const vb = svg.viewBox.baseVal;
    out.viewBox = { x: vb.x, y: vb.y, width: vb.width, height: vb.height };
    const cs = getComputedStyle(svg);
    out.computed = { width: cs.width, height: cs.height, transform: cs.transform };
    out.liveRootCtm = dm(svg.getCTM());
    out.liveRootScreenCtm = dm(svg.getScreenCTM());
    for (const id of ids) {
      const el = document.getElementById(`mx-${id}`);
      out.live[id] = el ? { ctm: dm(el.getCTM()), screen: dm(el.getScreenCTM()) } : null;
    }

    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-10000px;top:0;width:960px;height:600px;overflow:hidden';
    document.body.appendChild(host);
    host.innerHTML = svg.outerHTML;
    const svg2 = host.querySelector('svg');
    svg2.setAttribute('width', '960');
    svg2.setAttribute('height', '600');
    svg2.style.width = '960px';
    svg2.style.height = '600px';
    try { svg2.pauseAnimations(); svg2.setCurrentTime(t); } catch (err) { out.probeErr = String(err); }
    out.probeRootCtm = dm(svg2.getCTM());
    const r2 = svg2.getBoundingClientRect();
    out.probeBox = { width: r2.width, height: r2.height };
    for (const id of ids) {
      const el = host.querySelector(`#mx-${id}`);
      out.probe[id] = el ? dm(el.getCTM()) : null;
    }
    host.remove();
    return out;
  }, { ids: IDS, t: T });

  const project = PROJECTS.find((p) => p.id === 'effect-bake');
  const records = evalScene(project, T);
  const expected = {};
  for (const r of records) expected[r.node.id] = { ...r.worldMat };

  console.log(JSON.stringify({ probe, expected }, null, 2));

  // Compact delta summary: live vs expected, probe vs expected.
  for (const id of IDS) {
    const e = expected[id];
    const l = probe.live[id]?.ctm;
    const p = probe.probe[id];
    const maxD = (a, b) => Math.max(...['a', 'b', 'c', 'd', 'e', 'f'].map((k) => Math.abs((a?.[k] ?? NaN) - b[k])));
    console.log(`\n${id}`);
    console.log('  expected      ', JSON.stringify(e));
    console.log('  live CTM      ', JSON.stringify(l), l ? `maxΔ=${maxD(l, e).toFixed(4)}` : '');
    console.log('  probe960 CTM  ', JSON.stringify(p), p ? `maxΔ=${maxD(p, e).toFixed(6)}` : '');
  }
} finally {
  await browser.close();
  await new Promise((r) => serverInfo.server.close(r));
}

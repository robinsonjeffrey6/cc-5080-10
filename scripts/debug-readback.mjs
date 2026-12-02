// Scratch debug: verify chain-composed Lottie readback vs internal eval and
// vs the player's own composed DOM/model matrices at several frames.
import { startServer } from '../src/server.js';
import { launchBrowser } from '../src/runtime/browser.js';

const serverInfo = await startServer({ port: 0, host: '127.0.0.1' });
const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  page.on('console', (m) => { if (m.type() === 'error') console.log('[page-error]', m.text().slice(0, 300)); });
  await page.goto(serverInfo.url, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.lottie, { timeout: 10000 });

  const dump = await page.evaluate(async (serverUrl) => {
    const { PROJECTS } = await import(`${serverUrl}src/core/projects.js`);
    const { compileLottie } = await import(`${serverUrl}src/compile/to-lottie.js`);
    const cap = await import(`${serverUrl}web/capture.js`);
    const { evalScene } = await import(`${serverUrl}src/core/eval.js`);

    const project = PROJECTS.find((p) => p.id === 'nested-transforms');
    const doc = compileLottie(project);
    const container = document.createElement('div');
    container.style.cssText = 'position:fixed;left:0;top:0;width:960px;height:600px;';
    document.body.appendChild(container);
    const anim = window.lottie.loadAnimation({
      container, renderer: 'svg', loop: false, autoplay: false, animationData: doc,
      rendererSettings: { preserveAspectRatio: 'xMidYMid meet', progressiveLoad: false },
    });
    await new Promise((res) => anim.addEventListener('DOMLoaded', res));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    const reportAt = (frame) => {
      anim.goToAndStop(frame, true);
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
        const t = frame / project.fps;
        const recs = evalScene(project, t);
        const byId = new Map(recs.map((r) => [r.node.id, r]));
        const rows = recs.map((rec) => {
          const ancestorIds = [];
          let p = rec.parent;
          while (p) { ancestorIds.push(p.id); p = byId.get(p.id)?.parent || null; }
          const ln = `mx-${rec.node.id}`;
          const chain = cap.readLottieWorldMatrix(anim, ln, ancestorIds);
          const op = cap.readLottieOpacity(anim, ln);
          const el = cap.lottieLayerByLn(anim, ln);
          const playerComposed = el?.finalTransform?.localMat?.props
            ? { a: el.finalTransform.localMat.props[0], b: el.finalTransform.localMat.props[1],
                c: el.finalTransform.localMat.props[4], d: el.finalTransform.localMat.props[5],
                e: el.finalTransform.localMat.props[12], f: el.finalTransform.localMat.props[13] }
            : null;
          const dom = container.querySelector(`#${CSS.escape(ln)}`);
          let domMat = null;
          if (dom && typeof dom.getCTM === 'function') {
            const ctm = dom.getCTM();
            if (ctm) domMat = { a: ctm.a, b: ctm.b, c: ctm.c, d: ctm.d, e: ctm.e, f: ctm.f };
          }
          const maxDelta = (m) => (m ? Math.max(...['a','b','c','d','e','f'].map((k) => Math.abs(m[k] - rec.worldMat[k]))) : null);
          return {
            id: rec.node.id, ty: el?.data?.ty,
            chainDelta: maxDelta(chain), playerDelta: maxDelta(playerComposed), domDelta: maxDelta(domMat),
            chain, expected: rec.worldMat, op,
            domTransform: dom?.getAttribute?.('transform') ?? null,
          };
        });
        resolve(rows);
      })));
    };

    const frames = [0, 13, 37, 88, 140];
    const out = {};
    for (const f of frames) out[`f${f}`] = await reportAt(f);
    return { version: window.lottie.version, out };
  }, serverInfo.url);

  console.log('lottie', dump.version);
  let worst = 0;
  for (const [frame, rows] of Object.entries(dump.out)) {
    console.log(`\n===== ${frame} =====`);
    for (const r of rows) {
      worst = Math.max(worst, r.chainDelta ?? 999);
      const flag = (r.chainDelta == null || r.chainDelta > 0.02 || (r.op != null && false)) ? '  <<< CHECK' : '';
      console.log(`${r.id.padEnd(12)} ty=${r.ty} chainΔ=${r.chainDelta == null ? 'NULL' : r.chainDelta.toFixed(5)} `
        + `playerΔ=${r.playerDelta == null ? 'null' : r.playerDelta.toFixed(4)} domΔ=${r.domDelta == null ? 'n/a' : r.domDelta.toFixed(4)} op=${r.op}${flag}`);
      if (flag) {
        console.log(`   chain   ${JSON.stringify(r.chain)}`);
        console.log(`   expect  ${JSON.stringify(r.expected)}`);
        console.log(`   domTx  ${r.domTransform}`);
      }
    }
  }
  console.log(`\nWORST chain delta: ${worst.toFixed(6)}`);
  await browser.close();
  serverInfo.server.close();
} catch (err) {
  console.error('DEBUG FATAL', err);
  process.exit(1);
}

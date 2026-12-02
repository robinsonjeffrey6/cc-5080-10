// Scratch diagnostic: isolate whether the nested gear stroke pixel margin
// comes from Canvas2D-vs-SVG stroking or from the Lottie path conversion /
// lottie SVG path emission. Compares three renders at nested f=0:
//   R = internal Canvas2D reference (original d via tracePath)
//   H = hand-written SVG using the ORIGINAL gearBody d (same paint/transform)
//   L = the real lottie-web 5.12.2 SVG capture of the compiled JSON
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
    const { pixelMetrics } = await import(`${serverUrl}src/core/diff.js`);

    const project = PROJECTS.find((p) => p.id === 'nested-transforms');
    const machine = project.layers.find((l) => l.id === 'machine');
    const gear = machine.children.find((c) => c.id === 'gear');
    const gearBody = gear.children.find((c) => c.id === 'gearBody');
    const originalD = gearBody.path;

    // Region around the top tooth (canvas coords).
    const REG = { x0: 420, y0: 110, x1: 560, y1: 250 };

    const cropMetrics = (a, b) => {
      const w = REG.x1 - REG.x0;
      const h = REG.y1 - REG.y0;
      const ca = new ImageData(w, h);
      const cb = new ImageData(w, h);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const si = ((y + REG.y0) * 960 + (x + REG.x0)) * 4;
          const di = (y * w + x) * 4;
          for (let c = 0; c < 4; c += 1) { ca.data[di + c] = a.data[si + c]; cb.data[di + c] = b.data[si + c]; }
        }
      }
      const m = pixelMetrics(ca, cb);
      // Top extreme pixels in-region.
      const tops = [];
      for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
        const i = (y * w + x) * 4;
        let md = 0;
        for (let c = 0; c < 3; c += 1) md = Math.max(md, Math.abs(ca.data[i + c] - cb.data[i + c]));
        if (md >= 60) tops.push({ x: REG.x0 + x, y: REG.y0 + y, md, r: [ca.data[i], ca.data[i + 1], ca.data[i + 2]], t: [cb.data[i], cb.data[i + 1], cb.data[i + 2]] });
      }
      tops.sort((p, q) => q.md - p.md);
      return { mae: m.mae, rmse: m.rmse, maxChannel: m.maxChannel, diffRatio: m.diffRatio, tops: tops.slice(0, 8) };
    };

    const R = cap.captureReferenceFrame(project, 0).imageData;

    // Hand SVG with the original path string, same paint and f0 transform chain.
    const hSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="600" viewBox="0 0 960 600">
      <rect width="960" height="600" fill="#0d1322"/>
      <g transform="translate(480 300)">
        <path d="${originalD}" fill="#f2b134" stroke="#ffe3a3" stroke-width="6" stroke-linejoin="round" stroke-linecap="round"/>
      </g></svg>`;
    const H = await cap.captureSvgStringAtTime(hSvg, 0, 960, 600);

    // Real lottie render.
    const doc = compileLottie(project);
    const container = document.createElement('div');
    container.style.cssText = 'position:fixed;left:0;top:0;width:960px;height:600px;';
    document.body.appendChild(container);
    const anim = window.lottie.loadAnimation({
      container, renderer: 'svg', loop: false, autoplay: false, animationData: doc,
      rendererSettings: { preserveAspectRatio: 'xMidYMid meet', progressiveLoad: false },
    });
    await new Promise((res) => anim.addEventListener('DOMLoaded', res));
    container.__mxAnim = anim;
    await cap.nextAnimationFrame();
    const L = await cap.captureLottieFrame(container, 0, project.fps, 960, 600);

    // Extract the path d lottie emitted for gearBody.
    const gbEl = container.querySelector('#mx-gearBody');
    const lottiePath = gbEl ? gbEl.querySelector('path') : null;
    const lottieD = lottiePath?.getAttribute('d') || null;

    return {
      originalDLen: originalD.length,
      originalDHead: originalD.slice(0, 220),
      lottieDLen: lottieD?.length ?? null,
      lottieDHead: lottieD ? lottieD.slice(0, 220) : null,
      lottiePathAttrs: lottiePath ? {
        fill: lottiePath.getAttribute('fill'), stroke: lottiePath.getAttribute('stroke'),
        'stroke-width': lottiePath.getAttribute('stroke-width'),
        'stroke-linejoin': lottiePath.getAttribute('stroke-linejoin'),
      } : null,
      rVsH: cropMetrics(R, H),
      rVsL: cropMetrics(R, L),
      hVsL: cropMetrics(H, L),
    };
  }, serverInfo.url);

  console.log(JSON.stringify(dump, null, 2));
  await browser.close();
  serverInfo.server.close();
} catch (err) {
  console.error('DIAG FATAL', err);
  process.exit(1);
}

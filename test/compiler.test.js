// Compiler contract tests: capability diagnostics, Lottie 5.12.2 encoding
// contract (static bare scalars vs keyframed s:[v] + array handles, shape
// keyframes with bare tangents, bake image-sequence alignment), native SMIL
// SVG structure (wrapper order, spline/dense fallback, duotone filter math,
// path morph), bake frame grid, and the auxiliary CLI end to end.
//
// Browser/runtime pixel behavior is covered by test/runtime.acceptance.js;
// these tests lock the emitted artifacts and the diagnostic paths in Node.

import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { PROJECTS } from '../src/core/projects.js';
import { checkExport } from '../src/core/capabilities.js';
import { exportAsset } from '../src/compile/index.js';
import { compileLottie, lottieJsonString } from '../src/compile/to-lottie.js';
import { compileSvg } from '../src/compile/to-svg.js';
import { bakeFrameTimes, bakeSubtree } from '../src/compile/bake.js';
import { createNodeRasterizer, nodeCanvasFactory } from '../src/node/raster.js';
import { CompileError } from '../src/core/model.js';
import { durationFrames } from '../src/core/time.js';
import { evalTimeRemap } from '../src/core/math.js';
import { evalTrack } from '../src/core/eval.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'src', 'cli.js');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mx-compiler-test-'));

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const byId = (id) => PROJECTS.find((p) => p.id === id);
const contains = (text, fragment) => {
  assert.ok(typeof text === 'string' && text.includes(fragment),
    `expected output to contain ${JSON.stringify(String(fragment).slice(0, 140))}`);
};
const nested = byId('nested-transforms');
const nonlinear = byId('nonlinear-easing');
const morph = byId('path-morph');
const effect = byId('effect-bake');
const remapSample = byId('time-remap-nested');

for (const p of [nested, nonlinear, morph, effect, remapSample]) assert.ok(p, 'sample project exists');

const rasterizer = createNodeRasterizer();
// One real 180-frame Node-canvas bake shared by the bake contract tests.
const bakeExport = await exportAsset(effect, 'lottie', { rasterizer });
const bakeDoc = bakeExport.document;
const layerByLn = (doc, ln) => doc.layers.find((l) => l.ln === ln);

function spawnCli(args, options = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    cwd: path.join(HERE, '..'),
    timeout: 240000,
    ...options,
  });
}

// Recursive contract scan: every keyframed Lottie property must encode its
// keyframe value in `s` as an array (scalar [v], vec2 [x,y], shape [shape]);
// transform tangent handles use per-dimension arrays while shape tangents are
// bare normalized numbers.
function assertLottieKeyframeContract(doc) {
  const walk = (value) => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!value || typeof value !== 'object') return;
    if (value.a === 1 && Array.isArray(value.k)) {
      for (const kf of value.k) {
        if (kf && typeof kf === 'object' && 't' in kf && 's' in kf) {
          assert.ok(Array.isArray(kf.s), `keyframe t=${kf.t} s must be an array (${JSON.stringify(kf.s)?.slice?.(0, 60)})`);
          const isShapeKey = kf.s[0] && typeof kf.s[0] === 'object' && Array.isArray(kf.s[0].v);
          if (!isShapeKey && kf.o && typeof kf.o === 'object' && 'x' in kf.o) {
            assert.ok(Array.isArray(kf.o.x), `scalar/vec keyframe t=${kf.t} o.x must be a handle array`);
            assert.ok(Array.isArray(kf.i.x), `scalar/vec keyframe t=${kf.t} i.x must be a handle array`);
          }
        }
      }
    }
    for (const key of Object.keys(value)) walk(value[key]);
  };
  walk(doc);
}

describe('pre-export capability check', () => {
  test('all shipped samples x targets pass with no error diagnostics when baking is allowed', () => {
    for (const project of PROJECTS) {
      for (const target of ['lottie', 'svg']) {
        const check = checkExport(project, target, { bake: true, bakeFps: project.fps });
        const errors = check.diagnostics.filter((d) => d.severity === 'error');
        assert.deepEqual(errors.map((d) => `${d.code}:${d.loc?.nodeId || d.loc?.path || ''}`), [],
          `${project.id}->${target}: ${errors.map((d) => d.message).join('; ')}`);
      }
    }
  });

  test('duotone on Lottie plans a located 60fps minimal-subtree bake', () => {
    const check = checkExport(effect, 'lottie', { bake: true, bakeFps: 60 });
    assert.equal(check.bakePlan.length, 1);
    assert.deepEqual(
      check.bakePlan.map((p) => ({ rootId: p.rootId, reason: p.reason, fps: p.bakeFps, scope: p.scope })),
      [{ rootId: 'duotoneCard', reason: 'effect:duotone', fps: 60, scope: 'minimal subtree' }],
    );
    const warn = check.diagnostics.find((d) => d.code === 'CAP_BAKE_PLANNED');
    assert.ok(warn);
    assert.equal(warn.severity, 'warning');
    assert.equal(warn.loc.nodeId, 'duotoneCard');
    assert.match(warn.message, /60fps/);
  });

  test('duotone on SVG is a native filter mapping, no bake plan', () => {
    const check = checkExport(effect, 'svg');
    assert.equal(check.bakePlan.length, 0);
    const info = check.diagnostics.find((d) => d.code === 'CAP_NATIVE_FILTER');
    assert.ok(info && info.severity === 'info' && info.loc.nodeId === 'duotoneCard');
    assert.ok(check.maps.some((m) => m.kind === 'effect' && m.mapping === 'svg-filter:duotone'));
  });

  test('bake:false turns the planned bake into a located error and exportAsset rejects', async () => {
    const check = checkExport(effect, 'lottie', { bake: false });
    const disabled = check.diagnostics.filter((d) => d.code === 'CAP_BAKE_DISABLED');
    assert.equal(disabled.length, 1);
    assert.equal(disabled[0].severity, 'error');
    assert.equal(disabled[0].loc.nodeId, 'duotoneCard');

    await assert.rejects(
      exportAsset(effect, 'lottie', { bake: false }),
      (err) => err instanceof CompileError && err.diagnostics.some((d) => d.code === 'CAP_BAKE_DISABLED'),
    );
  });

  test('unknown target and invalid model produce located errors', async () => {
    const badTarget = checkExport(nested, 'mp4');
    assert.equal(badTarget.target, null);
    assert.ok(badTarget.diagnostics.some((d) => d.code === 'CAP_UNKNOWN_TARGET'));

    const invalid = structuredClone(nested);
    invalid.background = '#xyz';
    await assert.rejects(
      exportAsset(invalid, 'svg'),
      (err) => err instanceof CompileError && err.diagnostics.some((d) => d.code === 'MODEL_BAD_COLOR'),
    );
  });
});

describe('Lottie JSON contract (lottie-web 5.12.2)', () => {
  const doc = compileLottie(nested);

  test('document header pins the player version, frame rate and frame span', () => {
    assert.equal(doc.v, '5.12.2');
    assert.equal(doc.fr, 60);
    assert.equal(doc.ip, 0);
    assert.equal(doc.op, durationFrames(nested.duration, 60));
    assert.equal(doc.w, 960);
    assert.equal(doc.h, 600);
    assert.equal(doc.meta.model, 'motion-exchange@1');
    assert.match(doc.meta.convention, /M=T\(p\)R S T\(-a\)/);
    // Serialization is valid JSON and round-trips.
    assert.deepEqual(JSON.parse(lottieJsonString(doc)).v, '5.12.2');
  });

  test('layer inds are unique and parent links resolve', () => {
    const inds = doc.layers.map((l) => l.ind);
    assert.equal(new Set(inds).size, inds.length);
    const byInd = new Map(doc.layers.map((l) => [l.ind, l]));
    for (const layer of doc.layers) {
      if (layer.parent != null) assert.ok(byInd.has(layer.parent), `${layer.ln} parent ${layer.parent}`);
    }
  });

  test('nested hierarchy and node types mirror the model tree', () => {
    const machine = layerByLn(doc, 'mx-machine');
    const gear = layerByLn(doc, 'mx-gear');
    const gearBody = layerByLn(doc, 'mx-gearBody');
    assert.equal(machine.ty, 3); // group -> NullElement
    assert.equal(gear.ty, 3);
    assert.equal(gear.parent, machine.ind);
    assert.equal(gearBody.ty, 4); // shape layer
    assert.equal(gearBody.parent, gear.ind);
    assert.ok(layerByLn(doc, 'mx-spoke1'));
    assert.ok(layerByLn(doc, 'mx-pod'));
  });

  test('static scalars are bare numbers and colors are full-precision 0..1', () => {
    const gearBody = layerByLn(doc, 'mx-gearBody');
    const group = gearBody.shapes[0];
    assert.equal(group.ty, 'gr');
    assert.deepEqual(group.it.map((i) => i.ty), ['sh', 'fl', 'st', 'tr']);
    const fill = group.it.find((i) => i.ty === 'fl');
    const stroke = group.it.find((i) => i.ty === 'st');
    assert.equal(fill.c.a, 0);
    assert.ok(Math.abs(fill.c.k[0] - 242 / 255) < 1e-12);
    assert.ok(Math.abs(fill.c.k[1] - 177 / 255) < 1e-12);
    assert.ok(Math.abs(fill.c.k[2] - 52 / 255) < 1e-12);
    assert.equal(fill.o.k, 100); // bare static scalar
    assert.equal(stroke.w.k, 6); // bare static scalar, NOT [6]
    assert.equal(stroke.c.k[1], 227 / 255);
    assert.equal(stroke.lc, 2); // round cap
    assert.equal(stroke.lj, 2); // round join
    assert.equal(group.it.find((i) => i.ty === 'tr').o.k, 100);
    assert.deepEqual(layerByLn(doc, 'mx-machine').ks.p.k, [480, 300]);
  });

  test('keyframed scalars use s:[v] with one-element array handles and exact easing', () => {
    const gear = layerByLn(doc, 'mx-gear');
    const r = gear.ks.r;
    assert.equal(r.a, 1);
    assert.equal(r.k.length, 3);
    assert.deepEqual(r.k[0].t, 0);
    assert.deepEqual(r.k[0].s, [0]);
    assert.deepEqual(r.k[0].o, { x: [0.42], y: [0] });
    assert.deepEqual(r.k[0].i, { x: [0.58], y: [1] }); // ease-in-out preset
    assert.equal(r.k[1].t, 96);
    assert.deepEqual(r.k[1].s, [-360]);
    assert.deepEqual(r.k[2].t, 192);
    assert.deepEqual(r.k[2].s, [-720]);
    assert.equal(r.k[2].o, undefined); // last keyframe carries no outgoing handles

    const machineR = layerByLn(doc, 'mx-machine').ks.r;
    assert.deepEqual(machineR.k[0].s, [0]);
    assert.deepEqual(machineR.k[1].s, [360]); // linear 0 -> 360
  });

  test('keyframed vec2 tracks use 2-element arrays with per-dimension handles', () => {
    const ball = layerByLn(compileLottie(nonlinear), 'mx-ballLinear');
    const p = ball.ks.p;
    assert.equal(p.a, 1);
    assert.deepEqual(p.k[0].t, 0);
    assert.deepEqual(p.k[0].s, [120, 110]);
    assert.deepEqual(p.k[1].s, [820, 110]);
    assert.deepEqual(p.k[0].o, { x: [0, 0], y: [0, 0] });
    assert.deepEqual(p.k[0].i, { x: [1, 1], y: [1, 1] });
    // Rotation is a keyframed scalar even for the 720deg spin.
    assert.deepEqual(ball.ks.r.k[0].s, [0]);
    assert.deepEqual(ball.ks.r.k[1].s, [720]);
  });

  test('back-out overshoot is legal in Lottie tangents (unlike SMIL keySplines)', () => {
    const back = layerByLn(compileLottie(nonlinear), 'mx-ballBack');
    assert.equal(back.ks.p.k[0].o.y[0], 1.56);
  });

  test('path geometry and path-morph keyframes keep identical vertex counts', () => {
    const pathDoc = compileLottie(morph);
    const blob = layerByLn(pathDoc, 'mx-blob');
    const sh = blob.shapes[0].it.find((i) => i.ty === 'sh');
    assert.equal(sh.nm, 'path-morph-geometry');
    assert.equal(sh.ks.a, 1);
    assert.equal(sh.ks.k.length, 4);
    const counts = sh.ks.k.map((kf) => kf.s[0].v.length);
    assert.ok(counts.every((n) => n === counts[0] && n === 8), `vertex counts ${counts}`);
    for (const kf of sh.ks.k) {
      const shape = kf.s[0];
      assert.equal(shape.i.length, shape.v.length);
      assert.equal(shape.o.length, shape.v.length);
    }
    // Shape keyframe tangents are bare normalized numbers (not handle arrays).
    assert.equal(typeof sh.ks.k[0].o.x, 'number');
    assert.equal(typeof sh.ks.k[0].i.x, 'number');

    const wave = layerByLn(pathDoc, 'mx-wave');
    const waveSh = wave.shapes[0].it.find((i) => i.ty === 'sh');
    assert.equal(waveSh.ks.a, 1);
    assert.equal(waveSh.ks.k.length, 3);
    assert.equal(waveSh.ks.k[0].s[0].v.length, 5);
  });

  test('animated opacity is mapped as a percent keyframed scalar chain', () => {
    const pod = layerByLn(doc, 'mx-pod');
    const o = pod.ks.o;
    assert.equal(o.a, 1);
    const values = o.k.map((kf) => kf.s[0]);
    assert.ok(values[0] === 0 || values[0] === 100);
    assert.ok(values.some((v) => v === 100));
    assert.ok(values[values.length - 1] === 0);
    for (const kf of o.k) assert.ok(Array.isArray(kf.s));
  });

  test('the global encoding contract holds for every compiled sample', () => {
    assertLottieKeyframeContract(compileLottie(nested));
    assertLottieKeyframeContract(compileLottie(nonlinear));
    assertLottieKeyframeContract(compileLottie(morph));
    assertLottieKeyframeContract(compileLottie(remapSample));
    assertLottieKeyframeContract(bakeDoc); // includes 180 static bake image layers
  });
});

describe('minimal-subtree bake -> Lottie image sequence', () => {
  test('bake frame grid is one sample per project frame at 60fps', () => {
    const times = bakeFrameTimes(effect.duration, 60);
    assert.equal(times.length, 180);
    assert.deepEqual(times[0], { index: 0, t: 0 });
    assert.deepEqual(times[179], { index: 179, t: 179 / 60 });
    assert.equal(bakeFrameTimes(1, 30).length, 30);
  });

  test('bakeSubtree renders every frame through the Node canvas with progress', async () => {
    const events = [];
    const bake = await bakeSubtree(effect, 'duotoneCard', {
      bakeFps: 60,
      createCanvas: nodeCanvasFactory,
      onProgress: (e) => events.push(e),
    });
    assert.equal(bake.fps, 60);
    assert.equal(bake.frames.length, 180);
    assert.equal(events.length, 180);
    assert.equal(events.at(-1).done, 180);
    for (const f of bake.frames) {
      assert.equal(typeof f.dataUrl, 'string');
      assert.ok(f.dataUrl.startsWith('data:image/png;base64,'));
    }
    assert.deepEqual(bake.crop, { x: 266, y: 95, w: 415, h: 403 });
  });

  test('exported Lottie embeds 180 aligned PNG assets and ip=j/op=j+1 layers', () => {
    assert.equal(bakeExport.target, 'lottie');
    assert.equal(bakeExport.filename, 'effect-bake.lottie.json');
    const summary = bakeExport.report.bakes[0];
    assert.equal(summary.rootId, 'duotoneCard');
    assert.equal(summary.frameCount, 180);
    assert.equal(summary.fps, 60);
    assert.deepEqual(summary.crop, { x: 266, y: 95, w: 415, h: 403 });
    assert.ok(summary.pngBytes > 1_000_000);
    assert.ok(bakeExport.report.contentBytes > 1_000_000);
    assert.ok(bakeExport.report.diagnostics.some((d) => d.code === 'CAP_BAKE_PLANNED'));

    assert.equal(bakeDoc.assets.length, 180);
    for (const asset of bakeDoc.assets) {
      assert.equal(asset.w, 415);
      assert.equal(asset.h, 403);
      assert.equal(asset.u, '');
      assert.equal(asset.e, 1);
      assert.ok(asset.p.startsWith('data:image/png;base64,'));
    }
    for (let j = 0; j < 180; j += 1) {
      const layer = layerByLn(bakeDoc, `mx-bake-duotoneCard-${j}`);
      assert.ok(layer, `bake layer ${j}`);
      assert.equal(layer.ty, 2);
      assert.equal(layer.ip, j);
      assert.equal(layer.op, j + 1);
      assert.equal(layer.refId, `mx-bake-duotoneCard-${j}`);
      assert.deepEqual(layer.ks.p.k, [266 + 415 / 2, 95 + 403 / 2]);
      assert.deepEqual(layer.ks.a.k, [415 / 2, 403 / 2]);
    }
    // The baked root and all its descendants are replaced, not duplicated.
    assert.equal(layerByLn(bakeDoc, 'mx-duotoneCard'), undefined);
    assert.equal(layerByLn(bakeDoc, 'mx-dtCircleRed'), undefined);
    assert.equal(layerByLn(bakeDoc, 'mx-dtBar'), undefined);
    // Other top-level sample nodes (background, safe frame, accent) remain.
    assert.ok(layerByLn(bakeDoc, 'mx-bg'));
    assert.ok(layerByLn(bakeDoc, 'mx-safeFrame'));
    assert.ok(layerByLn(bakeDoc, 'mx-accent'));
  });
});

describe('animated SVG / native SMIL contract', () => {
  const svg = compileSvg(nested);

  test('document header and exchange marker', () => {
    assert.ok(svg.startsWith('<?xml version="1.0"'));
    contains(svg, '<svg xmlns="http://www.w3.org/2000/svg"');
    contains(svg, 'width="960" height="600" viewBox="0 0 960 600"');
    contains(svg, 'data-mx-format="motion-exchange-svg"');
    contains(svg, 'data-mx-project="nested-transforms"');
    assert.ok(svg.trimEnd().endsWith('</svg>'));
    // The compiler itself does not inject capture-time negative begins.
    assert.equal(svg.includes('begin="-'), false);
  });

  test('wrapper nesting order is position -> rotation -> scale -> anchor hook', () => {
    const machineWrapper = svg.indexOf('data-mx-wrapper="machine"');
    const machineHook = svg.indexOf('id="mx-machine"');
    const gearWrapper = svg.indexOf('data-mx-wrapper="gear"');
    const gearHook = svg.indexOf('id="mx-gear"');
    const bodyHook = svg.indexOf('id="mx-gearBody"');
    assert.ok(machineWrapper >= 0 && machineWrapper < machineHook);
    assert.ok(machineHook < gearWrapper);
    assert.ok(gearWrapper < gearHook);
    assert.ok(gearHook < bodyHook);
    // Constant machine position is a static translate on the outer wrapper.
    contains(svg, '<g transform="translate(480 300)">');
    // gearBody paint survives as a real path with the authored d.
    contains(svg, 'id="mx-gearBody"');
    assert.match(svg, /<path d="M0 -150 C/);
    contains(svg, 'stroke="#ffe3a3"');
    contains(svg, 'stroke-width="6"');
  });

  test('easing maps to keySplines 1:1 on spline-safe segments', () => {
    // gear rotation has two ease-in-out segments; the joined spline list
    // lives inside one keySplines attribute.
    contains(svg, 'keySplines="0.42 0 0.58 1;0.42 0 0.58 1"');
    // Machine linear spin is the identity bezier (single segment).
    contains(svg, 'keySplines="0 0 1 1"');
    contains(svg, 'calcMode="spline"');
    contains(svg, 'attributeName="transform" type="rotate"');
  });

  test('nonlinear sample: spline lanes and the back-out dense 60fps fallback', () => {
    const neSvg = compileSvg(nonlinear);
    contains(neSvg, 'data-mx-project="nonlinear-easing"');
    // Linear ball position uses spline timing with identity control points.
    const linearStart = neSvg.indexOf('data-mx-wrapper="ballLinear"');
    const linearSeg = neSvg.slice(linearStart, linearStart + 3000);
    contains(linearSeg, 'calcMode="spline"');
    contains(linearSeg, 'keySplines="0 0 1 1"');

    // back-out has y1=1.56 which Blink rejects in keySplines: the compiler
    // must emit the dense linear grid instead (181 slots at 60fps).
    const backStart = neSvg.indexOf('data-mx-wrapper="ballBack"');
    const backSeg = neSvg.slice(backStart, backStart + 12000);
    const animTag = backSeg.match(/<animateTransform[^>]*\/>/);
    assert.ok(animTag, 'ballBack position animateTransform');
    contains(animTag[0], 'calcMode="linear"');
    assert.equal(animTag[0].includes('keySplines'), false);
    const values = animTag[0].match(/values="([^"]*)"/)[1];
    assert.equal(values.split(';').length, 181);
    assert.equal(animTag[0].match(/keyTimes="([^"]*)"/)[1].split(';').length, 181);
  });

  test('path morph compiles d animations: overshoot segment falls back to dense grid, safe wave keeps splines', () => {
    const pmSvg = compileSvg(morph);
    const dTags = [...pmSvg.matchAll(/<animate\s+attributeName="d"[^>]*?\/>/g)].map((m) => m[0]);
    assert.equal(dTags.length, 2, 'blob and wave each have one d animation');

    // Blob keyframe 1 uses the overshoot bezier (y1=1.4 > 1), so the whole
    // d element takes the dense 193-slot grid over the 3.2s @60fps timeline.
    const blobTag = dTags[0];
    contains(blobTag, 'calcMode="linear"');
    assert.equal(blobTag.includes('keySplines'), false);
    assert.equal(blobTag.match(/values="([^"]*)"/)[1].split(';').length, 193);
    assert.equal(blobTag.match(/keyTimes="([^"]*)"/)[1].split(';').length, 193);

    // Wave has three authored d values and only safe ease-in-out segments.
    const waveTag = dTags[1];
    contains(waveTag, 'calcMode="spline"');
    contains(waveTag, 'keySplines="0.42 0 0.58 1;0.42 0 0.58 1"');
    assert.equal(waveTag.match(/values="([^"]*)"/)[1].split(';').length, 3);
  });

  test('duotone compiles to the exact Rec.601 + ramp filter with sRGB region', () => {
    const ebSvg = compileSvg(effect);
    contains(ebSvg, '<filter id="mx-filter-duotoneCard" x="-30%" y="-30%" width="160%" height="160%" color-interpolation-filters="sRGB">');
    contains(ebSvg, 'values="0.299 0.587 0.114 0 0  0.299 0.587 0.114 0 0  0.299 0.587 0.114 0 0  0 0 0 1 0"');
    // dark #141225 = (20,18,37), light #ffd166 = (255,209,102).
    contains(ebSvg, '<feFuncR type="linear" slope="0.9216" intercept="0.0784"/>');
    contains(ebSvg, '<feFuncG type="linear" slope="0.749" intercept="0.0706"/>');
    contains(ebSvg, '<feFuncB type="linear" slope="0.2549" intercept="0.1451"/>');
    contains(ebSvg, 'id="mx-duotoneCard" data-mx-node="duotoneCard"');
    contains(ebSvg, 'filter="url(#mx-filter-duotoneCard)"');
    // SVG target needs no raster bake.
    const report = checkExport(effect, 'svg');
    assert.equal(report.bakePlan.length, 0);
  });
});

describe('time remap: per-segment export decisions and frame-grid encoding', () => {
  const remapNode = remapSample.layers.find((l) => l.id === 'warpRoot');
  const opFrames = durationFrames(remapSample.duration, remapSample.fps);

  test('capability check records a vector-bake decision, warning and lossy ledger on both targets', () => {
    for (const target of ['lottie', 'svg']) {
      const check = checkExport(remapSample, target);
      assert.deepEqual(check.diagnostics.filter((d) => d.severity === 'error'), []);
      const decision = check.expressionDecisions.find((d) => d.nodeId === 'warpRoot');
      assert.ok(decision, `${target}: decision present`);
      assert.equal(decision.kind, 'time-remap');
      assert.equal(decision.strategy, 'vector-baked');
      assert.equal(decision.hasHold, true);
      assert.equal(decision.nonLinear, true);
      assert.equal(decision.segments, 4);
      assert.ok(decision.editabilityLost.length >= 3);
      const warn = check.diagnostics.find((d) => d.code === 'CAP_REMAP_VECTOR_SAMPLED');
      assert.ok(warn && warn.severity === 'warning' && warn.loc.nodeId === 'warpRoot');
      assert.equal(check.bakePlan.length, 0, `${target}: vector bake never schedules PNG frames`);
      const lossy = check.lossyNodes.find((n) => n.nodeId === 'warpRoot');
      assert.ok(lossy && lossy.reason === 'time-remap' && lossy.targetStrategy === 'vector-baked');
    }
  });

  test('vectorBake:false only rasterizes on Lottie and is rejected with --no-bake semantics', () => {
    const svgCheck = checkExport(remapSample, 'svg', { vectorBake: false });
    assert.equal(svgCheck.expressionDecisions[0].strategy, 'vector-baked',
      'SVG has no raster pipeline: the opt-out cannot downgrade it');

    const lotCheck = checkExport(remapSample, 'lottie', { vectorBake: false, bake: true });
    assert.equal(lotCheck.expressionDecisions[0].strategy, 'raster-baked');
    assert.equal(lotCheck.bakePlan[0].rootId, 'warpRoot');
    assert.equal(lotCheck.bakePlan[0].timeRemap, true);
    assert.ok(lotCheck.diagnostics.some((d) => d.code === 'CAP_REMAP_RASTER_BAKED'));

    const noBake = checkExport(remapSample, 'lottie', { vectorBake: false, bake: false });
    assert.ok(noBake.diagnostics.some((d) => d.code === 'CAP_BAKE_DISABLED' && d.loc.nodeId === 'warpRoot'));
  });

  test('Lottie: remap owner keeps native curves while descendants become dense linear frame keys', () => {
    const doc = compileLottie(remapSample);
    const owner = layerByLn(doc, 'mx-warpRoot');
    const spinner = layerByLn(doc, 'mx-warpSpinner');
    const morphLayer = layerByLn(doc, 'mx-warpMorph');

    // Owner position stays on authored keyframes (4 keys, authored tangents).
    assert.equal(owner.ks.p.a, 1);
    assert.equal(owner.ks.p.k.length, 4);
    assert.equal(owner.ks.p.k[0].t, 0);
    assert.ok(owner.ks.p.k[0].o.x.length === 2, 'owner vec2 keeps per-dimension handles');

    // Descendant rotation is re-sampled onto the full frame grid (opFrames+1
    // linear keys, zero handles), regardless of its authored 2 keyframes.
    assert.equal(spinner.ks.r.a, 1);
    assert.equal(spinner.ks.r.k.length, opFrames + 1);
    assert.deepEqual(spinner.ks.r.k[0].t, 0);
    assert.deepEqual(spinner.ks.r.k.at(-1).t, opFrames);
    assert.deepEqual(spinner.ks.r.k[7].o, { x: [0], y: [0] });
    assert.deepEqual(spinner.ks.r.k[7].i, { x: [1], y: [1] });
    assert.equal(spinner.ks.r.k.at(-1).o, undefined);
    assertLottieKeyframeContract(doc);

    // Dense values equal the reference track evaluated at remapped local time.
    const rotationTrack = remapNode.children[0].transform.rotation;
    for (const frame of [0, 30, 72, 90, 108, 150, 200, 240]) {
      const wallT = frame / 60;
      const localT = evalTimeRemap(remapNode.timeRemap, wallT);
      const expected = Math.round(evalTrack(rotationTrack, localT, 0) * 1000) / 1000;
      assert.deepEqual(spinner.ks.r.k[frame].s, [expected], `frame ${frame}`);
    }

    // Path morph under the remap becomes dense shape keyframes on the grid.
    const sh = morphLayer.shapes[0].it.find((i) => i.ty === 'sh');
    assert.equal(sh.ks.a, 1);
    assert.equal(sh.ks.k.length, opFrames + 1);
    assert.equal(typeof sh.ks.k[10].o.x, 'number', 'shape tangents stay bare scalars');
  });

  test('SVG: owner wrappers keep keySplines while remapped descendants force dense linear slots', () => {
    const svg = compileSvg(remapSample);
    const ownerStart = svg.indexOf('data-mx-wrapper="warpRoot"');
    const spinnerStart = svg.indexOf('data-mx-wrapper="warpSpinner"');
    const ownerSeg = svg.slice(ownerStart, spinnerStart);
    // The owner is NOT remapped: its scale track has spline-safe ease-in-out
    // segments and must keep native keySplines (no dense remap sampling).
    assert.ok(ownerSeg.includes('calcMode="spline"'), 'owner keeps native spline animation');
    assert.ok(ownerSeg.includes('keySplines='), 'owner emits authored easing tangents');

    const morphStart = svg.indexOf('id="mx-warpMorph"');
    const spinnerSeg = svg.slice(spinnerStart, morphStart);
    const rotateTag = spinnerSeg.match(/<animateTransform[^>]*type="rotate"[^>]*>/);
    assert.ok(rotateTag, 'spinner rotation animateTransform present');
    contains(rotateTag[0], 'calcMode="linear"');
    assert.equal(rotateTag[0].includes('keySplines'), false);
    // 4s @60fps -> 241 dense slots.
    assert.equal(rotateTag[0].match(/values="([^"]*)"/)[1].split(';').length, 241);

    // The morph path under the remap is also dense (not authored 4-key spline).
    // Dense path slots make this tag very large, so search the document tail.
    const morphSeg = svg.slice(morphStart);
    const dTag = morphSeg.match(/<animate\s+attributeName="d"[\s\S]*?\/>/);
    assert.ok(dTag);
    contains(dTag[0], 'calcMode="linear"');
    assert.equal(dTag[0].match(/values="([^"]*)"/)[1].split(';').length, 241);
  });

  test('export report surfaces the decision ledger and keeps artifacts vector', async () => {
    for (const target of ['lottie', 'svg']) {
      const out = await exportAsset(remapSample, target, { rasterizer });
      assert.equal(out.report.diagnostics.filter((d) => d.severity === 'error').length, 0);
      assert.equal(out.report.expressionDecisions[0].nodeId, 'warpRoot');
      assert.equal(out.report.lossyRoundTrip[0].reason, 'time-remap');
      assert.equal(out.report.bakes.length, 0, 'vector strategy emits no PNG frames');
      assert.ok(out.report.contentBytes > 1000);
    }
  });
});

describe('CLI auxiliary entry point', () => {
  test('list prints the samples and pinned targets', () => {
    const r = spawnCli(['list']);
    assert.equal(r.status, 0, r.stderr);
    for (const id of ['nested-transforms', 'nonlinear-easing', 'path-morph', 'effect-bake', 'time-remap-nested']) {
      contains(r.stdout, id);
    }
    contains(r.stdout, 'lottie');
    contains(r.stdout, 'svg');
    contains(r.stdout, '5.12.2');
  });

  test('export a built-in project to SVG and Lottie into an out dir', () => {
    const out = path.join(tmpRoot, 'cli-export');
    const svgRun = spawnCli(['export', 'nested-transforms', '--target', 'svg', '--out', out]);
    assert.equal(svgRun.status, 0, svgRun.stderr);
    const svgFile = path.join(out, 'nested-transforms.svg');
    assert.ok(fs.existsSync(svgFile));
    contains(fs.readFileSync(svgFile, 'utf8'), 'data-mx-format="motion-exchange-svg"');
    assert.ok(fs.existsSync(path.join(out, 'nested-transforms.svg.report.json')));

    const lotRun = spawnCli(['export', 'nested-transforms', '--target', 'lottie', '--out', out]);
    assert.equal(lotRun.status, 0, lotRun.stderr);
    const lotFile = path.join(out, 'nested-transforms.lottie.json');
    assert.ok(fs.existsSync(lotFile));
    const doc = JSON.parse(fs.readFileSync(lotFile, 'utf8'));
    assert.equal(doc.v, '5.12.2');
    assert.ok(doc.layers.some((l) => l.ln === 'mx-gearBody'));
  });

  test('export accepts a custom project JSON file', () => {
    const mini = {
      format: 'motion-exchange', version: 1, id: 'mini-cli', name: 'Mini CLI',
      width: 320, height: 240, fps: 60, duration: 1, background: '#000000', colorSpace: 'sRGB',
      checkFrames: [0, 30],
      layers: [
        { id: 'bg', kind: 'shape', shape: 'rect', x: 0, y: 0, w: 320, h: 240, fill: '#101020' },
        {
          id: 'dot', kind: 'shape', shape: 'ellipse', cx: 0, cy: 0, rx: 20, ry: 20, fill: '#ff6b9d',
          transform: {
            position: { x: 80, y: 120 },
            rotation: { keyframes: [{ t: 0, v: 0, ease: 'linear' }, { t: 1, v: 360, ease: 'linear' }] },
          },
        },
      ],
    };
    const jsonPath = path.join(tmpRoot, 'mini-project.json');
    fs.writeFileSync(jsonPath, JSON.stringify(mini));
    const out = path.join(tmpRoot, 'cli-custom');
    const r = spawnCli(['export', jsonPath, '--target', 'svg', '--out', out]);
    assert.equal(r.status, 0, r.stderr);
    const svg = fs.readFileSync(path.join(out, 'mini-cli.svg'), 'utf8');
    contains(svg, 'id="mx-dot"');
    contains(svg, 'attributeName="transform" type="rotate"');
  });

  test('--no-bake on the bake sample exits 1 with the located diagnostic', () => {
    const out = path.join(tmpRoot, 'cli-nobake');
    const r = spawnCli(['export', 'effect-bake', '--target', 'lottie', '--out', out, '--no-bake']);
    assert.equal(r.status, 1);
    contains(r.stderr, 'CAP_BAKE_DISABLED');
    contains(r.stderr, 'duotoneCard');
    assert.equal(fs.existsSync(path.join(out, 'effect-bake.lottie.json')), false);
  });

  test('build-assets produces the full 5x2 tree, manifest and reports', () => {
    const assetsDir = path.join(tmpRoot, 'dist', 'assets');
    const r = spawnCli(['build-assets', '--out', assetsDir], { timeout: 300000 });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const manifest = JSON.parse(fs.readFileSync(path.join(assetsDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.assets.length, 10);
    for (const entry of manifest.assets) {
      assert.ok(fs.existsSync(path.join(assetsDir, entry.filename)), entry.filename);
      assert.ok(entry.bytes > 1000);
      assert.equal(entry.diagnostics.error, 0);
    }
    const reportDir = path.join(tmpRoot, 'dist', 'reports');
    assert.equal(fs.readdirSync(reportDir).filter((f) => f.endsWith('.report.json')).length, 10);
    const bakeAsset = JSON.parse(fs.readFileSync(path.join(assetsDir, 'effect-bake.lottie.json'), 'utf8'));
    assert.equal(bakeAsset.assets.length, 180);
    assert.equal(bakeAsset.layers.filter((l) => String(l.ln || '').startsWith('mx-bake-')).length, 180);
  });
});

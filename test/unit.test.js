// Pure unit tests for the exchange core: affine conventions, node transform
// order/anchors, easing solver, time mapping, path parsing/morphing/Lottie
// shape conversion, colors and project validation.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  identity, translation, scaling, rotationDeg, multiply, applyPoint,
  nodeMatrix, decompose, matricesClose, cubicBezier, resolveEase,
} from '../src/core/math.js';
import { secondsToFrame, frameToSeconds, durationFrames, quantizeTimeToFrame } from '../src/core/time.js';
import {
  parsePathD, pathSignature, serializeCommands, interpolatePathD, pathPoints,
  pathToLottieShape, parseColor, colorToUnit, rgbaString,
} from '../src/core/path.js';
import { evalScene, evalTransform, evalTrack } from '../src/core/eval.js';
import { validateProject } from '../src/core/model.js';
import { PROJECTS } from '../src/core/projects.js';

const approx = (actual, expected, eps = 1e-9) => {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected} (±${eps})`);
};

describe('affine math and coordinate conventions', () => {
  test('identity and basic constructors', () => {
    assert.deepEqual(identity(), { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    assert.deepEqual(translation(12, 34), { a: 1, b: 0, c: 0, d: 1, e: 12, f: 34 });
    assert.deepEqual(scaling(2, 3), { a: 2, b: 0, c: 0, d: 3, e: 0, f: 0 });
  });

  test('positive rotation is clockwise in the y-down canvas frame', () => {
    const r90 = rotationDeg(90);
    const p = applyPoint(r90, { x: 1, y: 0 });
    approx(p.x, 0, 1e-12);
    approx(p.y, 1, 1e-12); // (1,0) -> (0,1): right direction rotates down
    const pNeg = applyPoint(r90, { x: 0, y: -1 });
    approx(pNeg.x, 1, 1e-12);
    approx(pNeg.y, 0, 1e-12); // up vector -> right
  });

  test('multiply applies the right matrix first (m1*m2)', () => {
    // translate then rotate: a point at local (1,0) rotated first then moved.
    const m = multiply(translation(100, 200), rotationDeg(90));
    const p = applyPoint(m, { x: 1, y: 0 });
    approx(p.x, 100, 1e-12);
    approx(p.y, 201, 1e-12);
  });

  test('nodeMatrix maps the anchor point to position (order T(p) R S T(-a))', () => {
    const m = nodeMatrix({
      position: { x: 100, y: 200 }, anchor: { x: 5, y: 5 },
      scale: { x: 1, y: 1 }, rotation: 0,
    });
    const anchorImage = applyPoint(m, { x: 5, y: 5 });
    approx(anchorImage.x, 100);
    approx(anchorImage.y, 200);
    // Geometry origin is offset by -anchor before the translation.
    const origin = applyPoint(m, { x: 0, y: 0 });
    approx(origin.x, 95);
    approx(origin.y, 195);
  });

  test('rotation about a non-zero anchor keeps the anchor fixed at position', () => {
    const m = nodeMatrix({
      position: { x: 0, y: 0 }, anchor: { x: 10, y: 0 },
      scale: { x: 1, y: 1 }, rotation: 90,
    });
    const anchorImage = applyPoint(m, { x: 10, y: 0 });
    approx(anchorImage.x, 0, 1e-10);
    approx(anchorImage.y, 0, 1e-10);
    // The geometry origin (left of the anchor) rotates clockwise to above it.
    const origin = applyPoint(m, { x: 0, y: 0 });
    approx(origin.x, 0, 1e-10);
    approx(origin.y, -10, 1e-10);
  });

  test('scale applies around the anchor before rotation/translation', () => {
    const m = nodeMatrix({
      position: { x: 0, y: 0 }, anchor: { x: 10, y: 0 },
      scale: { x: 2, y: 2 }, rotation: 0,
    });
    // Point at anchor stays; point one unit right of anchor maps to two right.
    approx(applyPoint(m, { x: 10, y: 0 }).x, 0);
    approx(applyPoint(m, { x: 11, y: 0 }).x, 2);
    approx(applyPoint(m, { x: 0, y: 0 }).x, -20);
  });

  test('evalScene composes nested world matrices DFS pre-order', () => {
    const project = {
      format: 'motion-exchange', version: 1, width: 320, height: 240, fps: 60, duration: 1,
      background: '#000000', layers: [
        { id: 'root', kind: 'group', transform: { position: { x: 10, y: 20 } }, children: [
          { id: 'child', kind: 'shape', shape: 'rect', x: 0, y: 0, w: 1, h: 1,
            transform: { position: { x: 30, y: 40 } } },
        ] },
      ],
    };
    const records = evalScene(project, 0);
    assert.deepEqual(records.map((r) => r.node.id), ['root', 'child']);
    const child = records.find((r) => r.node.id === 'child');
    approx(child.worldMat.e, 40);
    approx(child.worldMat.f, 60);
    assert.equal(child.parent.id, 'root');
    assert.equal(child.depth, 1);
  });

  test('decompose recovers translation/scale/rotation', () => {
    const m = nodeMatrix({
      position: { x: 120, y: 80 }, anchor: { x: 0, y: 0 },
      scale: { x: 2, y: 3 }, rotation: 30,
    });
    const d = decompose(m);
    approx(d.tx, 120, 1e-9);
    approx(d.ty, 80, 1e-9);
    approx(d.scaleX, 2, 1e-9);
    approx(d.scaleY, 3, 1e-9);
    approx(d.rotation, 30, 1e-9);
    assert.ok(matricesClose(m, m, 0));
    assert.equal(matricesClose(m, identity(), 1e-6), false);
  });
});

describe('easing', () => {
  test('linear bezier is the identity curve and endpoints are fixed', () => {
    const e = cubicBezier(0, 0, 1, 1);
    approx(e(0), 0);
    approx(e(0.37), 0.37, 1e-12);
    approx(e(1), 1);
  });

  test('presets have the expected timing character', () => {
    approx(resolveEase('ease-in')(0.5), 0.3154, 2e-3); // slow start
    assert.ok(resolveEase('ease-in')(0.5) < 0.4);
    assert.ok(resolveEase('ease-out')(0.5) > 0.6); // fast start
    approx(resolveEase('ease-out')(0.5), 0.6846, 2e-3);
    const back = resolveEase('back-out');
    assert.ok(back(0.5) > 1, 'back-out must overshoot past 1');
    approx(back(0.5), 1.0874, 2e-3);
    assert.equal(resolveEase('hold')(0.5), 0);
    assert.equal(resolveEase('hold')(0.999), 0);
    assert.equal(resolveEase('hold')(1), 1);
  });

  test('resolveEase accepts object specs, null and unknown strings', () => {
    const custom = resolveEase({ type: 'cubic-bezier', x1: 0.42, y1: 0, x2: 0.58, y2: 1 });
    approx(custom(0.5), 0.5, 1e-9);
    assert.equal(resolveEase(null)(0.5), 0.5);
    assert.equal(resolveEase('does-not-exist')(0.25), 0.25);
    assert.equal(resolveEase({ type: 'linear' })(0.25), 0.25);
  });

  test('evalTrack interpolates keyframes with the segment easing and clamps', () => {
    const track = { keyframes: [
      { t: 0, v: 0, ease: 'linear' },
      { t: 1, v: 10, ease: 'linear' },
    ] };
    assert.equal(evalTrack(track, 0.5), 5);
    assert.equal(evalTrack(track, -1), 0);
    assert.equal(evalTrack(track, 2), 10);
    assert.equal(evalTrack(null, 0, 7), 7);
    assert.deepEqual(evalTrack({ x: 1, y: 2 }, 0), { x: 1, y: 2 });
    // Single keyframe track is constant.
    assert.equal(evalTrack({ keyframes: [{ t: 0, v: 3 }] }, 99), 3);
  });

  test('evalTransform resolves every component with defaults', () => {
    const t = evalTransform({}, 0);
    assert.deepEqual(t.position, { x: 0, y: 0 });
    assert.deepEqual(t.scale, { x: 1, y: 1 });
    assert.equal(t.rotation, 0);
    assert.equal(t.opacity, 1);
  });
});

describe('time mapping', () => {
  test('seconds <-> frames at the project fps', () => {
    assert.equal(secondsToFrame(0.1833333, 60), 11);
    assert.equal(secondsToFrame(3.2, 60), 192);
    assert.equal(durationFrames(3.0, 60), 180);
    approx(frameToSeconds(11, 60), 11 / 60);
    approx(quantizeTimeToFrame(0.1833, 60), 11 / 60, 1e-12);
    assert.equal(secondsToFrame(0.15, 60), 9);
  });
});

describe('path parsing and morphing', () => {
  test('parses absolute and relative commands and normalizes to absolute', () => {
    const p = parsePathD('M0 0 l10 10 L20 0 Z');
    assert.equal(p.closed, true);
    assert.equal(p.commands[0].cmd, 'M');
    assert.deepEqual(p.commands[0].args, [0, 0]);
    // relative l from cursor (0,0) -> absolute (10,10)
    assert.equal(p.commands[1].cmd, 'L');
    assert.deepEqual(p.commands[1].args, [10, 10]);
    assert.deepEqual(p.commands[2].args, [20, 0]);
    assert.equal(p.commands[3].cmd, 'Z');
  });

  test('rejects unsupported commands, bad numbers and multiple M subpaths', () => {
    assert.throws(() => parsePathD(''), /empty path/);
    assert.throws(() => parsePathD('M0 0 X1 2'), /expected command/);
    assert.throws(() => parsePathD('M0 0 L1'), /bad number/);
    assert.throws(() => parsePathD('M0 0 L10 0 M20 0 L30 0'), /multiple subpaths/);
    assert.throws(() => parsePathD('L1 2'), /no M/);
  });

  test('signature captures command/arity structure', () => {
    assert.equal(pathSignature(parsePathD('M0 0 L1 1 Z')), 'M2|L2|Z0');
    assert.equal(pathSignature(parsePathD('M0 0 C1 2 3 4 5 6')), 'M2|C6');
  });

  test('interpolatePathD lerps matching signatures and rejects mismatches', () => {
    const out = interpolatePathD('M0 0 L10 0', 'M0 0 L20 0', 0.5);
    assert.equal(out, 'M0 0 L15 0');
    assert.equal(interpolatePathD('M0 0 L10 0', 'M0 0 L20 0', 0), 'M0 0 L10 0');
    assert.equal(interpolatePathD('M0 0 L10 0', 'M0 0 L20 0', 1), 'M0 0 L20 0');
    assert.throws(
      () => interpolatePathD('M0 0 L10 0', 'M0 0 C1 2 3 4 5 6', 0.5),
      /signature mismatch/,
    );
  });

  test('pathPoints collects every coordinate argument', () => {
    const pts = pathPoints('M0 0 Q1 2 3 4');
    assert.deepEqual(pts, [{ x: 0, y: 0 }, { x: 1, y: 2 }, { x: 3, y: 4 }]);
  });

  test('pathToLottieShape emits relative handles and correct closed topology', () => {
    // Open polyline: three vertices, zero handles.
    const open = pathToLottieShape('M0 0 L10 0 L10 10');
    assert.equal(open.c, false);
    assert.deepEqual(open.v, [[0, 0], [10, 0], [10, 10]]);
    assert.deepEqual(open.i, [[0, 0], [0, 0], [0, 0]]);
    assert.deepEqual(open.o, [[0, 0], [0, 0], [0, 0]]);

    // Closed two-cubic loop whose last segment returns to start: the closing
    // cubic must not add a vertex and its handles land on the right vertices.
    const closed = pathToLottieShape('M0 0 C10 0 10 10 0 10 C-10 10 -10 0 0 0 Z');
    assert.equal(closed.c, true);
    assert.equal(closed.v.length, 2);
    assert.deepEqual(closed.v, [[0, 0], [0, 10]]);
    assert.deepEqual(closed.o[0], [10, 0]);   // first C out handle at v0
    assert.deepEqual(closed.i[1], [10, 0]);   // first C in handle at v1
    assert.deepEqual(closed.o[1], [-10, 0]);  // closing C out handle at v1
    assert.deepEqual(closed.i[0], [-10, 0]);  // closing C in handle at v0
  });

  test('pathToLottieShape round-trips the authored sample curves to float precision', () => {
    // Reconstruct absolute cubic commands the way lottie-web's SVG builder
    // does (vertices + relative i/o handles) and compare with the original.
    const reconstruct = (shape) => {
      const cmds = [{ cmd: 'M', args: [...shape.v[0]] }];
      const n = shape.v.length;
      const segments = shape.c ? n : n - 1;
      for (let k = 0; k < segments; k += 1) {
        const a = shape.v[k];
        const b = shape.v[(k + 1) % n];
        cmds.push({
          cmd: 'C',
          args: [
            a[0] + shape.o[k][0], a[1] + shape.o[k][1],
            b[0] + shape.i[(k + 1) % n][0], b[1] + shape.i[(k + 1) % n][1],
            b[0], b[1],
          ],
        });
      }
      return cmds;
    };
    const checkRoundTrip = (d, label) => {
      const original = parsePathD(d).commands.filter((c) => c.cmd !== 'Z');
      const rebuilt = reconstruct(pathToLottieShape(d));
      assert.equal(rebuilt.length, original.length, `${label}: command count`);
      let maxErr = 0;
      original.forEach((c, i) => {
        assert.equal(rebuilt[i].cmd, c.cmd, `${label}: command type ${i}`);
        c.args.forEach((v, k) => { maxErr = Math.max(maxErr, Math.abs(v - rebuilt[i].args[k])); });
      });
      assert.ok(maxErr < 1e-5, `${label}: max reconstruction error ${maxErr}`);
    };

    const nested = PROJECTS.find((p) => p.id === 'nested-transforms');
    const gearBody = nested.layers
      .find((l) => l.id === 'machine').children
      .find((c) => c.id === 'gear').children
      .find((c) => c.id === 'gearBody');
    checkRoundTrip(gearBody.path, 'gearBody');

    const morph = PROJECTS.find((p) => p.id === 'path-morph');
    checkRoundTrip(morph.layers.find((l) => l.id === 'blob').path.keyframes[0].d, 'blob-A');
    checkRoundTrip(morph.layers.find((l) => l.id === 'wave').path.keyframes[0].d, 'wave-A');
  });
});

describe('color conventions', () => {
  test('parseColor / colorToUnit use sRGB 0..1 floats', () => {
    assert.deepEqual(parseColor('#ff4d6d'), { r: 255, g: 77, b: 109 });
    const u = colorToUnit('#ffffff');
    approx(u[0], 1); approx(u[1], 1); approx(u[2], 1);
    const black = colorToUnit('#000000');
    assert.deepEqual(black, [0, 0, 0]);
    assert.equal(rgbaString('#5b8cff', 0.94), 'rgba(91,140,255,0.94)');
    assert.throws(() => parseColor('#fff'), /#rrggbb/);
    assert.throws(() => parseColor('red'), /#rrggbb/);
  });
});

describe('project validation against the delivered samples', () => {
  test('every shipped sample validates with zero errors', () => {
    assert.ok(PROJECTS.length >= 4);
    for (const project of PROJECTS) {
      const result = validateProject(project);
      assert.deepEqual(
        result.errors.map((d) => `${d.code}@${d.loc?.nodeId || d.loc?.path || '?'}`),
        [],
        `${project.id} should validate: ${result.errors.map((d) => d.message).join('; ')}`,
      );
    }
  });

  test('locates bad colors, ids, times and morph signature mismatches', () => {
    const base = structuredClone(PROJECTS[0]);
    base.id = 'unit-mutation';
    base.background = 'not-a-color';
    const badColor = validateProject(base);
    assert.ok(badColor.errors.some((d) => d.code === 'MODEL_BAD_COLOR' && d.loc.path === 'background'));

    const dup = structuredClone(PROJECTS[0]);
    dup.layers.push(structuredClone(dup.layers[0]));
    const dupResult = validateProject(dup);
    assert.ok(dupResult.errors.some((d) => d.code === 'MODEL_DUPLICATE_ID'));

    const morph = structuredClone(PROJECTS.find((p) => p.id === 'path-morph'));
    const blob = morph.layers.find((l) => l.id === 'blob');
    blob.path.keyframes[1].d = 'M0 0 L10 0 L10 10 Z'; // different signature
    const morphResult = validateProject(morph);
    assert.ok(morphResult.errors.some((d) => d.code === 'MODEL_PATH_MORPH_MISMATCH' && d.loc.nodeId === 'blob'));

    const badTime = structuredClone(PROJECTS.find((p) => p.id === 'nonlinear-easing'));
    badTime.layers.find((l) => l.id === 'ballLinear').transform.position.keyframes[0].t = 99;
    const timeResult = validateProject(badTime);
    assert.ok(timeResult.errors.some((d) => d.code === 'MODEL_TIME_OUT_OF_RANGE'));

    const unknownEffect = structuredClone(PROJECTS.find((p) => p.id === 'effect-bake'));
    unknownEffect.layers.find((l) => l.id === 'duotoneCard').effects = [{ type: 'blur' }];
    const effectResult = validateProject(unknownEffect);
    assert.ok(effectResult.errors.some((d) => d.code === 'MODEL_UNKNOWN_EFFECT' && d.loc.nodeId === 'duotoneCard'));
  });
});

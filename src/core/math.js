// 2D affine math in Canvas/SVG matrix convention:
//   | a c e |     x' = a*x + c*y + e
//   | b d f |     y' = b*x + d*y + f
// Coordinate convention: canvas pixels, origin top-left, y down,
// positive rotation angles are clockwise (matches SVG/CSS rotate).

export function identity() {
  return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
}

export function translation(tx, ty) {
  return { a: 1, b: 0, c: 0, d: 1, e: tx, f: ty };
}

export function scaling(sx, sy) {
  return { a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 };
}

// Positive degrees -> clockwise in a y-down frame.
export function rotationDeg(deg) {
  const r = (deg * Math.PI) / 180;
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  return { a: cos, b: sin, c: -sin, d: cos, e: 0, f: 0 };
}

// Returns m1 * m2 (points are transformed by m2 first, then m1).
export function multiply(m1, m2) {
  return {
    a: m1.a * m2.a + m1.c * m2.b,
    b: m1.b * m2.a + m1.d * m2.b,
    c: m1.a * m2.c + m1.c * m2.d,
    d: m1.b * m2.c + m1.d * m2.d,
    e: m1.a * m2.e + m1.c * m2.f + m1.e,
    f: m1.b * m2.e + m1.d * m2.f + m1.f,
  };
}

export function applyPoint(m, p) {
  return {
    x: m.a * p.x + m.c * p.y + m.e,
    y: m.b * p.x + m.d * p.y + m.f,
  };
}

// Node local->parent matrix with the shared exchange semantics:
//   M = T(position) * R(rotation) * S(scale) * T(-anchor)
// The anchor point (in geometry/local coordinates) maps to `position`.
export function nodeMatrix(t) {
  const anchor = t.anchor || { x: 0, y: 0 };
  const position = t.position || { x: 0, y: 0 };
  const scale = t.scale || { x: 1, y: 1 };
  const rotation = t.rotation || 0;
  const inner = multiply(scaling(scale.x, scale.y), translation(-anchor.x, -anchor.y));
  const withRot = multiply(rotationDeg(rotation), inner);
  return multiply(translation(position.x, position.y), withRot);
}

export function decompose(m) {
  const sx = Math.hypot(m.a, m.b);
  const sy = Math.hypot(m.c, m.d);
  const rotationDegValue = (Math.atan2(m.b, m.a) * 180) / Math.PI;
  return { tx: m.e, ty: m.f, scaleX: sx, scaleY: sy, rotation: rotationDegValue };
}

export function matricesClose(m1, m2, eps = 1e-4) {
  return ['a', 'b', 'c', 'd', 'e', 'f'].every((k) => Math.abs(m1[k] - m2[k]) <= eps);
}

// Standard CSS/SMIL/Lottie cubic-bezier easing. Port of the same
// Newton/bisection solver used by lottie-web's BezierEaser so the
// reference evaluator and the target runtimes agree numerically.
export function cubicBezier(x1, y1, x2, y2) {
  const A = (a1, a2) => 1 - 3 * a2 + 3 * a1;
  const B = (a1, a2) => 3 * a2 - 6 * a1;
  const C = (a1) => 3 * a1;
  const calcBezier = (t, a1, a2) => ((A(a1, a2) * t + B(a1, a2)) * t + C(a1)) * t;
  const getSlope = (t, a1, a2) => 3 * A(a1, a2) * t * t + 2 * B(a1, a2) * t + C(a1);

  const sampleSize = 11;
  const step = 1 / (sampleSize - 1);
  const samples = new Float64Array(sampleSize);
  for (let i = 0; i < sampleSize; i += 1) samples[i] = calcBezier(i * step, x1, x2);

  function getTForX(x) {
    let intervalStart = 0;
    let current = 1;
    const last = sampleSize - 1;
    while (current !== last && samples[current] <= x) {
      intervalStart += step;
      current += 1;
    }
    current -= 1;
    const dist = (x - samples[current]) / (samples[current + 1] - samples[current]);
    let guess = intervalStart + dist * step;
    const slope = getSlope(guess, x1, x2);
    if (slope >= 0.001) {
      for (let i = 0; i < 4; i += 1) {
        const s = getSlope(guess, x1, x2);
        if (s === 0) return guess;
        const err = calcBezier(guess, x1, x2) - x;
        guess -= err / s;
      }
      return guess;
    }
    if (slope === 0) return guess;
    let lo = intervalStart;
    let hi = intervalStart + step;
    for (let i = 0; i < 10; i += 1) {
      const t = (lo + hi) / 2;
      const cx = calcBezier(t, x1, x2) - x;
      if (Math.abs(cx) < 1e-7) return t;
      if (cx > 0) hi = t;
      else lo = t;
    }
    return (lo + hi) / 2;
  }

  return function ease(u) {
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    if (x1 === y1 && x2 === y2) return u;
    return calcBezier(getTForX(u), y1, y2);
  };
}

export const EASE_PRESETS = {
  linear: { type: 'cubic-bezier', x1: 0, y1: 0, x2: 1, y2: 1 },
  ease: { type: 'cubic-bezier', x1: 0.25, y1: 0.1, x2: 0.25, y2: 1 },
  'ease-in': { type: 'cubic-bezier', x1: 0.42, y1: 0, x2: 1, y2: 1 },
  'ease-out': { type: 'cubic-bezier', x1: 0, y1: 0, x2: 0.58, y2: 1 },
  'ease-in-out': { type: 'cubic-bezier', x1: 0.42, y1: 0, x2: 0.58, y2: 1 },
  'back-out': { type: 'cubic-bezier', x1: 0.34, y1: 1.56, x2: 0.64, y2: 1 },
  hold: { type: 'hold' },
};

const easeCache = new Map();

export function resolveEase(spec) {
  if (spec == null) return cubicBezier(0, 0, 1, 1);
  if (typeof spec === 'string') spec = EASE_PRESETS[spec] || EASE_PRESETS.linear;
  if (spec.type === 'hold') return (u) => (u >= 1 ? 1 : 0);
  if (spec.type === 'linear') return cubicBezier(0, 0, 1, 1);
  const key = `${spec.x1},${spec.y1},${spec.x2},${spec.y2}`;
  if (!easeCache.has(key)) easeCache.set(key, cubicBezier(spec.x1, spec.y1, spec.x2, spec.y2));
  return easeCache.get(key);
}

export function mix(a, b, u) {
  return a + (b - a) * u;
}

export function mixVec2(a, b, u) {
  return { x: mix(a.x ?? 0, b.x ?? 0, u), y: mix(a.y ?? 0, b.y ?? 0, u) };
}

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

// Evaluate a node-level time-remap track: local/subtree time s as a function
// of parent timeline time t. Keyframes share the {t, v, ease} shape as other
// tracks but both axes are seconds; `hold` segments freeze the subtree.
// Outside the authored range the remap clamps to its end values, matching
// evalTrack's clamp semantics. This is the single reference implementation
// used by the scene evaluator, both compilers' dense samplers and every
// test, so all target paths approximate the same remap function.
export function evalTimeRemap(remap, t) {
  if (!remap || !Array.isArray(remap.keyframes)) return t;
  const kfs = remap.keyframes;
  if (kfs.length === 0) return t;
  if (kfs.length === 1) return kfs[0].v;
  if (t <= kfs[0].t) return kfs[0].v;
  const last = kfs[kfs.length - 1];
  if (t >= last.t) return last.v;
  let i = 0;
  while (i < kfs.length - 1 && t >= kfs[i + 1].t) i += 1;
  const a = kfs[i];
  const b = kfs[i + 1];
  const span = b.t - a.t;
  const u = span <= 0 ? 1 : (t - a.t) / span;
  const e = resolveEase(a.ease)(u);
  return mix(a.v, b.v, e);
}

export function round3(v) {
  return Math.round(v * 1000) / 1000;
}

export function round2(v) {
  return Math.round(v * 100) / 100;
}

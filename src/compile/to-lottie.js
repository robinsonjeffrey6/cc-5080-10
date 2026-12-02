// Compile an internal motion-exchange project to a Lottie JSON document
// targeting lottie-web 5.12.2 (SVG renderer in the acceptance runtime).
//
// Mapping conventions (verified against the pinned player source):
//  - keyframe times are integer frames at fr = project.fps; seconds are
//    rounded to the frame grid (samples are authored exactly on it).
//  - segment easing E=(x1,y1,x2,y2) becomes the start keyframe handles
//    o={x:[x1],y:[y1]} / i={x:[x2],y:[y2]} for scalar tracks and
//    per-dimension arrays for vec2; lottie's BezierEaser is the same cubic
//    bezier solver as src/core/math.js (overshoot y outside [0,1] is legal
//    here, unlike SMIL keySplines). hold -> h:1.
//  - lottie-web 5.12.2 value encoding is shape-sensitive: static scalars are
//    bare k:number; keyframed scalars use s:[number] (one element) with
//    array handles or the interpolation loop silently yields the -999999
//    sentinel; vec2 uses [x,y] in both contexts; colors are 0..1 arrays.
//  - layer ks matrix order is T(p) R(-r_internal) S(s*100) T(-a); with the
//    bundled Matrix's CSS serialization this is the same y-down,
//    clockwise-positive convention as nodeMatrix (positive rotation JSON
//    degrees render clockwise).
//  - scale/opacity are percent (x0.01 on the player side).
//  - parenting uses layer ind/parent; layers array is topmost-first, so the
//    painter pre-order is reversed.
//  - path morph keyframes use identical {c,v,i,o} vertex counts and the same
//    o/i easing; the player interpolates handles with the eased progress.
//  - bake results replace an unsupported-effect subtree with a contiguous
//    block of ty:2 image-sequence layers whose data-URI assets are embedded.

import { secondsToFrame, durationFrames } from '../core/time.js';
import { pathToLottieShape } from '../core/path.js';
import { EASE_PRESETS } from '../core/math.js';
import { evalTrack, evalNodeGeometry } from '../core/eval.js';
import { evalTimeRemap } from '../core/math.js';

const CAP = (n) => Math.round(n * 1000) / 1000;

function easeSpec(ease) {
  if (ease == null) return EASE_PRESETS.linear;
  if (typeof ease === 'string') return EASE_PRESETS[ease] || EASE_PRESETS.linear;
  return ease;
}

function tangentPair(ease) {
  const e = easeSpec(ease);
  if (e.type === 'hold') return null;
  const x1 = e.x1 ?? 0;
  const y1 = e.y1 ?? 0;
  const x2 = e.x2 ?? 1;
  const y2 = e.y2 ?? 1;
  return { o: { x: CAP(x1), y: CAP(y1) }, i: { x: CAP(x2), y: CAP(y2) } };
}

// Build a Lottie property from a model track.
// kind: 'scalar' (rotation degrees / opacity 0..1 with percent=true) or
// 'vec2' (position/anchor px, scale with percent=true).
// mult folds a constant ancestor opacity product into the values.
//
// lottie-web 5.12.2 parsing contract (verified against
// player/js/utils/PropertyFactory.js):
//  - STATIC scalar is a bare number: { a:0, k:90 }. A one-element array is
//    classified MultiDimensionalProperty, leaving .v a Float32Array (opacity
//    readback then fails and SVG opacity coercion is wrong).
//  - KEYFRAMED scalar stores s as a one-element array ({ t:0, s:[0] }) and
//    its bezier handles as one-element arrays (o:{x:[0],y:[0]},
//    i:{x:[1],y:[1]}). interpolateValue reads keyData.s.length and indexes
//    keyData.s[i] / keyData.o.x[i] unconditionally; a bare s makes the loop
//    run zero times, interpolation returns undefined, and the property stays
//    at the -999999 init sentinel (the rotation matrix then consumes 999999
//    radians, producing a frozen ~77.78deg offset).
//  - vec2 uses 2-element arrays for static k and keyframe s plus per-dimension
//    handle arrays.
function buildProperty(track, fallback, fps, kind, { percent = false, frameCount = null, mult = 1, remapSampler = null } = {}) {
  // Numeric model value -> player value (scalar is a bare number; vec2 an
  // array). Used for static `k`.
  const toStaticValue = (v) => {
    if (kind === 'vec2') {
      const sx = percent ? v.x * 100 : v.x;
      const sy = percent ? v.y * 100 : v.y;
      return [CAP(sx), CAP(sy)];
    }
    return CAP((percent ? v * 100 : v) * mult);
  };
  // Keyframe `s`: scalar needs the one-element array form the player indexes.
  const toKeyValue = (v) => {
    const value = toStaticValue(v);
    return kind === 'scalar' ? [value] : value;
  };
  // Handle coordinates for one segment start: scalar -> one-element arrays,
  // vec2 -> one value per dimension.
  const handlePair = (tg, dims) => {
    if (kind === 'scalar') {
      return {
        o: { x: [tg.o.x], y: [tg.o.y] },
        i: { x: [tg.i.x], y: [tg.i.y] },
      };
    }
    return {
      o: { x: Array(dims).fill(tg.o.x), y: Array(dims).fill(tg.o.y) },
      i: { x: Array(dims).fill(tg.i.x), y: Array(dims).fill(tg.i.y) },
    };
  };

  if (track == null) return { a: 0, k: toStaticValue(fallback) };
  if (!Array.isArray(track.keyframes)) return { a: 0, k: toStaticValue(track) };

  const kfs = track.keyframes;
  if (kfs.length === 1) return { a: 0, k: toStaticValue(kfs[0].v) };

  // Frame-sampled composition path. Two cases share this encoding:
  //  (a) an ancestor group animates opacity (frameCount passed directly);
  //  (b) the node lives under a timeRemap subtree (remapSampler): each wall
  //      frame f evaluates the track at the remapped local time, so Lottie's
  //      flat per-frame timeline reproduces the non-native time warp while
  //      keeping a real vector layer. Every value is interpolated linearly
  //      between adjacent frame-grid samples.
  if (frameCount != null || remapSampler) {
    const count = frameCount ?? remapSampler.frameCount;
    const gridFps = remapSampler ? remapSampler.fps : fps;
    const keys = [];
    for (let f = 0; f <= count; f += 1) {
      const wallT = f / gridFps;
      const localT = remapSampler ? remapSampler.localTimeAt(wallT) : wallT;
      const v = remapSampler
        ? evalTrack(track, localT, fallback)
        : evalTrack(track, wallT, fallback);
      const k = { t: secondsToFrame(wallT, fps), s: toKeyValue(v) };
      if (f < count) {
        if (kind === 'vec2') {
          k.o = { x: [0, 0], y: [0, 0] };
          k.i = { x: [1, 1], y: [1, 1] };
        } else {
          k.o = { x: [0], y: [0] };
          k.i = { x: [1], y: [1] };
        }
      }
      keys.push(k);
    }
    return { a: 1, k: keys };
  }

  const keys = kfs.map((kf, j) => {
    const k = { t: secondsToFrame(kf.t, fps), s: toKeyValue(kf.v) };
    const spec = easeSpec(kf.ease);
    if (spec.type === 'hold') {
      k.h = 1;
    } else if (j < kfs.length - 1) {
      const tg = tangentPair(kf.ease);
      if (tg) {
        k.o = handlePair(tg, kind === 'vec2' ? k.s.length : 1).o;
        k.i = handlePair(tg, kind === 'vec2' ? k.s.length : 1).i;
      }
    }
    return k;
  });
  return { a: 1, k: keys };
}

function colorProperty(hex) {
  const n = parseInt(hex.slice(1), 16);
  // Full-precision 0..1 channels: the player multiplies by 255 and floors
  // for its SVG `rgb()` output; 3-decimal quantization (e.g. 20/255 ->
  // 0.078) truncates to 19 and shifts every fill/stroke pixel.
  return {
    a: 0,
    k: [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255],
  };
}

const LINE_CAP_CODE = { butt: 1, round: 2, square: 3 };
const LINE_JOIN_CODE = { miter: 1, round: 2, bevel: 3 };
const BLEND_CODE = { normal: 0, multiply: 1, screen: 2, overlay: 3, darken: 4, lighten: 5 };

function rectShapeItem(node) {
  const cx = node.x + node.w / 2;
  const cy = node.y + node.h / 2;
  return {
    ty: 'rc',
    nm: 'rect-geometry',
    p: { a: 0, k: [CAP(cx), CAP(cy)] },
    s: { a: 0, k: [CAP(node.w), CAP(node.h)] },
    r: { a: 0, k: CAP(node.rx || 0) },
    d: 1,
  };
}

function ellipseShapeItem(node) {
  return {
    ty: 'el',
    nm: 'ellipse-geometry',
    p: { a: 0, k: [CAP(node.cx), CAP(node.cy)] },
    s: { a: 0, k: [CAP(node.rx * 2), CAP(node.ry * 2)] },
    d: 1,
  };
}

function pathShapeItem(node, project, remapSampler = null) {
  const pt = node.path;
  if (typeof pt === 'string') {
    return { ty: 'sh', nm: 'path-geometry', ks: { a: 0, k: pathToLottieShape(pt) } };
  }
  const kfs = pt.keyframes;

  // Under a timeRemap subtree the morph timeline must be re-sampled on the
  // wall frame grid: evaluate the node geometry at every remapped local time
  // and emit linear shape keyframes (tangent-free interpolation between
  // fully specified {c,v,i,o} shapes).
  if (remapSampler) {
    const keys = [];
    for (let f = 0; f <= remapSampler.frameCount; f += 1) {
      const wallT = f / remapSampler.fps;
      const localT = remapSampler.localTimeAt(wallT);
      const shape = pathToLottieShape(evalNodeGeometry(node, localT).d);
      const k = { t: secondsToFrame(wallT, project.fps), s: [shape] };
      if (f < remapSampler.frameCount) {
        k.o = { x: 0, y: 0 };
        k.i = { x: 1, y: 1 };
      }
      keys.push(k);
    }
    return { ty: 'sh', nm: 'path-morph-geometry', ks: { a: 1, k: keys } };
  }

  const keys = kfs.map((kf, j) => {
    const shape = pathToLottieShape(kf.d);
    const k = { t: secondsToFrame(kf.t, project.fps), s: [shape] };
    const spec = easeSpec(kf.ease);
    if (spec.type === 'hold') {
      k.h = 1;
    } else if (j < kfs.length - 1) {
      const tg = tangentPair(kf.ease);
      if (tg) {
        // Shape keyframe tangents are scalar normalized bezier controls.
        k.o = tg.o;
        k.i = tg.i;
      }
    }
    return k;
  });
  return { ty: 'sh', nm: 'path-morph-geometry', ks: { a: 1, k: keys } };
}

function shapeGroupItem(node, project, remapSampler = null) {
  const items = [];
  if (node.shape === 'rect') items.push(rectShapeItem(node));
  else if (node.shape === 'ellipse') items.push(ellipseShapeItem(node));
  else items.push(pathShapeItem(node, project, remapSampler));

  if (node.fill) {
    items.push({ ty: 'fl', nm: 'fill', c: colorProperty(node.fill), o: { a: 0, k: 100 }, r: 1, bm: 0 });
  }
  if (node.stroke && node.strokeWidth > 0) {
    items.push({
      ty: 'st', nm: 'stroke',
      c: colorProperty(node.stroke),
      o: { a: 0, k: 100 },
      w: { a: 0, k: CAP(node.strokeWidth) },
      lc: LINE_CAP_CODE[node.strokeLinecap || 'round'] ?? 2,
      lj: LINE_JOIN_CODE[node.strokeLinejoin || 'round'] ?? 2,
      ml: 4,
      bm: 0,
    });
  }
  items.push({
    ty: 'tr', nm: 'shape-transform',
    p: { a: 0, k: [0, 0] },
    a: { a: 0, k: [0, 0] },
    s: { a: 0, k: [100, 100] },
    r: { a: 0, k: 0 },
    o: { a: 0, k: 100 },
  });
  return { ty: 'gr', nm: `${node.id}-shapes`, it: items };
}

// Effective opacity property for a shape layer. The node's own opacity track
// is always mapped directly (easing/tangents preserved). Constant ancestor
// group opacities are folded into the value scale; an animated ancestor
// group opacity forces frame-sampled composition of the whole chain so the
// Lottie flat-layer model still reproduces group opacity inheritance.
// Under a timeRemap subtree every evaluation goes through the remapped local
// time (remapSampler), including ancestor chain composition.
function opacityPropertyFor(node, ancestorGroups, project, fps, opFrames, remapSampler = null) {
  const ownTrack = node.transform?.opacity;
  const ancestorTracks = ancestorGroups.map((g) => g.transform?.opacity).filter((t) => t != null);
  const ancestorAnimated = ancestorTracks.some((t) => Array.isArray(t.keyframes) && t.keyframes.length > 1);

  const ancestorConstantProduct = ancestorTracks
    .filter((t) => !Array.isArray(t.keyframes) || t.keyframes.length === 1)
    .reduce((p, t) => p * evalTrack(t, remapSampler ? remapSampler.localTimeAt(0) : 0, 1), 1);

  if (!ancestorAnimated && !remapSampler) {
    return buildProperty(ownTrack, 1, fps, 'scalar', { percent: true, mult: ancestorConstantProduct });
  }

  const chain = [...ancestorTracks, ownTrack].filter(Boolean);
  const keys = [];
  const count = remapSampler ? remapSampler.frameCount : opFrames;
  const gridFps = remapSampler ? remapSampler.fps : fps;
  for (let f = 0; f <= count; f += 1) {
    const wallT = f / gridFps;
    const localT = remapSampler ? remapSampler.localTimeAt(wallT) : wallT;
    let v = 1;
    for (const tr of chain) v *= evalTrack(tr, localT, 1);
    // Keyframed scalar contract: s is a one-element array, handles are
    // one-element coordinate arrays (see buildProperty).
    const k = { t: secondsToFrame(wallT, fps), s: [CAP(Math.max(0, Math.min(1, v)) * 100)] };
    if (f < count) {
      k.o = { x: [0], y: [0] };
      k.i = { x: [1], y: [1] };
    }
    keys.push(k);
  }
  return { a: 1, k: keys };
}

function bakeImageLayers(bake, rootId, indCounter, opFrames) {
  const { crop, frames, fps: bakeFps } = bake;
  const layers = [];
  const assets = [];
  const projectFps = bake.projectFps || 60;
  const n = frames.length;
  frames.forEach((frame, j) => {
    const assetId = `mx-bake-${rootId}-${j}`;
    assets.push({ id: assetId, w: crop.w, h: crop.h, u: '', p: frame.dataUrl, e: 1 });
    const fStart = secondsToFrame(frame.t, projectFps);
    const fEnd = j === n - 1 ? opFrames : secondsToFrame((j + 1) / bakeFps, projectFps);
    layers.push({
      layer: {
        ddd: 0,
        ind: (indCounter.value += 1),
        ty: 2,
        nm: `${rootId} bake frame ${j + 1}/${n}`,
        ln: `mx-bake-${rootId}-${j}`,
        sr: 1,
        ip: fStart,
        op: Math.max(fStart + 1, fEnd),
        st: 0,
        refId: assetId,
        ks: {
          o: { a: 0, k: 100 },
          r: { a: 0, k: 0 },
          p: { a: 0, k: [CAP(crop.x + crop.w / 2), CAP(crop.y + crop.h / 2)] },
          a: { a: 0, k: [CAP(crop.w / 2), CAP(crop.h / 2)] },
          s: { a: 0, k: [100, 100] },
        },
      },
    });
  });
  return { layers, assets };
}

export function compileLottie(project, options = {}) {
  const fps = project.fps;
  const opFrames = durationFrames(project.duration, fps);
  // Dense re-sampling grid for remapped/frame-composed tracks. Defaults to the
  // project frame grid (one linear key per project frame); a coarser
  // sampleFps trades pixel fidelity for artifact size in the bake experiment.
  const sampleFps = options.sampleFps || fps;
  const bakeMap = new Map((options.bakes || []).map((b) => [b.rootId, { ...b, projectFps: fps }]));
  const entries = [];
  const assets = [];
  const indCounter = { value: 0 };
  const indById = new Map();

  // Build a sampler mapping wall/project time to the local time seen by a
  // descendant of the given remap-owner chain. The owner node itself is NOT
  // remapped (its own transform stays on parent time); only its subtree is.
  // The dense grid runs at sampleFps while keyframe times still use the
  // project fps, so a coarser experiment grid emits fewer, wider linear keys.
  const buildSampler = (remapOwners) => {
    if (remapOwners.length === 0) return null;
    const sampleFrames = Math.max(1, Math.round(project.duration * sampleFps));
    const localTimeAt = (wallT) => remapOwners.reduce((t, owner) => evalTimeRemap(owner.timeRemap, t), wallT);
    return { fps: sampleFps, frameCount: sampleFrames, localTimeAt };
  };

  const emitNode = (node, parentInd, ancestorGroups, remapOwners = []) => {
    if (bakeMap.has(node.id)) {
      const bake = bakeMap.get(node.id);
      const { layers, assets: bakeAssets } = bakeImageLayers(bake, node.id, indCounter, opFrames);
      assets.push(...bakeAssets);
      entries.push(...layers);
      // The baked image sequence is already in root/comp coordinates
      // (crop was computed through the ancestor chain), so no parent link.
      return;
    }

    const ind = (indCounter.value += 1);
    indById.set(node.id, ind);
    const tr = node.transform || {};
    // The remap owner's own tracks keep their authored native curves; only
    // descendants receive a sampler.
    const sampler = buildSampler(remapOwners);
    const ks = {
      o: opacityPropertyFor(node, ancestorGroups, project, fps, opFrames, sampler),
      r: buildProperty(tr.rotation, 0, fps, 'scalar', sampler ? { remapSampler: sampler } : {}),
      p: buildProperty(tr.position, { x: 0, y: 0 }, fps, 'vec2', sampler ? { remapSampler: sampler } : {}),
      a: buildProperty(tr.anchor, { x: 0, y: 0 }, fps, 'vec2', sampler ? { remapSampler: sampler } : {}),
      s: buildProperty(tr.scale, { x: 1, y: 1 }, fps, 'vec2', { percent: true, ...(sampler ? { remapSampler: sampler } : {}) }),
    };

    const layer = {
      ddd: 0,
      ind,
      ty: node.kind === 'group' ? 3 : 4,
      nm: node.name || node.id,
      ln: `mx-${node.id}`,
      sr: 1,
      ip: 0,
      op: opFrames,
      st: 0,
      ks,
    };
    if (parentInd != null) layer.parent = parentInd;
    if (node.blend && node.blend !== 'normal') layer.bm = BLEND_CODE[node.blend] ?? 0;

    if (node.kind === 'shape') {
      layer.shapes = [shapeGroupItem(node, project, sampler)];
    }
    entries.push({ layer });

    if (node.kind === 'group') {
      const nextAncestors = [...ancestorGroups, node];
      // A timeRemap owner extends the remap chain for its descendants only.
      const nextRemapOwners = node.timeRemap && Array.isArray(node.timeRemap.keyframes) && node.timeRemap.keyframes.length > 1
        ? [...remapOwners, node]
        : remapOwners;
      for (const child of node.children || []) emitNode(child, ind, nextAncestors, nextRemapOwners);
    }
  };

  for (const layerNode of project.layers || []) emitNode(layerNode, undefined, [], []);

  // Sanity: every bake plan root must have data.
  for (const rootId of bakeMap.keys()) {
    if (!entries.some((e) => e.layer.ln?.startsWith(`mx-bake-${rootId}-`))) {
      throw new Error(`compileLottie: bake data for subtree "${rootId}" produced no layers`);
    }
  }

  // layers[0] is topmost in lottie; entries are painter order (back->front),
  // so reverse. ind/parent references stay stable.
  const layers = entries.map((e) => e.layer).reverse();

  return {
    v: '5.12.2',
    fr: fps,
    ip: 0,
    op: opFrames,
    w: project.width,
    h: project.height,
    nm: project.name || project.id || 'motion-exchange',
    ddd: 0,
    assets,
    layers,
    meta: {
      generator: 'motion-exchange compiler',
      model: 'motion-exchange@1',
      projectId: project.id,
      convention: 'canvas pixels, origin top-left, y-down, positive rotation clockwise, M=T(p)R S T(-a)',
      bakedSubtrees: [...bakeMap.keys()],
    },
  };
}

export function lottieJsonString(doc) {
  return JSON.stringify(doc);
}

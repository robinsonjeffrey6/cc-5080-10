// Browser-side frame capture and property readback. Every target pixel is
// produced by the REAL target runtime:
//   - Lottie: the pinned lottie-web 5.12.2 SVG renderer plays the compiled
//     JSON; we seek it and rasterize its live serialized SVG.
//   - SVG: the compiled SMIL document is evaluated by Blink's native SMIL
//     engine. Pixel capture loads a time-shifted standalone copy (negative
//     begin puts the SMIL timeline at the requested instant) through an
//     <img>; property readback uses a live injected SVG + setCurrentTime.
// The internal Canvas2D renderer is used ONLY for the reference side of the
// diff, never as evidence that a target works.

import { pixelMetrics, buildHeatmap, comparePropertyRow } from '../src/core/diff.js';
import { renderFrame } from '../src/core/render.js';
import { evalScene, evalTransform } from '../src/core/eval.js';
import { multiply } from '../src/core/math.js';

export function createBrowserCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export function browserRasterizer() {
  return {
    createCanvas: createBrowserCanvas,
    encodeDataUrl: (canvas) => canvas.toDataURL('image/png'),
  };
}

export function nextAnimationFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

function loadImageElement(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = (e) => reject(new Error('SVG/PNG image decode failed'));
    img.src = url;
  });
}

// Reference frame from the isomorphic internal renderer.
export function captureReferenceFrame(project, t) {
  const canvas = createBrowserCanvas(project.width, project.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  renderFrame(project, t, ctx, { createCanvas: createBrowserCanvas });
  return { canvas, imageData: ctx.getImageData(0, 0, project.width, project.height) };
}

async function rasterizeSvgString(svgText, width, height) {
  const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImageElement(url);
    const canvas = createBrowserCanvas(width, height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, width, height);
    return ctx.getImageData(0, 0, width, height);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Capture a Lottie frame from a mounted lottie-web animation.
export async function captureLottieFrame(container, t, fps, width, height) {
  const anim = container.__mxAnim;
  if (!anim) throw new Error('lottie animation not mounted on container');
  const wanted = Math.round(t * fps);
  // lottie addresses frames [ip, op); totalFrames = op - ip.
  const lastFrame = Math.max(0, (anim.totalFrames || wanted + 1) - 1);
  const frame = Math.max(0, Math.min(wanted, lastFrame));
  anim.goToAndStop(frame, true);
  await nextAnimationFrame();
  const svg = container.querySelector('svg');
  if (!svg) throw new Error('lottie did not create an <svg> element');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  const xml = new XMLSerializer().serializeToString(svg);
  return rasterizeSvgString(xml, width, height);
}

// Capture an animated SMIL SVG at time t via a time-shifted standalone copy.
export async function captureSvgStringAtTime(svgString, t, width, height) {
  // Microsecond precision: the negative begin places the SMIL timeline at t
  // with sub-frame accuracy on the 60fps check grid.
  const begin = `-${Math.max(0, t).toFixed(6)}s`;
  const shifted = svgString.replace(/<(animate|animateTransform)\b/g, `<$1 begin="${begin}"`);
  return rasterizeSvgString(shifted, width, height);
}

// Mount a compiled SVG string live in a container for SMIL seeking/readback.
export function mountSvgLive(container, svgString) {
  container.innerHTML = svgString;
  const svg = container.querySelector('svg');
  if (!svg) throw new Error('compiled SVG did not parse');
  try { svg.pauseAnimations(); } catch { /* older engines */ }
  return svg;
}

export function seekSvgLive(svg, t) {
  try {
    svg.setCurrentTime(Math.max(0, t));
  } catch (err) {
    // Fallback for engines without setCurrentTime: restart with offset trick.
    throw new Error(`SVG setCurrentTime failed: ${err.message}`);
  }
}

// Read the authoritative rendered matrix of a node hook element.
//
// getCTM() maps the hook's user coordinates to the nearest SVG *viewport*
// (CSS layout pixels), so when the compiled 960x600 SVG is responsively
// scaled by the workbench stage (.stage svg { width/height: 100% }), the
// returned matrix is V·W where V is the root <svg>'s viewBox-to-viewport
// mapping (scale + preserveAspectRatio centering) and W is the canvas-unit
// world matrix our model compares against. The root svg's own getCTM() is
// exactly V, so factor it out: W = V⁻¹·C. At the canonical 960x600 mount
// (acceptance harness) V is identity and the readback is unchanged.
export function readHookMatrix(id, root = document) {
  const el = root.getElementById ? root.getElementById(`mx-${id}`) : root.querySelector(`#mx-${id}`);
  if (!el || typeof el.getCTM !== 'function') return null;
  const ctm = el.getCTM();
  if (!ctm) return null;
  const svg = el.ownerSVGElement || (typeof el.closest === 'function' ? el.closest('svg') : null);
  const view = svg && typeof svg.getCTM === 'function' ? svg.getCTM() : null;
  let world = ctm;
  if (view && ['a', 'b', 'c', 'd', 'e', 'f'].some((k) => Math.abs(view[k] - (k === 'a' || k === 'd' ? 1 : 0)) > 1e-9)) {
    try {
      world = view.inverse().multiply(ctm);
    } catch {
      world = ctm;
    }
  }
  return { a: world.a, b: world.b, c: world.c, d: world.d, e: world.e, f: world.f };
}

export function readHookOpacity(id, root = document) {
  const el = root.getElementById ? root.getElementById(`mx-${id}`) : root.querySelector(`#mx-${id}`);
  if (!el) return null;
  const computed = getComputedStyle(el).opacity;
  const n = parseFloat(computed);
  return Number.isFinite(n) ? n : null;
}

const MATRIX_KEYS = ['a', 'b', 'c', 'd', 'e', 'f'];

export function matrixRow(label, expected, actual, tol = 0.02) {
  // Always return a matrix-shaped row with six component rows, even when the
  // target exposes no matrix (missing element / player model not ready), so
  // callers can flatten and count the failure instead of losing the row.
  const rows = MATRIX_KEYS.map((k) => {
    if (actual && typeof actual === 'object' && Number.isFinite(actual[k])) {
      return comparePropertyRow(`${label}.${k}`, expected[k], actual[k], tol);
    }
    return comparePropertyRow(`${label}.${k}`, expected[k], null, tol);
  });
  const failed = rows.filter((r) => !r.pass);
  return {
    label,
    kind: 'matrix',
    pass: failed.length === 0,
    tol,
    expected,
    actual: actual || null,
    failures: failed.map((r) => {
      const act = typeof r.actual === 'number' ? r.actual.toFixed(4) : 'missing';
      return `${r.label}: expected ${r.expected.toFixed(4)} actual ${act} Δ=${r.delta == null ? 'n/a' : r.delta.toFixed(4)}`;
    }),
    componentRows: rows,
  };
}

// ---- Lottie player-model readback -----------------------------------------
// lottie-web builds one element instance per layer in
// anim.renderer.elements (sparse, indexed by layers-array position).
//
// Authoritative per-layer OWN transform: el.finalTransform.mProp.v is the
// player's Matrix built from the layer ks (T(p) R(-r) S(s) T(-a)); its
// Float32 props use the same CSS-matrix field order as our model:
// {a:p[0], b:p[1], c:p[4], d:p[5], e:p[12], f:p[13]}.
//
// The player's composed world matrix (TransformElement.renderTransform)
// clones the own matrix and multiplies hierarchy [immediateParent, ...,
// root] with the bundled Matrix.multiply, whose row-vector semantics make
// the result equal to our column-convention multiply(ancestorOwn, acc)
// reduced from the immediate parent up to the root (verified against the
// live SVG transform of renderable layers). We compose the same chain
// ourselves because ty:3 NullElement groups have an empty renderFrame(), so
// their finalTransform.localMat is never updated and stays identity; the
// same-frame seek guard can also skip a re-render. mProp is refreshed in
// the renderer prepare pass for every seek to a new frame and is evaluated
// once at construction for static layers.
export function lottieLayerByLn(anim, ln) {
  const elements = anim?.renderer?.elements;
  if (!elements) return null;
  for (const el of elements) {
    if (el && el.data && el.data.ln === ln) return el;
  }
  return null;
}

export function lottieOwnMatrix(anim, ln) {
  const el = lottieLayerByLn(anim, ln);
  const p = el?.finalTransform?.mProp?.v?.props || el?.finalTransform?.localMat?.props;
  if (!p || p.length < 14) return null;
  return { a: p[0], b: p[1], c: p[4], d: p[5], e: p[12], f: p[13] };
}

// ancestorIds: project-tree ids ordered immediate parent -> root.
export function readLottieWorldMatrix(anim, ln, ancestorIds = []) {
  let acc = lottieOwnMatrix(anim, ln);
  if (!acc) return null;
  for (const aid of ancestorIds) {
    const parent = lottieOwnMatrix(anim, `mx-${aid}`);
    if (!parent) return null;
    acc = multiply(parent, acc);
  }
  return acc;
}

// Effective layer opacity in 0..1. The layer `o` property carries the
// 0..100 JSON value with the player's 0.01 multiplier; after the
// schema-correct bare-number scalar encoding mProp.o.v is always a number
// (the old one-element-array encoding made it a vector object).
export function readLottieOpacity(anim, ln) {
  const v = lottieLayerByLn(anim, ln)?.finalTransform?.mProp?.o?.v;
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function findProjectNode(nodes, id) {
  for (const n of nodes || []) {
    if (n.id === id) return n;
    const hit = findProjectNode(n.children, id);
    if (hit) return hit;
  }
  return null;
}

function collectSubtreeIds(node, set) {
  set.add(node.id);
  for (const child of node.children || []) collectSubtreeIds(child, set);
}

// Build the item-by-item property comparison rows for one time point.
// Options:
//   target: 'lottie' | 'svg'
//   svgRoot: DOM root for #mx-<id> hook readback (SVG target)
//   lottieAnim: mounted lottie-web AnimationItem (Lottie target; model readback)
//   bakeCrops: report.bakes summaries; baked subtrees are replaced by image
//     sequences in Lottie and their descendants must not be checked as layers
export function buildPropertyRows(project, t, {
  target, svgRoot = document, lottieAnim = null, bakeCrops = [],
} = {}) {
  const rows = [];
  const records = evalScene(project, t);
  const recordById = new Map(records.map((r) => [r.node.id, r]));

  const bakedRoots = new Set(bakeCrops.map((b) => b.rootId));
  const bakedSubtreeIds = new Set();
  for (const b of bakeCrops) {
    const rootNode = findProjectNode(project.layers, b.rootId);
    if (rootNode) collectSubtreeIds(rootNode, bakedSubtreeIds);
    else bakedSubtreeIds.add(b.rootId);
  }

  // Effective opacity through the node's group chain (the internal renderer
  // composites group opacity over the whole subtree).
  const chainOpacityOf = (rec) => {
    let opacity = 1;
    let node = rec.node;
    while (node) {
      const r = recordById.get(node.id);
      opacity *= r ? r.transform.opacity : evalTransform(node, t).opacity;
      node = r?.parent || null;
    }
    return opacity;
  };

  // Project-tree ancestor ids ordered immediate parent -> root, matching the
  // order of lottie's element.hierarchy chain.
  const ancestorIdsOf = (rec) => {
    const ids = [];
    let parentNode = rec.parent;
    while (parentNode) {
      ids.push(parentNode.id);
      parentNode = recordById.get(parentNode.id)?.parent || null;
    }
    return ids;
  };

  for (const rec of records) {
    const id = rec.node.id;

    if (bakedSubtreeIds.has(id)) {
      if (bakedRoots.has(id) && target === 'lottie') {
        // Bake root is represented by a block of image-sequence layers;
        // verify the frame-0 layer placement: its anchor/position encode a
        // pure translation to the crop's top-left in comp coordinates.
        const crop = bakeCrops.find((b) => b.rootId === id)?.crop;
        if (crop) {
          let actual = lottieAnim ? readLottieWorldMatrix(lottieAnim, `mx-bake-${id}-0`) : null;
          if (!actual) {
            const bakeEl = svgRoot.querySelector?.(`[id^="mx-bake-${id}-"]`)
              || document.querySelector(`[id^="mx-bake-${id}-"]`);
            const ctm = bakeEl?.getCTM?.();
            actual = ctm ? { a: ctm.a, b: ctm.b, c: ctm.c, d: ctm.d, e: ctm.e, f: ctm.f } : null;
          }
          rows.push(matrixRow(`bake-placement:${id}`, {
            a: 1, b: 0, c: 0, d: 1, e: crop.x, f: crop.y,
          }, actual, 0.5));
        }
      }
      // Every other node inside a baked subtree has no target node at all:
      // its pixels are inside the baked frames (covered by pixel metrics).
      continue;
    }

    let actualMatrix = null;
    if (target === 'lottie' && lottieAnim) {
      actualMatrix = readLottieWorldMatrix(lottieAnim, `mx-${id}`, ancestorIdsOf(rec));
    } else {
      actualMatrix = readHookMatrix(id, svgRoot);
    }
    rows.push(matrixRow(`world-matrix:${id}`, rec.worldMat, actualMatrix, 0.02));

    if (target === 'lottie' && lottieAnim) {
      // Our Lottie compiler flattens the ancestor opacity chain into each
      // layer's `o` property (the flat Lottie model has no group-opacity
      // inheritance), so the player value is the effective chain opacity.
      const expectedOpacity = chainOpacityOf(rec);
      const actualOpacity = readLottieOpacity(lottieAnim, `mx-${id}`);
      rows.push(comparePropertyRow(`opacity-chain:${id}`, expectedOpacity, actualOpacity, 0.015));
    } else {
      // Native SVG nesting keeps each node's own opacity on its hook group;
      // ancestor group opacity is checked on the ancestor's own row and
      // applies to this subtree via SVG group compositing.
      const ownOpacity = rec.transform.opacity;
      const actualOpacity = readHookOpacity(id, svgRoot);
      if (Math.abs(ownOpacity - 1) > 1e-6 || actualOpacity != null) {
        rows.push(comparePropertyRow(`opacity:${id}`, ownOpacity, actualOpacity, 0.015));
      }
    }
  }
  return rows;
}

export function compareFrames(project, t, targetImageData, referenceImageData = null) {
  const ref = referenceImageData || captureReferenceFrame(project, t).imageData;
  const metrics = pixelMetrics(ref, targetImageData);
  const heat = buildHeatmap(ref, targetImageData);
  return { metrics, heatmap: heat, reference: ref };
}

export function heatmapToDataUrl(heat) {
  const canvas = createBrowserCanvas(heat.width, heat.height);
  const ctx = canvas.getContext('2d');
  const img = new ImageData(new Uint8ClampedArray(heat.data), heat.width, heat.height);
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

export function imageDataToPngDataUrl(imageData) {
  const canvas = createBrowserCanvas(imageData.width, imageData.height);
  const ctx = canvas.getContext('2d');
  ctx.putImageData(imageData, 0, 0);
  return canvas.toDataURL('image/png');
}

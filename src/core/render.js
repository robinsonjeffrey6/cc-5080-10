// Isomorphic reference renderer for the internal model using the Canvas 2D
// API. Runs in the browser (workbench original preview + diff) and in Node
// (bake rasterization via @napi-rs/canvas). It is deliberately NOT the
// target player: target pixels always come from lottie-web / the browser
// SMIL engine in acceptance tests.

import {
  identity, multiply, nodeMatrix, translation, clamp, evalTimeRemap,
} from './math.js';
import { evalTransform, evalNodeGeometry, evalSubtree } from './eval.js';
import { parsePathD, parseColor } from './path.js';

const BLEND_MAP = {
  normal: 'source-over',
  multiply: 'multiply',
  screen: 'screen',
  overlay: 'overlay',
  darken: 'darken',
  lighten: 'lighten',
};

function browserCanvasFactory(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r || 0, Math.abs(w) / 2, Math.abs(h) / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  ctx.lineTo(x + rr, y + h);
  ctx.arcTo(x, y + h, x, y + h - rr, rr);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.closePath();
}

function tracePath(ctx, d) {
  const parsed = parsePathD(d);
  ctx.beginPath();
  for (const c of parsed.commands) {
    const a = c.args;
    switch (c.cmd) {
      case 'M': ctx.moveTo(a[0], a[1]); break;
      case 'L': ctx.lineTo(a[0], a[1]); break;
      case 'C': ctx.bezierCurveTo(a[0], a[1], a[2], a[3], a[4], a[5]); break;
      case 'Q': ctx.quadraticCurveTo(a[0], a[1], a[2], a[3]); break;
      case 'Z': ctx.closePath(); break;
      default: break;
    }
  }
}

function drawSelf(node, localT, ctx) {
  if (node.kind !== 'shape') return;
  ctx.lineJoin = node.strokeLinejoin || 'round';
  ctx.lineCap = node.strokeLinecap || 'round';

  const buildPath = () => {
    if (node.shape === 'rect') {
      drawRoundedRect(ctx, node.x, node.y, node.w, node.h, node.rx || 0);
    } else if (node.shape === 'ellipse') {
      ctx.beginPath();
      ctx.ellipse(node.cx, node.cy, node.rx, node.ry, 0, 0, Math.PI * 2);
    } else if (node.shape === 'path') {
      const geo = evalNodeGeometry(node, localT);
      tracePath(ctx, geo.d);
    }
  };

  if (node.fill) {
    buildPath();
    ctx.fillStyle = node.fill;
    ctx.fill();
  }
  if (node.stroke && node.strokeWidth > 0) {
    buildPath();
    ctx.strokeStyle = node.stroke;
    ctx.lineWidth = node.strokeWidth;
    ctx.stroke();
  }
}

function applyDuotone(imageData, effect) {
  const dark = parseColor(effect.dark);
  const light = parseColor(effect.light);
  const d = [dark.r / 255, dark.g / 255, dark.b / 255];
  const l = [light.r / 255, light.g / 255, light.b / 255];
  const data = imageData.data;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue;
    const L = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) / 255;
    for (let c = 0; c < 3; c += 1) {
      const v = d[c] + (l[c] - d[c]) * L;
      data[i + c] = Math.round(clamp(v, 0, 1) * 255);
    }
  }
  return imageData;
}

function drawNodePlain(ctx, node, t, parentWorld, state) {
  // `t` is the node's own local time (already remapped by any ancestor).
  // The node's transform and self-geometry evaluate at this local time; only
  // its descendants are advanced through the node's own timeRemap.
  const transform = evalTransform(node, t);
  const local = nodeMatrix(transform);
  const world = multiply(parentWorld, local);
  const ctm = multiply(state.base, world);
  const alpha = state.alpha * clamp(transform.opacity, 0, 1);

  ctx.save();
  ctx.globalAlpha = alpha;
  if (node.blend && node.blend !== 'normal') {
    ctx.globalCompositeOperation = BLEND_MAP[node.blend] || 'source-over';
  }

  ctx.setTransform(ctm.a, ctm.b, ctm.c, ctm.d, ctm.e, ctm.f);
  drawSelf(node, t, ctx);
  const childT = node.timeRemap ? evalTimeRemap(node.timeRemap, t) : t;
  for (const child of node.children || []) {
    drawNode(ctx, child, childT, world, { ...state, alpha, localT: childT });
  }
  ctx.restore();
}

function drawNode(ctx, node, t, parentWorld, state) {
  const effects = node.effects || [];
  if (effects.length === 0) {
    drawNodePlain(ctx, node, t, parentWorld, state);
    return;
  }

  // An effect applies to the whole node subtree. Render the plain subtree
  // once into a same-size offscreen surface, process its pixels, then
  // composite the result back in device space. The recursive call goes
  // through drawNodePlain so the effect is not reapplied forever.
  const factory = state.createCanvas || browserCanvasFactory;
  const off = factory(ctx.canvas.width, ctx.canvas.height);
  const offCtx = off.getContext('2d');
  drawNodePlain(offCtx, node, t, parentWorld, state);
  const img = offCtx.getImageData(0, 0, off.width, off.height);
  for (const effect of effects) {
    if (effect.type === 'duotone') applyDuotone(img, effect);
  }
  offCtx.putImageData(img, 0, 0);

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.drawImage(off, 0, 0);
  ctx.restore();
}

// Render a full project frame including the opaque canvas background.
export function renderFrame(project, t, ctx, options = {}) {
  const W = project.width;
  const H = project.height;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = project.background || '#000000';
  ctx.fillRect(0, 0, W, H);
  ctx.restore();

  const state = { base: identity(), alpha: 1, createCanvas: options.createCanvas, localT: t };
  for (const layer of project.layers || []) {
    drawNode(ctx, layer, t, identity(), state);
  }
}

// Render one subtree into a cropped transparent canvas (bake rasterizer).
// `crop` is {x,y,w,h} in root/canvas coordinates.
export function renderSubtree(project, nodeId, t, canvas, crop, options = {}) {
  const { rootNode, parentWorld, rootLocalT } = evalSubtree(project, nodeId, t);
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.restore();
  const base = translation(-crop.x, -crop.y);
  const state = { base, alpha: 1, createCanvas: options.createCanvas, localT: rootLocalT };
  drawNode(ctx, rootNode, rootLocalT, parentWorld, state);
  return ctx;
}

// Compute a tight integer crop (with padding) covering a subtree across a
// list of sample times, in root/canvas coordinates.
export function computeSubtreeCrop(project, nodeId, times, padding = 8) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expand = (x, y) => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  for (const t of times) {
    const { records } = evalSubtree(project, nodeId, t);
    for (const rec of records) {
      const n = rec.node;
      const m = rec.worldMat;
      const strokePad = n.strokeWidth ? n.strokeWidth / 2 + 1 : 0;
      const consider = (lx, ly) => {
        const p = { x: m.a * lx + m.c * ly + m.e, y: m.b * lx + m.d * ly + m.f };
        expand(p.x - strokePad, p.y - strokePad);
        expand(p.x + strokePad, p.y + strokePad);
      };
      if (n.kind !== 'shape') continue;
      if (n.shape === 'rect') {
        for (const [cx, cy] of [[n.x, n.y], [n.x + n.w, n.y], [n.x + n.w, n.y + n.h], [n.x, n.y + n.h]]) consider(cx, cy);
      } else if (n.shape === 'ellipse') {
        consider(n.cx - n.rx, n.cy - n.ry);
        consider(n.cx + n.rx, n.cy + n.ry);
      } else if (n.shape === 'path') {
        const geo = rec.geometry || evalNodeGeometry(n, rec.localT);
        const parsed = parsePathD(geo.d);
        for (const c of parsed.commands) {
          for (let k = 0; k < c.args.length; k += 2) consider(c.args[k], c.args[k + 1]);
        }
      }
    }
  }

  if (!Number.isFinite(minX)) throw new Error(`computeSubtreeCrop: no geometry for ${nodeId}`);
  const x = Math.floor(minX - padding);
  const y = Math.floor(minY - padding);
  const right = Math.ceil(maxX + padding);
  const bottom = Math.ceil(maxY + padding);
  return { x, y, w: Math.max(1, right - x), h: Math.max(1, bottom - y) };
}

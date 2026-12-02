// Evaluate the internal model at an arbitrary time t (seconds).
// This is the reference semantics shared by the internal canvas renderer,
// the property comparison table and the bake rasterizer.

import { resolveEase, mix, mixVec2, nodeMatrix, identity, multiply, evalTimeRemap } from './math.js';
import { interpolatePathD } from './path.js';

export const DEFAULT_TRANSFORM = Object.freeze({
  anchor: { x: 0, y: 0 },
  position: { x: 0, y: 0 },
  scale: { x: 1, y: 1 },
  rotation: 0,
  opacity: 1,
});

// Evaluate a number or {x,y} track. A track is either a constant value or
// { keyframes: [{ t, v, ease }] }.
export function evalTrack(track, t, fallback) {
  if (track == null) return typeof fallback === 'object' ? { ...fallback } : fallback;
  if (!track || !Array.isArray(track.keyframes)) {
    return typeof track === 'object' && track !== null ? { ...track } : track;
  }
  const kfs = track.keyframes;
  if (kfs.length === 1) return cloneValue(kfs[0].v);
  if (t <= kfs[0].t) return cloneValue(kfs[0].v);
  const last = kfs[kfs.length - 1];
  if (t >= last.t) return cloneValue(last.v);

  let i = 0;
  while (i < kfs.length - 1 && t >= kfs[i + 1].t) i += 1;
  const a = kfs[i];
  const b = kfs[i + 1];
  const span = b.t - a.t;
  const u = span <= 0 ? 1 : (t - a.t) / span;
  const e = resolveEase(a.ease)(u);
  return interpolateValue(a.v, b.v, e);
}

function cloneValue(v) {
  return typeof v === 'object' && v !== null ? { ...v } : v;
}

function interpolateValue(a, b, u) {
  if (typeof a === 'number') return mix(a, typeof b === 'number' ? b : a, u);
  return mixVec2(a, b, u);
}

// Resolve a node's transform at local time `localT` (which differs from the
// parent/wall time when an ancestor carries a timeRemap). The node's OWN
// transform track is evaluated at its local time; its timeRemap itself is
// evaluated by the scene walker at the incoming parent time.
export function evalTransform(node, localT) {
  const tr = node.transform || {};
  return {
    anchor: evalTrack(tr.anchor, localT, DEFAULT_TRANSFORM.anchor),
    position: evalTrack(tr.position, localT, DEFAULT_TRANSFORM.position),
    scale: evalTrack(tr.scale, localT, DEFAULT_TRANSFORM.scale),
    rotation: evalTrack(tr.rotation, localT, DEFAULT_TRANSFORM.rotation),
    opacity: evalTrack(tr.opacity, localT, DEFAULT_TRANSFORM.opacity),
  };
}

// Resolve animated path geometry at local time; static geometry passes through.
export function evalNodeGeometry(node, localT) {
  if (node.shape !== 'path') return null;
  const pt = node.path;
  if (typeof pt === 'string') return { d: pt, morphing: false };
  const kfs = pt.keyframes;
  if (kfs.length === 1 || localT <= kfs[0].t) return { d: kfs[0].d, morphing: kfs.length > 1 };
  const last = kfs[kfs.length - 1];
  if (localT >= last.t) return { d: last.d, morphing: true };
  let i = 0;
  while (i < kfs.length - 1 && localT >= kfs[i + 1].t) i += 1;
  const a = kfs[i];
  const b = kfs[i + 1];
  const span = b.t - a.t;
  const u = span <= 0 ? 1 : (localT - a.t) / span;
  const e = resolveEase(a.ease)(u);
  return { d: interpolatePathD(a.d, b.d, e), morphing: true };
}

// Full scene evaluation: returns a flat record per node with local and
// world matrices and resolved values. Order is depth-first pre-order
// (painter order: later records paint above earlier ones).
//
// A node with a `timeRemap` track remaps the timeline seen by its whole
// subtree: the node's own transform stays on the incoming (parent) time,
// while descendants evaluate their tracks at the remapped local time.
export function evalScene(project, t) {
  const records = [];
  const visit = (node, parentWorld, parent, depth, localT) => {
    const transform = evalTransform(node, localT);
    const local = nodeMatrix(transform);
    const world = multiply(parentWorld, local);
    const geometry = node.shape === 'path' ? evalNodeGeometry(node, localT) : null;
    records.push({
      node, parent, depth, transform, localMat: local, worldMat: world,
      geometry, t, localT,
    });
    const childT = node.timeRemap ? evalTimeRemap(node.timeRemap, localT) : localT;
    for (const child of node.children || []) visit(child, world, node, depth + 1, childT);
  };
  for (const layer of project.layers || []) visit(layer, identity(), null, 0, t);
  return records;
}

// Evaluate only the subtree rooted at nodeId, returning records whose
// world matrices still include all ancestors (used by bake cropping).
export function evalSubtree(project, nodeId, t) {
  const records = [];
  let rootNode = null;
  let parentWorld = identity();
  let rootLocalT = t;
  const find = (nodes, ancestors, ancestorLocalT) => {
    for (const n of nodes || []) {
      if (n.id === nodeId) {
        rootNode = n;
        rootLocalT = ancestorLocalT;
        // Compute the world matrix of the node's parent chain at t, honoring
        // every ancestor timeRemap for the ancestors' own transforms.
        let m = identity();
        let curT = t;
        for (const anc of ancestors) {
          m = multiply(m, nodeMatrix(evalTransform(anc, curT)));
          if (anc.timeRemap) curT = evalTimeRemap(anc.timeRemap, curT);
        }
        parentWorld = m;
        return true;
      }
      const childT = n.timeRemap ? evalTimeRemap(n.timeRemap, ancestorLocalT) : ancestorLocalT;
      if (find(n.children, [...ancestors, n], childT)) return true;
    }
    return false;
  };
  find(project.layers, [], t);
  if (!rootNode) throw new Error(`node ${nodeId} not found`);
  const visit = (node, pw, depth, localT) => {
    const transform = evalTransform(node, localT);
    const local = nodeMatrix(transform);
    const world = multiply(pw, local);
    const geometry = node.shape === 'path' ? evalNodeGeometry(node, localT) : null;
    records.push({ node, depth, transform, localMat: local, worldMat: world, geometry, localT });
    const childT = node.timeRemap ? evalTimeRemap(node.timeRemap, localT) : localT;
    for (const child of node.children || []) visit(child, world, depth + 1, childT);
  };
  visit(rootNode, parentWorld, 0, rootLocalT);
  return { rootNode, records, parentWorld, rootLocalT };
}

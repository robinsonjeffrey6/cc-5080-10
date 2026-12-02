// Minimal-subtree frame baking for targets that cannot express a feature
// natively (Lottie + duotone/group-blend in this subset). The subtree is
// rendered with the shared isomorphic reference renderer into a tight crop
// across the bake time grid and encoded as PNG frames. The compiler turns
// those frames into an embedded Lottie image-sequence layer block.

import { computeSubtreeCrop, renderSubtree } from '../core/render.js';

// Bake at the project frame rate so every 60fps check moment maps to an
// exact bake sample (one PNG frame per project frame). A coarser 30fps grid
// with two-frame blocks left odd check frames up to one project frame
// stale on fast-moving baked subtrees.
export const BAKE_FPS = 60;

export function bakeFrameTimes(durationSeconds, bakeFps = BAKE_FPS) {
  const count = Math.max(1, Math.round(durationSeconds * bakeFps));
  return Array.from({ length: count }, (_, j) => ({ index: j, t: j / bakeFps }));
}

export async function bakeSubtree(project, rootId, options = {}) {
  const bakeFps = options.bakeFps || BAKE_FPS;
  const frameSpecs = bakeFrameTimes(project.duration, bakeFps);
  const times = frameSpecs.map((f) => f.t);
  const padding = options.padding ?? 8;

  const crop = computeSubtreeCrop(project, rootId, times, padding);
  const createCanvas = options.createCanvas;
  if (typeof createCanvas !== 'function') {
    throw new Error('bakeSubtree requires a createCanvas(w,h) factory');
  }
  const encodeDataUrl = options.encodeDataUrl
    || ((canvas) => canvas.toDataURL('image/png'));

  const frames = [];
  for (const spec of frameSpecs) {
    const canvas = createCanvas(crop.w, crop.h);
    renderSubtree(project, rootId, spec.t, canvas, crop, { createCanvas });
    const dataUrl = await encodeDataUrl(canvas);
    frames.push({ index: spec.index, t: spec.t, dataUrl });
    options.onProgress?.({ rootId, done: spec.index + 1, total: frameSpecs.length, crop });
  }

  return { rootId, crop, fps: bakeFps, frames };
}

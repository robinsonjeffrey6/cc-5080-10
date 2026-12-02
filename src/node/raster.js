// Node-side rasterizer for bake frames and CLI asset builds. Uses
// @napi-rs/canvas (a prebuilt Skia binding, no system canvas dependency).
// The browser GUI supplies its own document.createElement('canvas') factory
// with the same { createCanvas, encodeDataUrl } shape.

import { createCanvas } from '@napi-rs/canvas';

export function nodeCanvasFactory(width, height) {
  return createCanvas(width, height);
}

export function nodePngDataUrl(canvas) {
  return canvas.toDataURL('image/png');
}

export function nodePngBuffer(canvas) {
  return canvas.toBuffer('image/png');
}

export function createNodeRasterizer() {
  return {
    createCanvas: nodeCanvasFactory,
    encodeDataUrl: nodePngDataUrl,
  };
}

export async function loadPngBuffer(buffer) {
  const { loadImage } = await import('@napi-rs/canvas');
  return loadImage(buffer);
}

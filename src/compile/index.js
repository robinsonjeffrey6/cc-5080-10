// Isomorphic export orchestrator: capability check -> (optional minimal
// subtree bake) -> target compiler -> artifact + structured report.
//
// This module has no Node-only imports so the browser GUI can run the exact
// same pipeline (injecting a canvas rasterizer for in-browser bakes).

import { CompileError } from '../core/model.js';
import { checkExport } from '../core/capabilities.js';
import { compileSvg } from './to-svg.js';
import { compileLottie, lottieJsonString } from './to-lottie.js';
import { bakeSubtree } from './bake.js';

export function estimateDataUrlBytes(dataUrl) {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return dataUrl.length;
  const b64 = dataUrl.slice(comma + 1);
  return Math.floor((b64.length * 3) / 4);
}

/**
 * Export a project to a target format.
 *
 * @param {object} project validated motion-exchange project (not mutated)
 * @param {string} targetId 'lottie' | 'svg'
 * @param {object} [options]
 * @param {boolean} [options.bake=true] allow raster baking for unexpressible
 *   content; false turns bake plans into error diagnostics
 * @param {number} [options.bakeFps=project.fps] bake sample grid; defaults to
 *   the project frame rate so baked frames align 1:1 with project frames
 * @param {{createCanvas:Function, encodeDataUrl?:Function}} [options.rasterizer]
 *   required when the lottie target has a bake plan
 * @param {(event:object)=>void} [options.onProgress]
 * @returns {Promise<{target:string, filename:string, mime:string, content:string,
 *   document:object|null, report:object}>}
 */
export async function exportAsset(project, targetId, options = {}) {
  const check = checkExport(project, targetId, {
    bake: options.bake !== false,
    bakeFps: options.bakeFps || project.fps || 60,
    vectorBake: options.vectorBake,
  });

  const errors = check.diagnostics.filter((d) => d.severity === 'error');
  if (errors.length > 0) {
    throw new CompileError(check.diagnostics);
  }
  if (!check.target) {
    throw new CompileError(check.diagnostics);
  }

  const bakeSummaries = [];
  const baked = [];

  if (targetId === 'lottie' && check.bakePlan.length > 0) {
    if (!options.rasterizer || typeof options.rasterizer.createCanvas !== 'function') {
      throw new CompileError([
        {
          code: 'EXPORT_RASTERIZER_MISSING',
          severity: 'error',
          message: `lottie export requires a rasterizer to bake ${check.bakePlan.length} planned subtree(s); pass a Node or browser canvas rasterizer`,
          loc: { path: 'export' },
        },
      ]);
    }
    for (const plan of check.bakePlan) {
      const bake = await bakeSubtree(project, plan.rootId, {
        bakeFps: plan.bakeFps,
        createCanvas: options.rasterizer.createCanvas,
        encodeDataUrl: options.rasterizer.encodeDataUrl,
        onProgress: (e) => options.onProgress?.({ phase: 'bake', target: targetId, ...e }),
      });
      baked.push(bake);
      const bytes = bake.frames.reduce((sum, f) => sum + estimateDataUrlBytes(f.dataUrl), 0);
      bakeSummaries.push({
        rootId: bake.rootId,
        reason: plan.reason,
        scope: plan.scope,
        fps: bake.fps,
        frameCount: bake.frames.length,
        crop: bake.crop,
        pngBytes: bytes,
      });
    }
  }

  let content;
  let document = null;
  let filename;
  let mime;

  if (targetId === 'svg') {
    content = compileSvg(project, { sampleFps: options.sampleFps });
    filename = `${project.id || 'motion-exchange'}.svg`;
    mime = 'image/svg+xml; charset=utf-8';
  } else if (targetId === 'lottie') {
    document = compileLottie(project, { bakes: baked, sampleFps: options.sampleFps });
    content = lottieJsonString(document);
    filename = `${project.id || 'motion-exchange'}.lottie.json`;
    mime = 'application/json; charset=utf-8';
  } else {
    throw new CompileError(check.diagnostics);
  }

  const report = {
    projectId: project.id,
    projectName: project.name,
    target: targetId,
    targetLabel: check.target.label,
    runtime: check.target.runtime,
    exportedAt: new Date().toISOString(),
    duration: project.duration,
    fps: project.fps,
    sampleFps: options.sampleFps || project.fps || 60,
    vectorBake: options.vectorBake !== false,
    size: { width: project.width, height: project.height },
    artifact: { filename, mime },
    diagnostics: check.diagnostics,
    bakePlan: check.bakePlan.map((p) => ({
      rootId: p.rootId, reason: p.reason, bakeFps: p.bakeFps, scope: p.scope,
      timeRemap: !!p.timeRemap,
    })),
    bakes: bakeSummaries,
    mappings: check.maps,
    expressionDecisions: check.expressionDecisions,
    lossyRoundTrip: check.lossyNodes,
    contentBytes: typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(content).length
      : Buffer.byteLength(content, 'utf8'),
  };

  return { target: targetId, filename, mime, content, document, report };
}

export { checkExport };

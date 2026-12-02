// Internal editable motion-project model (schema version 1) and validation.
// The model is plain JSON-ish data: every animated property is either a
// constant or a list of keyframes {t (seconds), v, ease}. This is the
// editable source of truth; compilers never mutate it.

import { parsePathD, pathSignature } from './path.js';

export const MODEL_FORMAT = 'motion-exchange';
export const MODEL_VERSION = 1;

export const BLEND_MODES = ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten'];
export const LINE_CAPS = ['butt', 'round', 'square'];
export const LINE_JOINS = ['miter', 'round', 'bevel'];
export const EFFECT_TYPES = ['duotone'];

export class CompileError extends Error {
  constructor(diagnostics) {
    const errs = diagnostics.filter((d) => d.severity === 'error');
    super(errs.map((d) => `${d.code}${d.loc?.nodeId ? ` @${d.loc.nodeId}` : ''}: ${d.message}`).join('\n'));
    this.name = 'CompileError';
    this.diagnostics = diagnostics;
  }
}

export function diag(code, severity, message, loc = {}) {
  return { code, severity, message, loc };
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const COLOR_RE = /^#([0-9a-fA-F]{6})$/;
const EASE_STRINGS = new Set(['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'back-out', 'hold']);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validEase(ease, path, diags) {
  if (ease == null) return;
  if (typeof ease === 'string') {
    if (!EASE_STRINGS.has(ease)) diags.push(diag('MODEL_BAD_EASE', 'error', `unknown easing "${ease}"`, { path }));
    return;
  }
  if (!isPlainObject(ease)) {
    diags.push(diag('MODEL_BAD_EASE', 'error', 'ease must be a preset name or cubic-bezier object', { path }));
    return;
  }
  if (ease.type === 'hold' || ease.type === 'linear') return;
  if (ease.type === 'cubic-bezier') {
    for (const k of ['x1', 'y1', 'x2', 'y2']) {
      if (!Number.isFinite(ease[k])) diags.push(diag('MODEL_BAD_EASE', 'error', `cubic-bezier ${k} must be finite`, { path }));
    }
    if (Number.isFinite(ease.x1) && (ease.x1 < 0 || ease.x1 > 1)) {
      diags.push(diag('MODEL_BAD_EASE', 'error', 'cubic-bezier x1 must be within [0,1] (monotonic time)', { path }));
    }
    if (Number.isFinite(ease.x2) && (ease.x2 < 0 || ease.x2 > 1)) {
      diags.push(diag('MODEL_BAD_EASE', 'error', 'cubic-bezier x2 must be within [0,1] (monotonic time)', { path }));
    }
    return;
  }
  diags.push(diag('MODEL_BAD_EASE', 'error', `unknown easing type "${ease.type}"`, { path }));
}

function validateTrack(track, duration, valueKind, path, diags) {
  if (track == null) return;
  if (isPlainObject(track) && Array.isArray(track.keyframes)) {
    const kfs = track.keyframes;
    if (kfs.length === 0) {
      diags.push(diag('MODEL_EMPTY_TRACK', 'error', 'keyframes list is empty', { path }));
      return;
    }
    let lastT = -Infinity;
    kfs.forEach((kf, i) => {
      const kp = `${path}.keyframes[${i}]`;
      if (!isPlainObject(kf) || !Number.isFinite(kf.t)) {
        diags.push(diag('MODEL_BAD_KEYFRAME', 'error', 'keyframe needs numeric t (seconds)', { path: kp }));
        return;
      }
      if (kf.t < -1e-9 || kf.t > duration + 1e-6) {
        diags.push(diag('MODEL_TIME_OUT_OF_RANGE', 'error', `keyframe time ${kf.t}s outside [0, ${duration}]s`, { path: kp, time: kf.t }));
      }
      if (kf.t < lastT - 1e-9) {
        diags.push(diag('MODEL_TIME_NOT_MONOTONIC', 'error', `keyframe times must be non-decreasing at ${kf.t}`, { path: kp }));
      }
      lastT = kf.t;
      validateValue(kf.v, valueKind, kp + '.v', diags);
      validEase(kf.ease, kp + '.ease', diags);
    });
  } else {
    validateValue(track, valueKind, path, diags);
  }
}

function validateValue(v, kind, path, diags) {
  if (kind === 'number') {
    if (!Number.isFinite(v)) diags.push(diag('MODEL_BAD_VALUE', 'error', `expected finite number at ${path}`, { path }));
    if (path.endsWith('opacity') && (v < 0 || v > 1)) {
      diags.push(diag('MODEL_OPACITY_RANGE', 'error', 'opacity must be within [0,1]', { path }));
    }
    return;
  }
  if (kind === 'vec2') {
    if (!isPlainObject(v) || !Number.isFinite(v.x) || !Number.isFinite(v.y)) {
      diags.push(diag('MODEL_BAD_VALUE', 'error', `expected {x,y} at ${path}`, { path }));
    }
    return;
  }
  if (kind === 'color') {
    if (typeof v !== 'string' || !COLOR_RE.test(v)) {
      diags.push(diag('MODEL_BAD_COLOR', 'error', `color must be #rrggbb sRGB at ${path}`, { path }));
    }
  }
}

// Node-level time remap: { keyframes: [{t (parent seconds), v (local seconds), ease}] }.
// Both axes are seconds; `v` must stay within the project duration so the
// remapped subtree never addresses time the model does not define. The
// authored `t` axis follows the same non-decreasing/grid rules as tracks.
function validateTimeRemap(node, project, path, diags) {
  const remap = node.timeRemap;
  if (remap == null) return;
  const rp = `${path}.timeRemap`;
  if (!isPlainObject(remap) || !Array.isArray(remap.keyframes)) {
    diags.push(diag('MODEL_BAD_TIME_REMAP', 'error', 'timeRemap must be { keyframes: [{t,v,ease}] }', { path: rp }));
    return;
  }
  const kfs = remap.keyframes;
  if (kfs.length === 0) {
    diags.push(diag('MODEL_EMPTY_TRACK', 'error', 'timeRemap keyframes list is empty', { path: rp }));
    return;
  }
  let lastT = -Infinity;
  kfs.forEach((kf, i) => {
    const kp = `${rp}.keyframes[${i}]`;
    if (!isPlainObject(kf) || !Number.isFinite(kf.t) || !Number.isFinite(kf.v)) {
      diags.push(diag('MODEL_BAD_KEYFRAME', 'error', 'timeRemap keyframe needs numeric t and v (seconds)', { path: kp }));
      return;
    }
    if (kf.t < -1e-9 || kf.t > project.duration + 1e-6) {
      diags.push(diag('MODEL_TIME_OUT_OF_RANGE', 'error', `timeRemap t ${kf.t}s outside [0, ${project.duration}]s`, { path: kp, time: kf.t }));
    }
    if (kf.t < lastT - 1e-9) {
      diags.push(diag('MODEL_TIME_NOT_MONOTONIC', 'error', `timeRemap t must be non-decreasing at ${kf.t}`, { path: kp }));
    }
    lastT = kf.t;
    if (kf.v < -1e-9 || kf.v > project.duration + 1e-6) {
      diags.push(diag('MODEL_REMAP_VALUE_RANGE', 'error', `timeRemap local time v=${kf.v}s outside [0, ${project.duration}]s`, { path: kp, time: kf.v }));
    }
    validEase(kf.ease, `${kp}.ease`, diags);
  });
}

function validateNode(node, ctx, path, diags) {
  const { project, ids } = ctx;
  if (!isPlainObject(node)) {
    diags.push(diag('MODEL_BAD_NODE', 'error', 'node must be an object', { path }));
    return;
  }
  const loc = { nodeId: typeof node.id === 'string' ? node.id : undefined, path };
  if (!ID_RE.test(node.id || '')) {
    diags.push(diag('MODEL_BAD_ID', 'error', `node id must match ${ID_RE.source}`, loc));
  } else if (ids.has(node.id)) {
    diags.push(diag('MODEL_DUPLICATE_ID', 'error', `duplicate node id "${node.id}"`, loc));
  } else {
    ids.add(node.id);
  }
  if (!['group', 'shape'].includes(node.kind)) {
    diags.push(diag('MODEL_BAD_KIND', 'error', `node kind must be group|shape, got "${node.kind}"`, loc));
  }
  if (ctx.depth > 24) diags.push(diag('MODEL_DEPTH', 'error', 'node nesting exceeds 24 levels', loc));

  const tr = node.transform || {};
  validateTrack(tr.anchor, project.duration, 'vec2', `${path}.transform.anchor`, diags);
  validateTrack(tr.position, project.duration, 'vec2', `${path}.transform.position`, diags);
  validateTrack(tr.scale, project.duration, 'vec2', `${path}.transform.scale`, diags);
  validateTrack(tr.rotation, project.duration, 'number', `${path}.transform.rotation`, diags);
  validateTrack(tr.opacity, project.duration, 'number', `${path}.transform.opacity`, diags);
  validateTimeRemap(node, project, path, diags);

  if (node.blend != null && !BLEND_MODES.includes(node.blend)) {
    diags.push(diag('MODEL_BAD_BLEND', 'error', `blend mode "${node.blend}" not in subset ${BLEND_MODES.join(',')}`, loc));
  }
  if (node.strokeLinecap != null && !LINE_CAPS.includes(node.strokeLinecap)) {
    diags.push(diag('MODEL_BAD_ENUM', 'error', `strokeLinecap must be ${LINE_CAPS.join('|')}`, loc));
  }
  if (node.strokeLinejoin != null && !LINE_JOINS.includes(node.strokeLinejoin)) {
    diags.push(diag('MODEL_BAD_ENUM', 'error', `strokeLinejoin must be ${LINE_JOINS.join('|')}`, loc));
  }
  if (node.strokeWidth != null && (!Number.isFinite(node.strokeWidth) || node.strokeWidth < 0)) {
    diags.push(diag('MODEL_BAD_STROKE_WIDTH', 'error', 'strokeWidth must be >= 0', loc));
  }
  if (node.fill != null) validateValue(node.fill, 'color', `${path}.fill`, diags);
  if (node.stroke != null) validateValue(node.stroke, 'color', `${path}.stroke`, diags);

  for (const [ei, effect] of (node.effects || []).entries()) {
    const ep = `${path}.effects[${ei}]`;
    if (!isPlainObject(effect) || !EFFECT_TYPES.includes(effect.type)) {
      diags.push(diag('MODEL_UNKNOWN_EFFECT', 'error', `effect type must be one of ${EFFECT_TYPES.join(',')}`, { ...loc, path: ep }));
      continue;
    }
    if (effect.type === 'duotone') {
      validateValue(effect.dark, 'color', `${ep}.dark`, diags);
      validateValue(effect.light, 'color', `${ep}.light`, diags);
    }
  }

  if (node.kind === 'shape') {
    if (!['rect', 'ellipse', 'path'].includes(node.shape)) {
      diags.push(diag('MODEL_BAD_SHAPE', 'error', `shape must be rect|ellipse|path`, loc));
    }
    if (node.shape === 'rect') {
      for (const k of ['x', 'y', 'w', 'h']) {
        if (!Number.isFinite(node[k])) diags.push(diag('MODEL_BAD_GEOMETRY', 'error', `rect.${k} must be finite`, { ...loc, path: `${path}.${k}` }));
      }
      if (Number.isFinite(node.w) && node.w <= 0) diags.push(diag('MODEL_BAD_GEOMETRY', 'error', 'rect.w must be > 0', loc));
      if (Number.isFinite(node.h) && node.h <= 0) diags.push(diag('MODEL_BAD_GEOMETRY', 'error', 'rect.h must be > 0', loc));
      if (node.rx != null && (!Number.isFinite(node.rx) || node.rx < 0)) {
        diags.push(diag('MODEL_BAD_GEOMETRY', 'error', 'rect.rx must be >= 0', loc));
      }
    } else if (node.shape === 'ellipse') {
      for (const k of ['cx', 'cy', 'rx', 'ry']) {
        if (!Number.isFinite(node[k])) diags.push(diag('MODEL_BAD_GEOMETRY', 'error', `ellipse.${k} must be finite`, { ...loc, path: `${path}.${k}` }));
      }
      if ((Number.isFinite(node.rx) && node.rx <= 0) || (Number.isFinite(node.ry) && node.ry <= 0)) {
        diags.push(diag('MODEL_BAD_GEOMETRY', 'error', 'ellipse radii must be > 0', loc));
      }
    } else if (node.shape === 'path') {
      const pt = node.path;
      if (typeof pt === 'string') {
        try {
          parsePathD(pt);
        } catch (e) {
          diags.push(diag('MODEL_BAD_PATH', 'error', e.message, loc));
        }
      } else if (isPlainObject(pt) && Array.isArray(pt.keyframes)) {
        let signature = null;
        pt.keyframes.forEach((kf, i) => {
          const kp = `${path}.path.keyframes[${i}]`;
          if (!Number.isFinite(kf.t) || kf.t < 0 || kf.t > project.duration + 1e-6) {
            diags.push(diag('MODEL_TIME_OUT_OF_RANGE', 'error', `path keyframe time ${kf.t} out of range`, { ...loc, path: kp }));
          }
          validEase(kf.ease, `${kp}.ease`, diags);
          try {
            const parsed = parsePathD(kf.d);
            const sig = pathSignature(parsed);
            if (signature == null) signature = sig;
            else if (sig !== signature) {
              diags.push(diag('MODEL_PATH_MORPH_MISMATCH', 'error', `path keyframe ${i} has different command structure (${sig} != ${signature}); morph requires identical commands/arity`, { ...loc, path: kp }));
            }
          } catch (e) {
            diags.push(diag('MODEL_BAD_PATH', 'error', e.message, { ...loc, path: kp }));
          }
        });
      } else {
        diags.push(diag('MODEL_BAD_PATH', 'error', 'path requires `d` string or {keyframes:[{t,d,ease}]}', loc));
      }
    }
    if (node.children && node.children.length) {
      diags.push(diag('MODEL_SHAPE_HAS_CHILDREN', 'warning', 'shape nodes ignore children in the subset', loc));
    }
  } else if (node.kind === 'group') {
    if (!Array.isArray(node.children)) {
      diags.push(diag('MODEL_GROUP_NO_CHILDREN', 'warning', 'group has no children', loc));
    }
  }

  if (Array.isArray(node.children)) {
    const childCtx = { ...ctx, depth: ctx.depth + 1 };
    node.children.forEach((child, i) => validateNode(child, childCtx, `${path}.children[${i}]`, diags));
  }
}

// ESM direct imports keep validation shared by CLI, tests and the GUI.

export function validateProject(project) {
  const diags = [];
  if (!isPlainObject(project)) {
    return { errors: [diag('MODEL_NOT_OBJECT', 'error', 'project must be a JSON object')], warnings: [], all: [] };
  }
  if (project.format !== MODEL_FORMAT) {
    diags.push(diag('MODEL_FORMAT', 'error', `format must be "${MODEL_FORMAT}"`, { path: 'format' }));
  }
  if (project.version !== MODEL_VERSION) {
    diags.push(diag('MODEL_VERSION', 'error', `unsupported model version ${project.version} (expected ${MODEL_VERSION})`, { path: 'version' }));
  }
  for (const k of ['width', 'height']) {
    if (!Number.isInteger(project[k]) || project[k] < 16 || project[k] > 4096) {
      diags.push(diag('MODEL_CANVAS_SIZE', 'error', `${k} must be an integer in [16,4096]`, { path: k }));
    }
  }
  if (!Number.isInteger(project.fps) || project.fps < 1 || project.fps > 120) {
    diags.push(diag('MODEL_FPS', 'error', 'fps must be an integer in [1,120] (Lottie frame rate)', { path: 'fps' }));
  }
  if (!Number.isFinite(project.duration) || project.duration <= 0 || project.duration > 120) {
    diags.push(diag('MODEL_DURATION', 'error', 'duration must be a positive number of seconds (<=120)', { path: 'duration' }));
  }
  if (project.background != null && !COLOR_RE.test(project.background)) {
    diags.push(diag('MODEL_BAD_COLOR', 'error', 'background must be #rrggbb sRGB', { path: 'background' }));
  }
  if (project.colorSpace && project.colorSpace !== 'sRGB') {
    diags.push(diag('MODEL_COLORSPACE', 'error', `colorSpace "${project.colorSpace}" is not supported; pipeline is sRGB passthrough`, { path: 'colorSpace' }));
  }
  if (!Array.isArray(project.layers)) {
    diags.push(diag('MODEL_LAYERS', 'error', 'project.layers must be an array of top-level nodes', { path: 'layers' }));
  } else {
    const ctx = { project, ids: new Set(), depth: 0 };
    project.layers.forEach((node, i) => validateNode(node, ctx, `layers[${i}]`, diags));
  }
  const errors = diags.filter((d) => d.severity === 'error');
  const warnings = diags.filter((d) => d.severity === 'warning');
  return { errors, warnings, all: diags };
}

export function walkNodes(nodes, cb, parent = null, depth = 0) {
  for (const node of nodes || []) {
    cb(node, parent, depth);
    if (node.children) walkNodes(node.children, cb, node, depth + 1);
  }
}

export function findNode(project, id) {
  let found = null;
  walkNodes(project.layers, (n) => {
    if (n.id === id) found = n;
  });
  return found;
}

export function nodePath(project, id) {
  const parts = [];
  const search = (nodes, trail) => {
    for (const n of nodes || []) {
      const next = [...trail, n.id];
      if (n.id === id) {
        parts.push(...next);
        return true;
      }
      if (search(n.children, next)) return true;
    }
    return false;
  };
  search(project.layers, []);
  return parts.join(' / ');
}

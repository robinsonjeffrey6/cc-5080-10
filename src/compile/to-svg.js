// Compile an internal motion-exchange project to a standalone animated SVG
// using native SMIL. Component-wise transform tracks become nested wrapper
// groups (outer->inner: position, rotation, scale, anchor) so the composed
// matrix is exactly M = T(p) * R(r) * S(s) * T(-a). Keyframe easing maps to
// keySplines 1:1; path morphs animate the `d` attribute; duotone compiles
// to a native feColorMatrix + feComponentTransfer filter.

import { EASE_PRESETS, evalTimeRemap } from '../core/math.js';
import { parseColor } from '../core/path.js';
import { evalTrack, evalNodeGeometry } from '../core/eval.js';

const round4 = (n) => {
  const v = Math.round(n * 10000) / 10000;
  return Object.is(v, -0) ? '0' : String(v);
};

// keyTimes are normalized timeline positions; 4 decimal places quantizes a
// 3s timeline to ~0.15ms and nudges dense 60fps slots enough to move
// high-contrast edge pixels on steep easing segments. 6 decimals keeps the
// slot grid effectively exact while staying valid SMIL.
const round6 = (n) => {
  const v = Math.round(n * 1e6) / 1e6;
  return Object.is(v, -0) ? '0' : String(v);
};

export function escapeXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function easeSpec(ease) {
  if (ease == null) return EASE_PRESETS.linear;
  if (typeof ease === 'string') return EASE_PRESETS[ease] || EASE_PRESETS.linear;
  return ease;
}

const STEP_EPS = 0.0005; // seconds; invisible on the 60fps check grid

// Expand model keyframes into SMIL key slots over [0, duration].
// Returns { times:number[], values:string[], splines:(string|null)[] }.
function smilSlots(track, duration, formatValue) {
  const kfs = track.keyframes;
  const points = kfs.map((k) => ({ t: k.t, v: k.v, ease: k.ease }));

  // Clamp outside the authored key range, matching evalTrack.
  if (points[0].t > 0) {
    points.unshift({ t: 0, v: points[0].v, ease: { type: 'hold' } });
  }
  const last = points[points.length - 1];
  if (last.t < duration - 1e-9) {
    points.push({ t: duration, v: last.v, ease: EASE_PRESETS.linear });
  }

  const times = [];
  const values = [];
  const splines = [];
  const pushSlot = (t, v) => {
    times.push(t);
    values.push(formatValue(v));
  };

  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    if (i === 0) {
      pushSlot(p.t, p.v);
      continue;
    }
    const prev = points[i - 1];
    const segEase = prev.ease;
    if (easeSpec(segEase).type === 'hold') {
      // Step at the segment end: hold prev value until an epsilon before the
      // boundary, then transition over the epsilon window.
      const stepT = Math.max(prev.t + 1e-6, p.t - STEP_EPS);
      pushSlot(stepT, prev.v);
      splines.push('0 0 1 1'); // constant value across the hold (same value)
      pushSlot(p.t, p.v);
      splines.push('0 0 1 1'); // near-instant jump window
    } else {
      pushSlot(p.t, p.v);
      const e = easeSpec(segEase);
      splines.push(`${round4(e.x1)} ${round4(e.y1)} ${round4(e.x2)} ${round4(e.y2)}`);
    }
  }
  return { times, values, splines };
}

function keyTimesAttr(times, duration) {
  return times.map((t) => round6(Math.min(1, Math.max(0, t / duration)))).join(';');
}

// Chromium's SMIL parser rejects an entire <animate*> element when any
// keySplines control coordinate lies outside [0,1] (observed with the
// backOut/overshoot presets whose y1 > 1). Such segments cannot be expressed
// as native splines in this runtime, so fall back to a dense linear slot
// grid sampled with the SAME evaluator as the reference renderer. At 60fps
// grid spacing the interpolation error is far below the pixel tolerance, and
// every authored check frame lands exactly on a sample.
function splineIsSmilSafe(spline) {
  const nums = String(spline).split(/\s+/).map(Number);
  return nums.length === 4
    && nums.every((n) => Number.isFinite(n) && n >= 0 && n <= 1);
}

function denseSmilSlots(track, duration, fps, formatValue, denseSampler) {
  const frameCount = Math.max(1, Math.round(duration * fps));
  const times = [];
  const values = [];
  for (let f = 0; f <= frameCount; f += 1) {
    const t = f / fps;
    const v = denseSampler ? denseSampler(t) : evalTrack(track, t, track.keyframes?.[0]?.v);
    times.push(t);
    values.push(formatValue(v));
  }
  return { times, values };
}

// Build an <animate> or <animateTransform> element for a keyframed track.
// When remapSampler is provided the node lives under a timeRemap subtree:
// SMIL has no per-group time warp, so the track is always emitted as a dense
// frame-grid linear slot sequence evaluated at the remapped local time.
function animationElement({
  tag, attributeName, type, track, duration, formatValue, fps = 60, denseSampler = null,
  remapSampler = null,
}) {
  if (!track || !Array.isArray(track.keyframes)) return null;
  const kfs = track.keyframes;
  if (kfs.length === 1) return null; // caller applies the constant statically

  if (remapSampler) {
    const frameCount = Math.max(1, Math.round(duration * fps));
    const times = [];
    const values = [];
    for (let f = 0; f <= frameCount; f += 1) {
      const wallT = f / fps;
      const localT = remapSampler.localTimeAt(wallT);
      const v = denseSampler ? denseSampler(localT) : evalTrack(track, localT, kfs[0].v);
      times.push(wallT);
      values.push(formatValue(v));
    }
    const attrs = [
      `dur="${round4(duration)}s"`,
      'calcMode="linear"',
      `keyTimes="${keyTimesAttr(times, duration)}"`,
      'fill="freeze"',
    ].join(' ');
    const valueAttr = values.join(';');
    if (tag === 'animateTransform') {
      return `<animateTransform attributeName="transform" type="${type}" values="${escapeXml(valueAttr)}" ${attrs}/>`;
    }
    return `<animate attributeName="${attributeName}" values="${escapeXml(valueAttr)}" ${attrs}/>`;
  }

  const slots = smilSlots(track, duration, formatValue);
  if (slots.values.length < 2) return null;

  const splineList = slots.splines.filter((s) => s != null).join(';');
  const allSplinesSafe = slots.splines.every((s) => s == null || splineIsSmilSafe(s));

  let attrs;
  let values;
  if (allSplinesSafe) {
    attrs = [
      `dur="${round4(duration)}s"`,
      'calcMode="spline"',
      `keyTimes="${keyTimesAttr(slots.times, duration)}"`,
      `keySplines="${splineList}"`,
      'fill="freeze"',
    ].join(' ');
    values = slots.values.join(';');
  } else {
    const dense = denseSmilSlots(track, duration, fps, formatValue, denseSampler);
    attrs = [
      `dur="${round4(duration)}s"`,
      'calcMode="linear"',
      `keyTimes="${keyTimesAttr(dense.times, duration)}"`,
      'fill="freeze"',
    ].join(' ');
    values = dense.values.join(';');
  }

  if (tag === 'animateTransform') {
    return `<animateTransform attributeName="transform" type="${type}" values="${escapeXml(values)}" ${attrs}/>`;
  }
  return `<animate attributeName="${attributeName}" values="${escapeXml(values)}" ${attrs}/>`;
}

function staticTransform(track, fallback) {
  if (track == null) return fallback;
  if (!Array.isArray(track.keyframes)) return track; // constant number/vec
  return track.keyframes.length === 1 ? track.keyframes[0].v : null; // animated
}

function vec3(v, fx, fy) {
  const x = fx ? fx(v.x) : v.x;
  const y = fy ? fy(v.y) : v.y;
  return `${round4(x)} ${round4(y)}`;
}

function duotoneFilterDef(node) {
  const effect = (node.effects || []).find((e) => e.type === 'duotone');
  if (!effect) return '';
  const d = parseColor(effect.dark);
  const l = parseColor(effect.light);
  const dr = d.r / 255, dg = d.g / 255, db = d.b / 255;
  const lr = l.r / 255, lg = l.g / 255, lb = l.b / 255;
  const id = `mx-filter-${node.id}`;
  return `<filter id="${id}" x="-30%" y="-30%" width="160%" height="160%" color-interpolation-filters="sRGB">`
    + '<feColorMatrix type="matrix" values="0.299 0.587 0.114 0 0  0.299 0.587 0.114 0 0  0.299 0.587 0.114 0 0  0 0 0 1 0"/>'
    + `<feComponentTransfer>`
    + `<feFuncR type="linear" slope="${round4(lr - dr)}" intercept="${round4(dr)}"/>`
    + `<feFuncG type="linear" slope="${round4(lg - dg)}" intercept="${round4(dg)}"/>`
    + `<feFuncB type="linear" slope="${round4(lb - db)}" intercept="${round4(db)}"/>`
    + '</feComponentTransfer></filter>';
}

function shapeGeometry(node, project, remapSampler = null, sampleFps = project.fps) {
  const common = [];
  if (node.fill) common.push(`fill="${node.fill}"`);
  else common.push('fill="none"');
  if (node.stroke && node.strokeWidth > 0) {
    common.push(`stroke="${node.stroke}"`);
    common.push(`stroke-width="${round4(node.strokeWidth)}"`);
    common.push(`stroke-linecap="${node.strokeLinecap || 'round'}"`);
    common.push(`stroke-linejoin="${node.strokeLinejoin || 'round'}"`);
  } else {
    common.push('stroke="none"');
  }
  const paint = common.join(' ');

  if (node.shape === 'rect') {
    const rx = node.rx || 0;
    return `<rect x="${round4(node.x)}" y="${round4(node.y)}" width="${round4(node.w)}" height="${round4(node.h)}" rx="${round4(rx)}" ${paint}/>`;
  }
  if (node.shape === 'ellipse') {
    return `<ellipse cx="${round4(node.cx)}" cy="${round4(node.cy)}" rx="${round4(node.rx)}" ry="${round4(node.ry)}" ${paint}/>`;
  }
  // path (static d or animated d keyframes)
  const pt = node.path;
  if (typeof pt === 'string') {
    return `<path d="${escapeXml(pt)}" ${paint}/>`;
  }
  const kfs = pt.keyframes;
  const firstD = kfs[0].d;
  // Path keyframes store their value in `d`; smilSlots expects track values
  // at `k.v`, so normalize once. The dense sampler re-evaluates the node so
  // unsafe easings (e.g. overshoot) also get a frame-grid fallback.
  const pathTrack = { keyframes: kfs.map((k) => ({ t: k.t, v: k.d, ease: k.ease })) };
  const anim = animationElement({
    tag: 'animate',
    attributeName: 'd',
    track: pathTrack,
    duration: project.duration,
    fps: sampleFps,
    formatValue: (d) => d,
    denseSampler: (t) => evalNodeGeometry(node, t).d,
    remapSampler,
  });
  return `<path d="${escapeXml(firstD)}" ${paint}>${anim || ''}</path>`;
}

function renderNode(node, project, defs, remapOwners = [], sampleFps = project.fps) {
  const tr = node.transform || {};
  const duration = project.duration;

  // A node under (at least one) ancestor timeRemap gets a sampler that maps
  // wall time to its local time by composing every ancestor remap. The node
  // that *owns* a remap keeps native curves for its own transform; only its
  // descendants are sampled (matching evalScene semantics).
  const remapSampler = remapOwners.length === 0 ? null : {
    localTimeAt: (wallT) => remapOwners.reduce(
      (t, owner) => evalTimeRemap(owner.timeRemap, t),
      wallT,
    ),
  };

  const hasDuotone = (node.effects || []).some((e) => e.type === 'duotone');
  if (hasDuotone) defs.push(duotoneFilterDef(node));

  // Component tracks: constants become static attributes, tracks become
  // SMIL animations on nested wrappers. DOM nesting outer->inner is
  // position, rotation, scale, anchor so the composed matrix reads
  // T(p) * R(r) * S(s) * T(-a), matching the core nodeMatrix convention.
  const posConst = staticTransform(tr.position, { x: 0, y: 0 });
  const rotConst = staticTransform(tr.rotation, 0);
  const scaleConst = staticTransform(tr.scale, { x: 1, y: 1 });
  const anchorConst = staticTransform(tr.anchor, { x: 0, y: 0 });
  const opacityConst = staticTransform(tr.opacity, 1);

  const posAnim = animationElement({
    tag: 'animateTransform', type: 'translate', track: tr.position, duration, fps: sampleFps,
    formatValue: (v) => `${round4(v.x)} ${round4(v.y)}`, remapSampler,
  });
  const rotAnim = animationElement({
    tag: 'animateTransform', type: 'rotate', track: tr.rotation, duration, fps: sampleFps,
    formatValue: (v) => round4(v), remapSampler,
  });
  const scaleAnim = animationElement({
    tag: 'animateTransform', type: 'scale', track: tr.scale, duration, fps: sampleFps,
    formatValue: (v) => `${round4(v.x)} ${round4(v.y)}`, remapSampler,
  });
  const anchorAnim = animationElement({
    tag: 'animateTransform', type: 'translate', track: tr.anchor, duration, fps: sampleFps,
    formatValue: (v) => `${round4(-v.x)} ${round4(-v.y)}`, remapSampler,
  });
  const opacityAnim = animationElement({
    tag: 'animate', attributeName: 'opacity', track: tr.opacity, duration, fps: sampleFps,
    formatValue: (v) => round4(v), remapSampler,
  });

  const posAttr = posAnim ? '' : ` transform="translate(${vec3(posConst)})"`;
  const rotAttr = rotAnim ? '' : ` transform="rotate(${round4(rotConst)})"`;
  const scaleAttr = scaleAnim ? '' : ` transform="scale(${vec3(scaleConst)})"`;
  const anchorNonZero = Math.abs(anchorConst.x) > 1e-9 || Math.abs(anchorConst.y) > 1e-9;
  const anchorAttr = anchorAnim || !anchorNonZero
    ? ''
    : ` transform="translate(${round4(-anchorConst.x)} ${round4(-anchorConst.y)})"`;

  // The id hook is the innermost (anchor) group: its getCTM() includes the
  // anchor transform plus every outer component and every ancestor node, so
  // it equals the reference world matrix. Opacity/blend/filter live here too
  // and therefore apply to the whole node subtree.
  const hookProps = [`id="mx-${node.id}"`, `data-mx-node="${escapeXml(node.id)}"`];
  if (!opacityAnim && typeof opacityConst === 'number' && Math.abs(opacityConst - 1) > 1e-6) {
    hookProps.push(`opacity="${round4(opacityConst)}"`);
  }
  if (node.blend && node.blend !== 'normal') {
    hookProps.push(`style="mix-blend-mode:${node.blend}"`);
  }
  if (hasDuotone) hookProps.push(`filter="url(#mx-filter-${node.id})"`);

  const nextRemapOwners = node.timeRemap
    && Array.isArray(node.timeRemap.keyframes)
    && node.timeRemap.keyframes.length > 1
    ? [...remapOwners, node]
    : remapOwners;
  const children = (node.children || [])
    .map((c) => renderNode(c, project, defs, nextRemapOwners, sampleFps))
    .join('\n        ');
  const selfGeometry = node.kind === 'shape' ? shapeGeometry(node, project, remapSampler, sampleFps) : '';
  const content = [selfGeometry, children].filter(Boolean).join('\n        ');

  return [
    `<g data-mx-wrapper="${escapeXml(node.id)}">`,
    `  <g${posAttr}>`,
    `    ${posAnim || ''}`,
    `    <g${rotAttr}>`,
    `      ${rotAnim || ''}`,
    `      <g${scaleAttr}>`,
    `        ${scaleAnim || ''}`,
    `        <g ${hookProps.join(' ')}${anchorAttr ? ` ${anchorAttr.trim()}` : ''}>`,
    `          ${opacityAnim || ''}`,
    `          ${anchorAnim || ''}`,
    content ? `          ${content}\n        ` : '',
    `        </g>`,
    `      </g>`,
    `    </g>`,
    `  </g>`,
    `</g>`,
  ].join('\n');
}

export function compileSvg(project, options = {}) {
  const sampleFps = options.sampleFps || project.fps;
  const defs = [];
  const layers = (project.layers || [])
    .map((n) => renderNode(n, project, defs, [], sampleFps))
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
     width="${project.width}" height="${project.height}" viewBox="0 0 ${project.width} ${project.height}"
     data-mx-format="motion-exchange-svg" data-mx-project="${escapeXml(project.id || 'project')}"
     role="img" aria-label="${escapeXml(project.name || project.id || 'motion exchange')}">
  <title>${escapeXml(project.name || project.id || 'Motion Exchange')}</title>
  <defs>
    ${defs.join('\n    ')}
  </defs>
${layers}
</svg>
`;
}

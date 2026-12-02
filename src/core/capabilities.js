// Target capability matrix and the pre-export check.
//
// Every claim here is either (a) a direct field-by-field mapping implemented
// by the compiler, or (b) evidence collected by test/runtime.acceptance.js
// in the pinned independent runtime (see docs/runtime-support.json). The
// matrix is intentionally limited to the subset the compilers actually emit;
// nothing is claimed that the acceptance harness does not exercise.

import { validateProject, diag, walkNodes, nodePath } from './model.js';

export const LOTTIE_RUNTIME = Object.freeze({
  target: 'lottie',
  player: 'lottie-web',
  version: '5.12.2',
  bundle: 'node_modules/lottie-web/build/player/lottie.min.js (UMD, window.lottie)',
  renderer: 'svg',
  browser: 'Chromium 156.0.8078.114 (Debian bookworm arm64, rootless provisioned)',
  testEntry: 'test/runtime.acceptance.js + test/harness.html',
});

export const SVG_RUNTIME = Object.freeze({
  target: 'svg',
  player: 'Browser native SMIL + SVG2 (no animation library)',
  version: 'Chromium 156.0.8078.114',
  engine: 'Blink SMIL (animate / animateTransform / animate d) + feColorMatrix',
  browser: 'Chromium 156.0.8078.114 (Debian bookworm arm64)',
  testEntry: 'test/runtime.acceptance.js + test/harness.html',
});

export const TARGETS = Object.freeze({
  lottie: {
    id: 'lottie',
    label: 'Lottie JSON · lottie-web 5.12.2',
    mime: 'application/json',
    ext: 'lottie.json',
    kind: 'frame-based',
    runtime: LOTTIE_RUNTIME,
    capabilities: {
      timeUnits: 'seconds -> frames at fr=project.fps; keyframe t=round(s*fps)',
      easing: 'linear / CSS cubic-bezier (same Bezier solver) / hold (h:1); o/i tangents',
      anchors: 'ks.a in layer-local px; matrix T(p)R(sign)S(percent)T(-a)',
      transformOrder: 'position · rotation(deg, clockwise positive) · scale(percent) · anchor',
      nestedTransforms: 'layer ind/parent hierarchy -> composed world matrix',
      opacity: 'ks.o percent 0..100; per-layer attribute',
      shapes: 'rect (rc), ellipse (el), single-contour path (sh with v/i/o); M/L/C/Q/Z',
      pathMorph: 'keyframed sh.k with identical vertex/handle counts; o/i easing honored',
      fillStroke: 'fl/st with #rrggbb -> 0..1 rgb; width px; lc/lj enums',
      blendModes: 'layer bm mapping (normal/multiply/screen/overlay/darken/lighten)',
      duotone: 'not expressible as a native Lottie effect in this subset -> minimal subtree raster bake (one PNG frame per project frame, embedded image assets)',
      groupOpacity: 'composed into descendant layer opacity tracks at frame resolution',
      smil: false,
      embeddedAssets: 'PNG data URIs in assets[].p with e:1',
    },
    evidence: ['runtime-report.json:lottie', 'docs/runtime-support.json'],
  },
  svg: {
    id: 'svg',
    label: 'Animated SVG · native SMIL',
    mime: 'image/svg+xml',
    ext: 'svg',
    kind: 'time-based',
    runtime: SVG_RUNTIME,
    capabilities: {
      timeUnits: 'seconds directly; dur=project.duration; keyTimes=t/duration',
      easing: 'keySplines = cubic-bezier control points; calcMode=spline; hold via step keys',
      anchors: 'nested animateTransform wrappers ordered translate(position) rotate scale translate(-anchor)',
      transformOrder: 'outer->inner groups: T(p) · R · S · T(-a)',
      nestedTransforms: 'literal nested <g> mirroring the model tree; getCTM() readback',
      opacity: '<animate attributeName="opacity"> on the node hook group',
      shapes: 'native rect/ellipse/path; path morph via <animate attributeName="d">',
      pathMorph: 'same-signature d keyframes with keySplines',
      fillStroke: 'presentation attributes; stroke-linecap/linejoin',
      blendModes: 'style="mix-blend-mode:<mode>" on node group',
      duotone: 'native filter: feColorMatrix Rec.601 luma + feComponentTransfer duotone ramp',
      groupOpacity: 'native group opacity inheritance (matches reference renderer)',
      smil: true,
      embeddedAssets: 'none required (duotone compiled to vector filters)',
    },
    evidence: ['runtime-report.json:svg', 'docs/runtime-support.json'],
  },
});

export function listTargets() {
  return Object.values(TARGETS);
}

const BAKABLE_EFFECTS = new Set(['duotone']);

function locOf(node, path) {
  return { nodeId: node?.id, path };
}

// A timeRemap on a node remaps the timeline of its whole subtree. Neither
// target in this subset can express non-linear local time natively:
// Lottie 5.12.2 expressions/time-remap layers are outside the emitted
// schema, and SMIL has no per-group time warp. The exporter therefore picks
// one of three per-subtree expressions, recorded as an expressionDecision:
//   - native-curve:  no remap, authored keyframes/easings map 1:1 (editable);
//   - vector-baked:  subtree stays vector but every descendant track is
//                    re-sampled onto the project frame grid through the
//                    reference remap evaluator (curves/keyframes lost);
//   - raster-baked:  the whole subtree becomes a PNG frame sequence
//                    (all edit semantics lost), reserved for subtrees that
//                    already require a raster bake (effect/blend) or an
//                    explicit vector-bake opt-out.
export function remapSubtreeIds(project) {
  const ids = new Set();
  walkNodes(project.layers, (node) => {
    if (node.timeRemap && Array.isArray(node.timeRemap.keyframes) && node.timeRemap.keyframes.length > 1) {
      ids.add(node.id);
      for (const child of node.children || []) walkNodes([child], (d) => ids.add(d.id));
    }
  });
  return ids;
}

/**
 * Pre-export capability check.
 * Returns { target, diagnostics, bakePlan, maps }.
 * diagnostics always include model validation results. Bake-required gaps are
 * warnings with an explicit plan (export proceeds and records the bake);
 * when options.bake === false those same gaps become errors so an export can
 * never silently drop an effect.
 */
export function checkExport(project, targetId, options = {}) {
  const target = TARGETS[targetId];
  const diagnostics = [];
  const validation = validateProject(project);
  diagnostics.push(...validation.all);

  if (!target) {
    diagnostics.push(diag('CAP_UNKNOWN_TARGET', 'error', `unknown target format "${targetId}"`, { path: 'target' }));
    return { target: null, diagnostics, bakePlan: [], maps: [] };
  }

  const bake = options.bake !== false;
  const bakePlan = [];
  const maps = [];
  const expressionDecisions = [];
  const remapRoots = [];

  if (validation.errors.length === 0) {
    walkNodes(project.layers, (node, parent, depth) => {
      const path = nodePath(project, node.id);
      const loc = locOf(node, path);

      if (node.timeRemap && Array.isArray(node.timeRemap.keyframes) && node.timeRemap.keyframes.length > 1) {
        remapRoots.push(node);
        const segments = node.timeRemap.keyframes.length - 1;
        const hasHold = node.timeRemap.keyframes.some((kf) => {
          const e = kf.ease;
          return e === 'hold' || (e && typeof e === 'object' && e.type === 'hold');
        });
        const nonLinear = node.timeRemap.keyframes.some((kf, i) => {
          if (i === node.timeRemap.keyframes.length - 1) return false;
          const a = node.timeRemap.keyframes[i];
          const b = node.timeRemap.keyframes[i + 1];
          // A remap segment is identity-ish only when v advances exactly like t.
          return Math.abs((b.v - a.v) - (b.t - a.t)) > 1e-9;
        });
        const needsRaster = targetId === 'lottie' && (
          (node.effects || []).some((e) => BAKABLE_EFFECTS.has(e.type))
          || (node.kind === 'group' && node.blend && node.blend !== 'normal')
          || options.vectorBake === false
        );
        const strategy = needsRaster ? 'raster-baked' : 'vector-baked';
        expressionDecisions.push({
          kind: 'time-remap',
          nodeId: node.id,
          path,
          strategy,
          segments,
          hasHold,
          nonLinear,
          editabilityLost: ['keyframe tangents/easing', 'subtree keyframe times', 'time-remap curve (target has no native time warp)'],
        });
        diagnostics.push(diag(
          strategy === 'raster-baked' ? 'CAP_REMAP_RASTER_BAKED' : 'CAP_REMAP_VECTOR_SAMPLED',
          'warning',
          `timeRemap on "${node.id}" (${segments} segment(s)${hasHold ? ', includes a hold/freeze' : ''}${nonLinear ? ', non-identity local time' : ''}) has no native ${target.label} expression; `
          + (strategy === 'raster-baked'
            ? 'the subtree is rasterized to a frame-grid PNG sequence (all subtree edit semantics are lost)'
            : 'the subtree stays vector but its descendant tracks are re-sampled onto the project frame grid through the reference remap evaluator (curve/keyframe edit semantics are lost; geometry/fill/stroke stay editable)'),
          loc,
        ));
        if (strategy === 'raster-baked') {
          if (!bakePlan.some((p) => p.rootId === node.id)) {
            bakePlan.push({
              rootId: node.id,
              reason: node.effects?.length ? `effect:${node.effects[0].type}+time-remap` : 'time-remap',
              bakeFps: options.bakeFps || project.fps || 60,
              scope: 'minimal subtree',
              timeRemap: true,
            });
          }
          if (!bake) {
            diagnostics.push(diag(
              'CAP_BAKE_DISABLED',
              'error',
              `--no-bake requested but timeRemap on "${node.id}" cannot be expressed natively and raster baking is the only remaining path on this target`,
              loc,
            ));
          }
        }
      }

      for (const effect of node.effects || []) {
        if (!BAKABLE_EFFECTS.has(effect.type)) {
          diagnostics.push(diag(
            'CAP_EFFECT_UNSUPPORTED',
            'error',
            `effect "${effect.type}" is outside the supported subset for ${target.label}`,
            { ...loc, time: null },
          ));
          continue;
        }
        if (targetId === 'lottie') {
          const bakeFps = options.bakeFps || project.fps || 60;
          const plan = {
            rootId: node.id,
            reason: `effect:${effect.type}`,
            effect,
            bakeFps,
            scope: 'minimal subtree',
          };
          bakePlan.push(plan);
          diagnostics.push(diag(
            'CAP_BAKE_PLANNED',
            'warning',
            `${effect.type} on node "${node.id}" has no native Lottie mapping in the subset; the minimal subtree is rasterized to a ${plan.bakeFps}fps PNG sequence and embedded (vector editability is retained for all other nodes)`,
            { ...loc },
          ));
          if (!bake) {
            diagnostics.push(diag(
              'CAP_BAKE_DISABLED',
              'error',
              `--no-bake requested but node "${node.id}" carries ${effect.type}; export would drop the effect. Re-run with baking enabled.`,
              { ...loc },
            ));
          }
        } else if (targetId === 'svg') {
          diagnostics.push(diag(
            'CAP_NATIVE_FILTER',
            'info',
            `${effect.type} on node "${node.id}" compiles to a native SVG filter (feColorMatrix + feComponentTransfer); no baking needed`,
            { ...loc },
          ));
          maps.push({ kind: 'effect', nodeId: node.id, mapping: 'svg-filter:duotone' });
        }
      }

      // Non-normal blend on a group cannot be represented by a null layer's
      // bm in Lottie (null layers paint nothing); bake that subtree. Shape
      // layers map directly to the Lottie layer blend mode.
      if (node.blend && node.blend !== 'normal') {
        if (targetId === 'lottie' && node.kind === 'group') {
          if (!bakePlan.some((p) => p.rootId === node.id)) {
            bakePlan.push({ rootId: node.id, reason: `blend:${node.blend}`, blend: node.blend, bakeFps: options.bakeFps || project.fps || 60, scope: 'minimal subtree' });
          }
          diagnostics.push(diag(
            'CAP_BAKE_PLANNED',
            'warning',
            `group blend mode "${node.blend}" on "${node.id}" cannot be expressed on a Lottie null layer; the subtree is baked to a PNG sequence`,
            loc,
          ));
          if (!bake) {
            diagnostics.push(diag('CAP_BAKE_DISABLED', 'error', `--no-bake requested but group "${node.id}" uses blend "${node.blend}"`, loc));
          }
        } else {
          maps.push({ kind: 'blend', nodeId: node.id, mapping: targetId === 'lottie' ? `lottie.bm:${node.blend}` : `svg mix-blend-mode:${node.blend}` });
        }
      }

      // Group opacity is preserved by curve composition for Lottie and by
      // native group opacity for SVG. Record the mapping when animated.
      const opTrack = node.transform?.opacity;
      if (node.kind === 'group' && opTrack && Array.isArray(opTrack.keyframes)) {
        maps.push({ kind: 'group-opacity', nodeId: node.id, mapping: targetId === 'lottie' ? 'composed into descendant layer opacity tracks' : 'nested g opacity' });
      }
    });
  }

  maps.push(
    { kind: 'time', mapping: targetId === 'lottie' ? `seconds -> frames @ ${project.fps}fps` : 'seconds -> SMIL keyTimes' },
    { kind: 'easing', mapping: 'cubic-bezier control points mapped 1:1 (lottie o/i; SMIL keySplines)' },
    { kind: 'transform', mapping: 'M = T(position)·R(rotation)·S(scale)·T(-anchor), y-down, clockwise positive' },
  );

  // Lossy round-trip ledger: every node whose authored editable semantics
  // cannot be reconstructed from the emitted target artifact.
  const lossyNodes = expressionDecisions.map((d) => ({
    nodeId: d.nodeId,
    path: d.path,
    reason: 'time-remap',
    targetStrategy: d.strategy,
    lostSemantics: d.editabilityLost,
  }));

  return { target, diagnostics, bakePlan, maps, expressionDecisions, lossyNodes };
}

// Static capability evidence template; runtime.acceptance.js fills the probe
// block and writes docs/runtime-support.json.
export function capabilityEvidenceSkeleton() {
  return {
    generatedAt: null,
    targets: {
      lottie: { ...LOTTIE_RUNTIME, probe: null, checks: [] },
      svg: { ...SVG_RUNTIME, probe: null, checks: [] },
    },
    thresholds: null,
    cases: [],
  };
}

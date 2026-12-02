// Built-in sample projects for the exchange workbench and acceptance suite.
// All keyframe times are authored on the 60fps frame grid (F(frame)), so
// seconds -> Lottie frames is exact. Coordinates are canvas pixels with the
// convention documented in docs/CONVENTIONS.md.

import { EASE_PRESETS } from './math.js';

export const FPS = 60;
export const F = (frame) => frame / FPS;

const bez = (x1, y1, x2, y2) => ({ type: 'cubic-bezier', x1, y1, x2, y2 });
const E = {
  linear: EASE_PRESETS.linear,
  easeInOut: bez(0.42, 0, 0.58, 1),
  easeIn: bez(0.55, 0, 0.45, 1),
  easeOut: bez(0, 0, 0.58, 1),
  backOut: bez(0.34, 1.56, 0.64, 1),
  smooth: bez(0.65, 0, 0.35, 1),
  overshoot: bez(0.34, 1.4, 0.64, 1),
};

// Number track from [frame, value, ease?] tuples.
function numTrack(pairs) {
  return {
    keyframes: pairs.map(([frame, v, ease]) => ({ t: F(frame), v, ease: ease || E.linear })),
  };
}

// Vec2 track from [frame, [x, y], ease?] tuples.
function vecTrack(pairs) {
  return {
    keyframes: pairs.map(([frame, [x, y], ease]) => ({ t: F(frame), v: { x, y }, ease: ease || E.linear })),
  };
}

const constVec = (x, y) => ({ x, y });
const constNum = (v) => v;

// Gear outline as a single closed M + N C + Z path (Lottie-friendly).
function gearD(teeth, rOuter, rInner, toothRatio = 0.55) {
  const pts = [];
  const steps = teeth * 2;
  for (let i = 0; i < steps; i += 1) {
    const angle = (i / steps) * Math.PI * 2 - Math.PI / 2;
    const r = i % 2 === 0 ? rOuter : rInner;
    pts.push({ x: Math.cos(angle) * r, y: Math.sin(angle) * r });
  }
  return smoothClosedD(pts, 0.12);
}

// Smooth closed blob through vertices using Catmull-Rom -> cubic handles.
function smoothClosedD(pts, tension = 1 / 6) {
  const n = pts.length;
  const cmd = [];
  cmd.push(`M${r(pts[0].x)} ${r(pts[0].y)}`);
  for (let i = 0; i < n; i += 1) {
    const p0 = pts[(i - 1 + n) % n];
    const p1 = pts[i];
    const p2 = pts[(i + 1) % n];
    const p3 = pts[(i + 2) % n];
    const c1 = { x: p1.x + (p2.x - p0.x) * tension, y: p1.y + (p2.y - p0.y) * tension };
    const c2 = { x: p2.x - (p3.x - p1.x) * tension, y: p2.y - (p3.y - p1.y) * tension };
    cmd.push(`C${r(c1.x)} ${r(c1.y)} ${r(c2.x)} ${r(c2.y)} ${r(p2.x)} ${r(p2.y)}`);
  }
  cmd.push('Z');
  return cmd.join(' ');
}

function r(v) {
  const x = Math.round(v * 100) / 100;
  return Object.is(x, -0) ? '0' : String(x);
}

function circleVertices(radius, n = 8, phase = 0) {
  return Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2 + phase;
    return { x: Math.cos(a) * radius, y: Math.sin(a) * radius };
  });
}

function blobKeyframes() {
  const A = smoothClosedD(circleVertices(150, 8));
  const starPts = Array.from({ length: 8 }, (_, i) => {
    const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
    const rad = i % 2 === 0 ? 190 : 92;
    return { x: Math.cos(a) * rad, y: Math.sin(a) * rad };
  });
  const B = smoothClosedD(starPts, 0.18);
  const Cpts = Array.from({ length: 8 }, (_, i) => {
    const a = (i / 8) * Math.PI * 2;
    const rad = 140 + 42 * Math.sin(3 * a + 0.7) + 22 * Math.cos(2 * a);
    return { x: Math.cos(a) * rad, y: Math.sin(a) * rad };
  });
  const C = smoothClosedD(Cpts, 0.16);
  return [
    { t: F(0), d: A, ease: E.smooth },
    { t: F(64), d: B, ease: E.overshoot },
    { t: F(128), d: C, ease: E.easeInOut },
    { t: F(192), d: A },
  ];
}

// Open wave path with fixed command signature across phases.
function waveD(phase) {
  const y0 = 512;
  const x0 = 120;
  const x1 = 840;
  const segs = 4;
  const step = (x1 - x0) / segs;
  let d = `M${x0} ${y0}`;
  for (let i = 0; i < segs; i += 1) {
    const sx = x0 + i * step;
    const ex = sx + step;
    const amp = 46 + 14 * Math.sin(phase + i);
    const dir = i % 2 === 0 ? -1 : 1;
    const c1y = y0 + dir * amp * Math.sin(phase + i * 0.9);
    const c2y = y0 - dir * amp * Math.cos(phase + i * 0.7);
    d += ` C${r(sx + step * 0.32)} ${r(c1y)} ${r(ex - step * 0.32)} ${r(c2y)} ${r(ex)} ${y0}`;
  }
  return d;
}

function backgroundNode(id, color) {
  return { id, name: id, kind: 'shape', shape: 'rect', x: 0, y: 0, w: 960, h: 600, fill: color, transform: {} };
}

function safeFrame() {
  return {
    id: 'safeFrame', name: '裁剪安全框', kind: 'shape', shape: 'rect',
    x: 24, y: 24, w: 912, h: 552, rx: 24,
    fill: null, stroke: '#1e2a4d', strokeWidth: 2, strokeLinecap: 'round',
    transform: { opacity: constNum(0.9) },
  };
}

// ---------------------------------------------------------------------------
// Sample 1: nested transforms, anchor, transform order, opacity, easings
// ---------------------------------------------------------------------------
function nestedTransformsProject() {
  const spokes = Array.from({ length: 6 }, (_, i) => ({
    id: `spoke${i}`,
    name: `轮辐 ${i + 1}`,
    kind: 'shape',
    shape: 'rect',
    x: -9, y: -118, w: 18, h: 92, rx: 8,
    fill: '#d98e1f',
    transform: { rotation: constNum(i * 60) },
  }));

  return {
    format: 'motion-exchange',
    version: 1,
    id: 'nested-transforms',
    name: '嵌套变换 · 齿轮总成',
    description: '三层嵌套组、锚点补偿、固定变换顺序、逐通道缓动与透明度；齿轮与载体反向旋转。',
    width: 960, height: 600, fps: FPS, duration: F(192),
    background: '#0d1322',
    colorSpace: 'sRGB',
    checkFrames: [0, 13, 37, 61, 89, 127, 151, 188],
    layers: [
      backgroundNode('bg', '#0d1322'),
      {
        id: 'deco1', name: '背景圆 1', kind: 'shape', shape: 'ellipse',
        cx: 118, cy: 528, rx: 92, ry: 92, fill: '#1b2742', transform: { opacity: constNum(0.9) },
      },
      {
        id: 'deco2', name: '背景圆 2', kind: 'shape', shape: 'ellipse',
        cx: 858, cy: 86, rx: 124, ry: 124, fill: '#16203a', transform: { opacity: constNum(0.9) },
      },
      {
        id: 'machine', name: '载体组（含缩放/旋转）', kind: 'group',
        transform: {
          anchor: constVec(0, 0),
          position: constVec(480, 300),
          rotation: numTrack([[0, 0, E.linear], [192, 360]]),
          scale: {
            keyframes: [
              { t: F(0), v: { x: 1, y: 1 }, ease: E.backOut },
              { t: F(48), v: { x: 1.08, y: 1.08 }, ease: E.easeInOut },
              { t: F(96), v: { x: 1, y: 1 }, ease: E.linear },
              { t: F(192), v: { x: 1, y: 1 } },
            ],
          },
        },
        children: [
          {
            id: 'gear', name: '齿轮组（反向旋转）', kind: 'group',
            transform: {
              anchor: constVec(0, 0), position: constVec(0, 0),
              rotation: numTrack([[0, 0, E.easeInOut], [96, -360, E.easeInOut], [192, -720]]),
            },
            children: [
              {
                id: 'gearBody', name: '齿轮轮廓', kind: 'shape', shape: 'path',
                path: gearD(12, 150, 116),
                fill: '#f2b134', stroke: '#ffe3a3', strokeWidth: 6, strokeLinejoin: 'round',
                transform: { opacity: constNum(1) },
              },
              ...spokes,
              {
                id: 'gearHub', name: '齿轮轴孔', kind: 'shape', shape: 'ellipse',
                cx: 0, cy: 0, rx: 46, ry: 46, fill: '#0d1322', stroke: '#f2b134', strokeWidth: 10,
              },
            ],
          },
          {
            id: 'pod', name: '轨道舱（环绕+自旋+淡入淡出）', kind: 'shape', shape: 'rect',
            x: -34, y: -22, w: 68, h: 44, rx: 22,
            fill: '#4cc9f0', stroke: '#dff6ff', strokeWidth: 3,
            transform: {
              anchor: constVec(0, 0),
              position: vecTrack([
                [0, [220, 0]], [24, [156, 156]], [48, [0, 220]], [72, [-156, 156]],
                [96, [-220, 0]], [120, [-156, -156]], [144, [0, -220]], [168, [156, -156]],
                [192, [220, 0]],
              ]),
              rotation: numTrack([[0, 0, E.linear], [192, 720]]),
              scale: {
                keyframes: [
                  { t: F(0), v: { x: 0.6, y: 0.6 }, ease: E.backOut },
                  { t: F(20), v: { x: 1, y: 1 }, ease: E.linear },
                  { t: F(172), v: { x: 1, y: 1 }, ease: E.easeIn },
                  { t: F(192), v: { x: 0.82, y: 0.82 } },
                ],
              },
              opacity: numTrack([[0, 0, E.easeOut], [12, 1], [180, 1, E.linear], [192, 0]]),
            },
          },
        ],
      },
      safeFrame(),
    ],
  };
}

// ---------------------------------------------------------------------------
// Sample 2: nonlinear time curves compared side by side
// ---------------------------------------------------------------------------
function nonlinearEasingProject() {
  const rows = [
    { id: 'ballLinear', y: 110, color: '#7cf5a3', ease: E.linear, label: 'linear' },
    { id: 'ballEaseIn', y: 230, color: '#5b8cff', ease: E.easeIn, label: 'ease-in' },
    { id: 'ballEaseOut', y: 350, color: '#ffd166', ease: E.easeOut, label: 'ease-out' },
    { id: 'ballBack', y: 470, color: '#ff6b9d', ease: E.backOut, label: 'back-out' },
  ];
  const lanes = rows.map((row) => ({
    id: `lane-${row.id}`, name: `泳道 ${row.label}`, kind: 'shape', shape: 'rect',
    x: 80, y: row.y - 1, w: 800, h: 2, fill: '#232a4d', transform: {},
  }));
  const balls = rows.map((row) => ({
    id: row.id, name: `球 ${row.label}`, kind: 'group',
    transform: {
      anchor: constVec(0, 0),
      position: vecTrack([[0, [120, row.y], row.ease], [180, [820, row.y]]]),
      rotation: numTrack([[0, 0, E.linear], [180, 720]]),
      opacity: constNum(1),
    },
    children: [
      {
        id: `${row.id}-body`, name: '球体', kind: 'shape', shape: 'ellipse',
        cx: 0, cy: 0, rx: 34, ry: 34, fill: row.color,
        stroke: '#ffffff', strokeWidth: 3, transform: {},
      },
      {
        id: `${row.id}-marker`, name: '旋转标记', kind: 'shape', shape: 'ellipse',
        cx: 0, cy: -20, rx: 7, ry: 7, fill: '#0b1020', transform: {},
      },
    ],
  }));

  return {
    format: 'motion-exchange',
    version: 1,
    id: 'nonlinear-easing',
    name: '非线性时间曲线 · 四球竞速',
    description: '相同位移/时长，分别使用 linear、ease-in、ease-out、back-out（含过冲）；逐段 cubic-bezier 映射。',
    width: 960, height: 600, fps: FPS, duration: F(180),
    background: '#10142b',
    colorSpace: 'sRGB',
    checkFrames: [0, 9, 27, 45, 63, 88, 112, 140, 170, 179],
    layers: [
      backgroundNode('bg', '#10142b'),
      ...lanes,
      { id: 'startLine', name: '起点线', kind: 'shape', shape: 'rect', x: 118, y: 70, w: 3, h: 440, fill: '#2f3a6b', transform: {} },
      { id: 'finishLine', name: '终点线', kind: 'shape', shape: 'rect', x: 819, y: 70, w: 3, h: 440, fill: '#2f3a6b', transform: {} },
      ...balls,
      safeFrame(),
    ],
  };
}

// ---------------------------------------------------------------------------
// Sample 3: animated path morphing + animated stroke path
// ---------------------------------------------------------------------------
function pathMorphProject() {
  return {
    format: 'motion-exchange',
    version: 1,
    id: 'path-morph',
    name: '路径动画 · 形变有机体',
    description: '同构命令路径在圆/星/不规则 blob 之间关键帧变形，分段非线性缓动；另有一条波形描边路径动画。',
    width: 960, height: 600, fps: FPS, duration: F(192),
    background: '#0b1020',
    colorSpace: 'sRGB',
    checkFrames: [0, 11, 33, 58, 75, 102, 128, 150, 176, 191],
    layers: [
      backgroundNode('bg', '#0b1020'),
      {
        id: 'blob', name: '形变主体路径', kind: 'shape', shape: 'path',
        path: { keyframes: blobKeyframes() },
        fill: '#5b8cff', stroke: '#dce7ff', strokeWidth: 5, strokeLinejoin: 'round',
        transform: { position: constVec(480, 286), opacity: constNum(0.94) },
      },
      {
        id: 'wave', name: '波形描边路径', kind: 'shape', shape: 'path',
        path: {
          keyframes: [
            { t: F(0), d: waveD(0), ease: E.easeInOut },
            { t: F(96), d: waveD(Math.PI), ease: E.easeInOut },
            { t: F(192), d: waveD(Math.PI * 2) },
          ],
        },
        fill: null, stroke: '#4cc9f0', strokeWidth: 6, strokeLinecap: 'round',
        transform: { opacity: numTrack([[0, 0.9, E.linear], [192, 0.9]]) },
      },
      safeFrame(),
    ],
  };
}

// ---------------------------------------------------------------------------
// Sample 4: capability gap -> minimal subtree bake (duotone effect)
// ---------------------------------------------------------------------------
function effectBakeProject() {
  return {
    format: 'motion-exchange',
    version: 1,
    id: 'effect-bake',
    name: '能力差 · 双色调子树烘焙',
    description: 'duotone 效果在 SVG 目标用原生滤镜表达；在 Lottie 目标无法直接表达时，仅烘焙 duotoneCard 子树为帧序列，其余节点保持矢量可编辑。',
    width: 960, height: 600, fps: FPS, duration: F(180),
    background: '#141225',
    colorSpace: 'sRGB',
    checkFrames: [0, 11, 37, 68, 103, 141, 178],
    layers: [
      backgroundNode('bg', '#141225'),
      safeFrame(),
      {
        id: 'accent', name: '保留矢量的强调条', kind: 'shape', shape: 'rect',
        x: 360, y: 42, w: 240, h: 14, rx: 7,
        fill: '#7c5cff',
        transform: {
          anchor: constVec(0, 0), position: constVec(0, 0),
          opacity: numTrack([[0, 0.5, E.easeInOut], [90, 1, E.easeInOut], [180, 0.5]]),
          scale: { keyframes: [{ t: F(0), v: { x: 0.92, y: 1 }, ease: E.easeInOut }, { t: F(90), v: { x: 1.05, y: 1 }, ease: E.easeInOut }, { t: F(180), v: { x: 0.92, y: 1 } }] },
        },
      },
      {
        id: 'duotoneCard', name: '双色调效果子树（烘焙候选）', kind: 'group',
        effects: [{ type: 'duotone', dark: '#141225', light: '#ffd166' }],
        transform: {
          anchor: constVec(0, 0),
          position: vecTrack([[0, [480, 300], E.easeInOut], [90, [480, 272], E.easeInOut], [180, [480, 300]]]),
          rotation: numTrack([[0, -6, E.easeInOut], [90, 6, E.easeInOut], [180, -6]]),
          scale: { keyframes: [{ t: F(0), v: { x: 1, y: 1 }, ease: E.easeInOut }, { t: F(90), v: { x: 1.04, y: 1.04 }, ease: E.easeInOut }, { t: F(180), v: { x: 1, y: 1 } }] },
        },
        children: [
          {
            id: 'dtCircleRed', name: '红圆', kind: 'shape', shape: 'ellipse',
            cx: -96, cy: -46, rx: 96, ry: 96, fill: '#ff4d6d', transform: {},
          },
          {
            id: 'dtCircleYellow', name: '黄圆', kind: 'shape', shape: 'ellipse',
            cx: 84, cy: -64, rx: 82, ry: 82, fill: '#ffd166',
            transform: { scale: { keyframes: [{ t: F(0), v: { x: 1, y: 1 }, ease: E.backOut }, { t: F(90), v: { x: 1.12, y: 1.12 }, ease: E.easeInOut }, { t: F(180), v: { x: 1, y: 1 } }] } },
          },
          {
            id: 'dtCircleCyan', name: '青圆', kind: 'shape', shape: 'ellipse',
            cx: 4, cy: 86, rx: 112, ry: 112, fill: '#4cc9f0', transform: {},
          },
          {
            id: 'dtBar', name: '旋转白条', kind: 'shape', shape: 'rect',
            x: -170, y: -16, w: 340, h: 32, rx: 16, fill: '#ffffff',
            transform: { rotation: numTrack([[0, 0, E.linear], [180, 360]]) },
          },
          {
            id: 'dtDot', name: '小色点', kind: 'shape', shape: 'ellipse',
            cx: 150, cy: 120, rx: 26, ry: 26, fill: '#b56bff',
            transform: { opacity: numTrack([[0, 1, E.easeInOut], [90, 0.25, E.easeInOut], [180, 1]]) },
          },
        ],
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Sample 5: nested time remap (hold/freeze + non-identity local time) with an
// editable morphing path and sharp easing inside the remapped subtree.
//
// The remap owner's OWN transform stays on wall time (native curves preserved
// by both compilers); everything in its subtree is driven by local time
// through evalTimeRemap, which neither target can express natively, so the
// exporters re-sample the subtree onto the project frame grid (vector bake).
// A hold plateau freezes local time from wall frame 60 to 120.
// ---------------------------------------------------------------------------
function warpBlobKeyframes() {
  const A = smoothClosedD(circleVertices(118, 8));
  const starPts = Array.from({ length: 8 }, (_, i) => {
    const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
    const rad = i % 2 === 0 ? 152 : 74;
    return { x: Math.cos(a) * rad, y: Math.sin(a) * rad };
  });
  const B = smoothClosedD(starPts, 0.18);
  const Cpts = Array.from({ length: 8 }, (_, i) => {
    const a = (i / 8) * Math.PI * 2;
    const rad = 108 + 34 * Math.sin(3 * a + 0.7) + 18 * Math.cos(2 * a);
    return { x: Math.cos(a) * rad, y: Math.sin(a) * rad };
  });
  const C = smoothClosedD(Cpts, 0.16);
  return [
    { t: F(0), d: A, ease: E.backOut },
    { t: F(60), d: B, ease: E.easeInOut },
    { t: F(120), d: C, ease: E.overshoot },
    { t: F(180), d: A, ease: E.easeInOut },
  ];
}

function timeRemapProject() {
  // wall frames 0..60: local time runs 0 -> 0.5s (half-speed ramp)
  // wall frames 60..120: local time frozen at 0.5s (hold / freeze plateau)
  // wall frames 120..180: local time 0.5s -> 2s (catch-up, 1.5x)
  // wall frames 180..240: local time 2s -> 3s (identity-ish tail)
  const timeRemap = {
    keyframes: [
      { t: F(0), v: F(0), ease: E.easeInOut },
      { t: F(60), v: F(30), ease: 'hold' },
      { t: F(120), v: F(30), ease: E.easeInOut },
      { t: F(180), v: F(120), ease: E.linear },
      { t: F(240), v: F(180) },
    ],
  };

  return {
    format: 'motion-exchange',
    version: 1,
    id: 'time-remap-nested',
    name: '时间重映射 · 冻结嵌套动画',
    description: '父组带停顿/冻结的时间重映射（目标端无原生表达），子树含可编辑形变路径、back-out 尖锐缓动与复合变换；导出器对父组保留原生曲线，对子树按帧网格矢量烘焙并记录不可无损回导节点。',
    width: 960, height: 600, fps: FPS, duration: F(240),
    background: '#0a0f1e',
    colorSpace: 'sRGB',
    checkFrames: [0, 24, 48, 72, 90, 108, 132, 156, 180, 210, 239],
    layers: [
      backgroundNode('bg', '#0a0f1e'),
      { id: 'warpGrid', name: '参考刻度线', kind: 'shape', shape: 'rect', x: 78, y: 60, w: 804, h: 2, fill: '#1d2947', transform: {} },
      {
        // Linear marker OUTSIDE the remap subtree: proves non-remapped tracks
        // keep their native curve path while the subtree freezes.
        id: 'linearMarker', name: '重映射外的线性参考', kind: 'group',
        transform: {
          anchor: constVec(0, 0),
          position: vecTrack([[0, [120, 520], E.linear], [240, [840, 520]]]),
        },
        children: [
          {
            id: 'linearMarkerDot', name: '参考点', kind: 'shape', shape: 'ellipse',
            cx: 0, cy: 0, rx: 12, ry: 12, fill: '#7cf5a3',
            stroke: '#e6fff0', strokeWidth: 2, transform: {},
          },
        ],
      },
      {
        id: 'warpRoot', name: '时间重映射父组（自身曲线保留）', kind: 'group',
        timeRemap,
        transform: {
          anchor: constVec(0, 0),
          position: vecTrack([
            [0, [360, 300], E.backOut],
            [60, [480, 268], E.easeInOut],
            [180, [480, 332], E.easeInOut],
            [240, [600, 300]],
          ]),
          scale: {
            keyframes: [
              { t: F(0), v: { x: 0.82, y: 0.82 }, ease: E.easeOut },
              { t: F(40), v: { x: 1, y: 1 }, ease: E.easeInOut },
              { t: F(200), v: { x: 1, y: 1 }, ease: E.easeIn },
              { t: F(240), v: { x: 0.9, y: 0.9 } },
            ],
          },
        },
        children: [
          {
            id: 'warpSpinner', name: '旋转环（本地时间驱动）', kind: 'group',
            transform: {
              anchor: constVec(0, 0),
              position: constVec(0, 0),
              rotation: numTrack([[0, 0, E.linear], [240, 540]]),
              scale: {
                keyframes: [
                  { t: F(0), v: { x: 0.9, y: 0.9 }, ease: E.backOut },
                  { t: F(90), v: { x: 1.06, y: 1.06 }, ease: E.easeInOut },
                  { t: F(240), v: { x: 0.94, y: 0.94 } },
                ],
              },
            },
            children: [
              {
                id: 'warpRing', name: '环轮廓', kind: 'shape', shape: 'ellipse',
                cx: 0, cy: 0, rx: 196, ry: 196, fill: null,
                stroke: '#2f3f6e', strokeWidth: 3, transform: {},
              },
              {
                id: 'warpMorph', name: '可编辑形变路径（子树内）', kind: 'shape', shape: 'path',
                path: { keyframes: warpBlobKeyframes() },
                fill: '#5b8cff', stroke: '#dce7ff', strokeWidth: 5, strokeLinejoin: 'round',
                transform: { opacity: constNum(0.95) },
              },
              {
                id: 'warpSatellite', name: '卫星复合变换组', kind: 'group',
                transform: {
                  anchor: constVec(0, 0),
                  position: vecTrack([
                    [0, [168, 0], E.easeInOut],
                    [60, [0, 168], E.backOut],
                    [120, [-168, 0], E.easeInOut],
                    [180, [0, -168], E.easeInOut],
                    [240, [168, 0]],
                  ]),
                  rotation: numTrack([[0, 0, E.linear], [240, 720]]),
                },
                children: [
                  {
                    id: 'warpSatelliteDot', name: '卫星点', kind: 'shape', shape: 'ellipse',
                    cx: 0, cy: 0, rx: 16, ry: 16, fill: '#ff6b9d',
                    stroke: '#ffe3ef', strokeWidth: 3, transform: {},
                  },
                  {
                    id: 'warpSatelliteTick', name: '卫星朝向标记', kind: 'shape', shape: 'rect',
                    x: -3, y: -30, w: 6, h: 16, rx: 3, fill: '#ffe3ef', transform: {},
                  },
                ],
              },
            ],
          },
        ],
      },
      safeFrame(),
    ],
  };
}

export const PROJECTS = [
  nestedTransformsProject(),
  nonlinearEasingProject(),
  pathMorphProject(),
  effectBakeProject(),
  timeRemapProject(),
];

export function getProject(id) {
  return PROJECTS.find((p) => p.id === id) || null;
}

export function projectSummaries() {
  return PROJECTS.map((p) => ({
    id: p.id, name: p.name, description: p.description,
    width: p.width, height: p.height, fps: p.fps, duration: p.duration,
    checkFrames: p.checkFrames,
  }));
}

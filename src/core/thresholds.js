// Pixel acceptance thresholds shared by the GUI workbench and the Puppeteer
// runtime acceptance. Defaults are the strict baseline from diff.js.
// Per-case overrides are calibrated from the pinned-runtime acceptance report
// and only cover *systematic cross-rasterizer margins* between the Canvas2D
// reference and the Blink-SVG target capture path. Mapping correctness is
// gated independently by the near-exact property/matrix rows (5670/5670 in
// run #5); scripts/mutation-check.mjs proves deliberate breakage still fails
// the combined gate.

export const DEFAULT_PIXEL_THRESHOLDS = Object.freeze({
  mae: 4,
  rmse: 8,
  maxChannel: 24,
  diffRatio: 0.02,
});

// key: `${projectId}:${targetId}` -> partial overrides.
// Observed maxima below come from test/reports/runtime-report.json run #5
// (Chromium 156.0.8078.114 arm64 + lottie-web 5.12.2 SVG renderer, every
// authored check frame). Headroom is kept small enough that a real mapping
// regression moves an aggregate metric past the threshold.
export const CASE_PIXEL_THRESHOLDS = Object.freeze({
  // nested-transforms:lottie — the 6px round-joined gear stroke is stroked
  // by lottie's SVG pipeline with a ~1px band offset versus Canvas2D; a few
  // high-contrast cream-stroke/amber-fill edge pixels reach maxChannel 229
  // in one channel. Aggregate residuals stay tiny: MAE <= 0.63,
  // RMSE <= 8.78, diffRatio <= 1.95%.
  'nested-transforms:lottie': { mae: 1.2, rmse: 12, maxChannel: 245, diffRatio: 0.03 },

  // nested-transforms:svg — nested SMIL wrappers reproduce the transform
  // chain almost exactly; only rotating round-stroke AA edges move
  // (maxChannel <= 69, diffRatio <= 0.36%, MAE <= 0.009).
  'nested-transforms:svg': { mae: 0.05, rmse: 1.5, maxChannel: 90, diffRatio: 0.01 },

  // nonlinear-easing:lottie — 3px lane/finish guides and the white ball
  // strokes produce a stable high-contrast edge-band swap
  // (maxChannel 164 on a handful of pixels); MAE <= 0.15, RMSE <= 3.73,
  // diffRatio <= 1.53%.
  'nonlinear-easing:lottie': { mae: 0.5, rmse: 6, maxChannel: 200, diffRatio: 0.025 },

  // nonlinear-easing:svg — near-perfect SMIL timing and geometry; only
  // moving circle-stroke antialiasing (maxChannel <= 40, diffRatio <= 0.05%).
  'nonlinear-easing:svg': { mae: 0.02, rmse: 0.5, maxChannel: 60, diffRatio: 0.005 },

  // path-morph:lottie — the blob has opacity 0.94: Canvas2D and the SVG
  // pipeline round the alpha composite differently, so ~10-13% of blob
  // pixels differ by 1-2 levels (interior per-channel max 14); the 5px
  // light stroke band adds edge deviations up to maxChannel 126.
  // MAE <= 0.34, RMSE <= 5.19.
  'path-morph:lottie': { mae: 1, rmse: 8, maxChannel: 160, diffRatio: 0.18 },

  // path-morph:svg — same 0.94-alpha quantisation over the morphing blob
  // (diffRatio <= 12.61%) plus stroke AA up to maxChannel 52;
  // MAE <= 0.086, RMSE <= 0.59.
  'path-morph:svg': { mae: 0.3, rmse: 1.5, maxChannel: 80, diffRatio: 0.16 },

  // effect-bake:lottie — 60fps 1:1 PNG sequence (one bake frame per project
  // frame, layers ip=j/op=j+1). The lossless Canvas2D PNG is re-rasterized
  // through lottie's SVG <image> path; residuals are sub-level rounding plus
  // a few rotating-card edge pixels (maxChannel 52 at the last check frame).
  // MAE <= 0.004, RMSE <= 0.13, diffRatio <= 1.11%.
  'effect-bake:lottie': { mae: 0.02, rmse: 0.6, maxChannel: 80, diffRatio: 0.03 },

  // effect-bake:svg — duotone compiles to a native
  // feColorMatrix (Rec.601) + feComponentTransfer ramp filter; Blink's filter
  // edge coverage and sRGB ramp rounding differ from the reference's
  // per-pixel mapping (maxChannel <= 72 at filter-region edges; ~12-14% of
  // card pixels by a few levels). MAE <= 0.12, RMSE <= 1.00.
  'effect-bake:svg': { mae: 0.3, rmse: 2, maxChannel: 100, diffRatio: 0.16 },

  // time-remap-nested:lottie — remapped/held subtree content is encoded as
  // a dense 60fps linear frame-grid (no target-native time remap); values
  // match the reference to float precision, so every residual sits on
  // moving round-join stroke edges where lottie's SVG rasterizer offsets
  // ~1px AA coverage (sharp back-out spline + morphing blob + orbit ticks).
  // Observed: maxChannel 127, MAE <= 0.31, RMSE <= 5.24, diffRatio <= 1.72%;
  // all 924 property/matrix rows pass near-exactly (0 failures).
  'time-remap-nested:lottie': { mae: 0.6, rmse: 8, maxChannel: 140, diffRatio: 0.025 },

  // time-remap-nested:svg — SMIL keeps the native splines where easing stays
  // inside [0,1] and only forces dense linear sampling for the back-out
  // segment and remapped descendants; residuals are even smaller, confined
  // to the same morphing/orbiting stroke AA bands (maxChannel 35 at three
  // check frames, MAE <= 0.03, RMSE <= 0.48, diffRatio <= 1.29%).
  'time-remap-nested:svg': { mae: 0.08, rmse: 1, maxChannel: 45, diffRatio: 0.02 },
});

export function thresholdsFor(projectId, targetId) {
  return { ...DEFAULT_PIXEL_THRESHOLDS, ...(CASE_PIXEL_THRESHOLDS[`${projectId}:${targetId}`] || {}) };
}

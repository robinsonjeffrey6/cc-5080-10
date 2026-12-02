// Time unit mapping between the internal model (seconds, continuous)
// and frame-based targets (Lottie `fr` + integer keyframe `t`).
// SVG/SMIL consumes seconds directly.

export function secondsToFrame(seconds, fps) {
  return Math.round(seconds * fps);
}

export function frameToSeconds(frame, fps) {
  return frame / fps;
}

export function durationFrames(durationSeconds, fps) {
  return Math.round(durationSeconds * fps);
}

// Arbitrary acceptance moments. Chosen off-keyframe so interpolation
// (not just endpoint values) is exercised on every target.
export const DEFAULT_CHECK_TIMES = [0, 0.2833, 0.7167, 1.05, 1.5333, 2.1167, 2.6167, 3.2];

export function quantizeTimeToFrame(seconds, fps) {
  return frameToSeconds(secondsToFrame(seconds, fps), fps);
}

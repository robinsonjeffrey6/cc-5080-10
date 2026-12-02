// Real pixel/property difference math, shared by the browser workbench,
// the Puppeteer runtime acceptance and Node tests. No placeholder values.

export function pixelMetrics(a, b) {
  if (!a || !b) throw new Error('pixelMetrics: missing ImageData');
  const w = a.width;
  const h = a.height;
  if (b.width !== w || b.height !== h) {
    throw new Error(`pixelMetrics: size mismatch ${w}x${h} vs ${b.width}x${b.height}`);
  }
  const ad = a.data;
  const bd = b.data;
  const n = w * h;
  let sumAbs = 0;
  let sumSq = 0;
  let maxChannel = 0;
  let diffPixels = 0;
  let weightedDiff = 0;
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  const perChannelMax = [0, 0, 0, 0];

  for (let p = 0; p < n; p += 1) {
    const i = p * 4;
    let pixelDiff = 0;
    for (let c = 0; c < 4; c += 1) {
      const d = Math.abs(ad[i + c] - bd[i + c]);
      sumAbs += d;
      sumSq += d * d;
      if (d > maxChannel) maxChannel = d;
      if (d > perChannelMax[c]) perChannelMax[c] = d;
      if (c < 3) pixelDiff += d;
    }
    // Alpha-weighted per-pixel discrepancy (0..3*255).
    if (pixelDiff > 0) {
      diffPixels += 1;
      weightedDiff += pixelDiff;
      const x = p % w;
      const y = (p / w) | 0;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  const channelCount = 4;
  return {
    width: w,
    height: h,
    pixels: n,
    mae: sumAbs / (n * channelCount),
    rmse: Math.sqrt(sumSq / (n * channelCount)),
    maxChannel,
    perChannelMax,
    diffPixels,
    diffRatio: diffPixels / n,
    meanPixelChannelDiff: weightedDiff / Math.max(1, diffPixels * 3),
    bbox: maxX < 0 ? null : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 },
  };
}

// Build an RGBA heatmap ImageData: grayscale magnitude + red tint for diffs.
export function buildHeatmap(a, b, scale = 4) {
  const w = a.width;
  const h = a.height;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let p = 0; p < w * h; p += 1) {
    const i = p * 4;
    let mag = 0;
    for (let c = 0; c < 3; c += 1) mag += Math.abs(a.data[i + c] - b.data[i + c]);
    const v = Math.min(255, mag * scale / 3);
    out[i] = Math.min(255, 20 + v * 2.2);
    out[i + 1] = 30 + Math.max(0, 120 - v) * 0.2;
    out[i + 2] = 60;
    out[i + 3] = 255;
  }
  return { data: out, width: w, height: h };
}

export function metricsPassThresholds(m, thresholds = {}) {
  const t = {
    mae: thresholds.mae ?? 4,
    rmse: thresholds.rmse ?? 8,
    maxChannel: thresholds.maxChannel ?? 24,
    diffRatio: thresholds.diffRatio ?? 0.02,
  };
  const failures = [];
  if (m.mae > t.mae) failures.push(`MAE ${m.mae.toFixed(2)} > ${t.mae}`);
  if (m.rmse > t.rmse) failures.push(`RMSE ${m.rmse.toFixed(2)} > ${t.rmse}`);
  if (m.maxChannel > t.maxChannel) failures.push(`max channel diff ${m.maxChannel} > ${t.maxChannel}`);
  if (m.diffRatio > t.diffRatio) failures.push(`diff pixel ratio ${(m.diffRatio * 100).toFixed(2)}% > ${(t.diffRatio * 100).toFixed(2)}%`);
  return { pass: failures.length === 0, failures, thresholds: t };
}

// Compare key properties of one node between reference evaluation and the
// target runtime readback. Values are plain numbers/vecs/matrices.
export function comparePropertyRow(label, expected, actual, tol = 1e-3) {
  let delta;
  let ok;
  if (typeof expected === 'number' && typeof actual === 'number') {
    delta = Math.abs(expected - actual);
    ok = delta <= tol;
  } else if (expected && actual && typeof expected === 'object') {
    const keys = Object.keys(expected);
    delta = Math.max(...keys.map((k) => Math.abs((expected[k] ?? 0) - (actual[k] ?? 0))));
    ok = delta <= tol;
  } else {
    delta = null;
    ok = expected === actual;
  }
  return { label, expected, actual, delta, tol, pass: ok };
}

export function summarizePropertyRows(rows) {
  const failed = rows.filter((r) => !r.pass);
  return { total: rows.length, passed: rows.length - failed.length, failed: failed.length, rows };
}

// Tests for the real pixel/property difference math (src/core/diff.js) and
// the shared calibration merge (src/core/thresholds.js). Synthetic
// ImageData-like buffers keep these tests deterministic and dependency-free.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  pixelMetrics,
  buildHeatmap,
  metricsPassThresholds,
  comparePropertyRow,
  summarizePropertyRows,
} from '../src/core/diff.js';
import { DEFAULT_PIXEL_THRESHOLDS, thresholdsFor, CASE_PIXEL_THRESHOLDS } from '../src/core/thresholds.js';

function img(width, height, data) {
  return { width, height, data: new Uint8ClampedArray(data) };
}

describe('pixelMetrics', () => {
  test('identical frames yield zero metrics and a null bbox', () => {
    const a = img(2, 2, [10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 0, 0, 0, 255]);
    const m = pixelMetrics(a, a);
    assert.equal(m.mae, 0);
    assert.equal(m.rmse, 0);
    assert.equal(m.maxChannel, 0);
    assert.deepEqual(m.perChannelMax, [0, 0, 0, 0]);
    assert.equal(m.diffPixels, 0);
    assert.equal(m.diffRatio, 0);
    assert.equal(m.bbox, null);
    assert.equal(m.pixels, 4);
  });

  test('counts channel sums, RMSE and RGB-only diff pixels exactly', () => {
    // 1x1: RGB deltas 10/20/30, alpha equal.
    const a = img(1, 1, [0, 0, 0, 255]);
    const b = img(1, 1, [10, 20, 30, 255]);
    const m = pixelMetrics(a, b);
    assert.equal(m.mae, (10 + 20 + 30) / 4);
    assert.ok(Math.abs(m.rmse - Math.sqrt((100 + 400 + 900) / 4)) < 1e-12);
    assert.equal(m.maxChannel, 30);
    assert.deepEqual(m.perChannelMax, [10, 20, 30, 0]);
    assert.equal(m.diffPixels, 1);
    assert.equal(m.diffRatio, 1);
    assert.equal(m.meanPixelChannelDiff, 60 / 3);
    assert.deepEqual(m.bbox, { x: 0, y: 0, width: 1, height: 1 });
  });

  test('alpha differences count toward MAE/RMSE/maxChannel but not diffRatio/bbox', () => {
    const a = img(1, 1, [0, 0, 0, 0]);
    const b = img(1, 1, [0, 0, 0, 255]);
    const m = pixelMetrics(a, b);
    assert.equal(m.maxChannel, 255);
    assert.deepEqual(m.perChannelMax, [0, 0, 0, 255]);
    assert.equal(m.mae, 255 / 4);
    assert.equal(m.rmse, 255 / 2);
    assert.equal(m.diffPixels, 0);
    assert.equal(m.diffRatio, 0);
    assert.equal(m.bbox, null);
  });

  test('bbox spans all RGB-different pixels in row-major coordinates', () => {
    // 3x1; only pixels at x=1 and x=2 differ.
    const a = img(3, 1, [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]);
    const b = img(3, 1, [0, 0, 0, 255, 1, 1, 1, 255, 0, 0, 1, 255]);
    const m = pixelMetrics(a, b);
    assert.equal(m.diffPixels, 2);
    assert.equal(m.bbox.x, 1);
    assert.equal(m.bbox.y, 0);
    assert.equal(m.bbox.width, 2);
    assert.equal(m.bbox.height, 1);
  });

  test('rejects missing images and size mismatches', () => {
    assert.throws(() => pixelMetrics(null, img(1, 1, [0, 0, 0, 255])), /missing ImageData/);
    const a = img(2, 2, new Array(16).fill(0));
    const b = img(1, 2, new Array(8).fill(0));
    assert.throws(() => pixelMetrics(a, b), /size mismatch/);
  });
});

describe('buildHeatmap', () => {
  test('renders the teal base for identical frames and red-tints strong diffs', () => {
    const a = img(1, 1, [0, 0, 0, 255]);
    const same = buildHeatmap(a, a);
    assert.equal(same.width, 1);
    assert.equal(same.height, 1);
    assert.deepEqual([...same.data.slice(0, 4)], [20, 54, 60, 255]);

    const b = img(1, 1, [255, 0, 0, 255]);
    const heat = buildHeatmap(a, b, 4);
    // mag = 255; v = min(255, 255*4/3) = 255 -> red channel maxed.
    assert.equal(heat.data[0], 255);
    assert.ok(heat.data[1] < 60);
    assert.equal(heat.data[3], 255);
  });
});

describe('metricsPassThresholds', () => {
  const quiet = { mae: 0.1, rmse: 0.5, maxChannel: 10, diffRatio: 0.001 };

  test('passes within default thresholds and reports effective thresholds', () => {
    const v = metricsPassThresholds(quiet);
    assert.equal(v.pass, true);
    assert.deepEqual(v.failures, []);
    assert.deepEqual(v.thresholds, DEFAULT_PIXEL_THRESHOLDS);
  });

  test('fails each gate with a located message and uses strict greater-than', () => {
    const m = { mae: 5, rmse: 9, maxChannel: 25, diffRatio: 0.03 };
    const v = metricsPassThresholds(m);
    assert.equal(v.pass, false);
    assert.equal(v.failures.length, 4);
    assert.match(v.failures[0], /MAE 5\.00 > 4/);
    assert.match(v.failures[1], /RMSE 9\.00 > 8/);
    assert.match(v.failures[2], /max channel diff 25 > 24/);
    assert.match(v.failures[3], /diff pixel ratio 3\.00% > 2\.00%/);

    const boundary = metricsPassThresholds({ mae: 4, rmse: 8, maxChannel: 24, diffRatio: 0.02 });
    assert.equal(boundary.pass, true);
  });

  test('partial custom thresholds merge over defaults', () => {
    const v = metricsPassThresholds({ mae: 0.5, rmse: 1, maxChannel: 5, diffRatio: 0.1 }, { mae: 1, maxChannel: 200 });
    assert.equal(v.thresholds.mae, 1);
    assert.equal(v.thresholds.rmse, 8);
    assert.equal(v.thresholds.maxChannel, 200);
    assert.equal(v.thresholds.diffRatio, 0.02);
    assert.equal(v.pass, false); // rmse 1 > default 8? no; maxChannel 5 <= 200; diff 0.1 > 0.02
    assert.deepEqual(v.failures, ['diff pixel ratio 10.00% > 2.00%']);
  });
});

describe('thresholdsFor calibration merge', () => {
  test('unknown cases get the strict defaults', () => {
    assert.deepEqual(thresholdsFor('nope', 'lottie'), DEFAULT_PIXEL_THRESHOLDS);
  });

  test('calibrated cases override only listed keys and stay within documented margins', () => {
    for (const [key, over] of Object.entries(CASE_PIXEL_THRESHOLDS)) {
      const [projectId, targetId] = key.split(':');
      const t = thresholdsFor(projectId, targetId);
      for (const [k, v] of Object.entries(over)) assert.equal(t[k], v, `${key}.${k}`);
      // Calibration must never loosen the MAE gate beyond the default's intent
      // in a way that hides gross repaints: every override keeps mae <= 4.
      assert.ok(t.mae <= DEFAULT_PIXEL_THRESHOLDS.mae, `${key} mae override too loose`);
    }
    assert.equal(thresholdsFor('path-morph', 'lottie').diffRatio, 0.18);
    assert.equal(thresholdsFor('effect-bake', 'lottie').rmse, 0.6);
  });
});

describe('property row comparison', () => {
  test('numeric and object rows use tolerance', () => {
    assert.equal(comparePropertyRow('a', 1, 1.0005, 0.001).pass, true);
    assert.equal(comparePropertyRow('a', 1, 1.002, 0.001).pass, false);
    const row = comparePropertyRow('m', { a: 1, e: 2 }, { a: 1.0001, e: 2.0002 }, 0.001);
    assert.equal(row.pass, true);
    assert.ok(Math.abs(row.delta - 0.0002) < 1e-12, `delta=${row.delta}`);
  });

  test('missing actual produces a failing row instead of throwing', () => {
    const row = comparePropertyRow('m.e', 480, null, 0.02);
    assert.equal(row.pass, false);
    assert.equal(row.delta, null);
  });

  test('summarize counts pass/fail', () => {
    const rows = [
      comparePropertyRow('a', 1, 1, 1e-3),
      comparePropertyRow('b', 1, 2, 1e-3),
      comparePropertyRow('c', { x: 1 }, { x: 1 }, 1e-3),
    ];
    const s = summarizePropertyRows(rows);
    assert.equal(s.total, 3);
    assert.equal(s.passed, 2);
    assert.equal(s.failed, 1);
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeRgbRmse,
  computeWorkingDimensions,
  rearrangePixels,
  solveLinearAssignment,
  verifyPixelConservation,
} from './pixelRearranger';

function makePatternBuffer(
  width: number,
  height: number,
  mode: 'gradient' | 'inverse' | 'checker'
): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (mode === 'gradient') {
        buf[o] = Math.round((x / Math.max(1, width - 1)) * 255);
        buf[o + 1] = Math.round((y / Math.max(1, height - 1)) * 255);
        buf[o + 2] = 200;
        buf[o + 3] = 255;
      } else if (mode === 'inverse') {
        buf[o] = 255 - Math.round((x / Math.max(1, width - 1)) * 255);
        buf[o + 1] = 255 - Math.round((y / Math.max(1, height - 1)) * 255);
        buf[o + 2] = 40;
        buf[o + 3] = 255;
      } else {
        const dark = ((x >> 2) + (y >> 2)) % 2 === 0;
        buf[o] = dark ? 20 : 240;
        buf[o + 1] = dark ? 90 : 180;
        buf[o + 2] = dark ? 180 : 30;
        buf[o + 3] = 255;
      }
    }
  }
  return buf;
}

test('computeWorkingDimensions preserves target aspect ratio and clamps longest edge', () => {
  const dims = computeWorkingDimensions(1080, 680, 540);
  assert.equal(dims.width, 540);
  assert.equal(dims.height, 340);
  assert.equal(dims.pixelCount, 540 * 340);

  const portrait = computeWorkingDimensions(600, 1200, 400);
  assert.equal(portrait.width, 200);
  assert.equal(portrait.height, 400);
});

test('solveLinearAssignment finds exact minimum-cost permutation on 4x4 matrix', () => {
  const k = 4;
  const cost = new Float64Array([
    10, 9, 1, 8,
    1, 12, 9, 7,
    8, 2, 11, 6,
    9, 7, 8, 3,
  ]);

  const assignment = solveLinearAssignment(cost, k);
  assert.equal(assignment.length, 4);
  assert.deepEqual(Array.from(assignment), [1, 2, 0, 3]);

  let total = 0;
  for (let c = 0; c < k; c++) {
    total += cost[assignment[c] * k + c];
  }
  assert.equal(total, 7);
});

test('hybrid-morph conserves 100% of pixels, reduces target RMSE, and keeps pixels closer to Image A than full optimal-lap', () => {
  const w = 36;
  const h = 28;
  const source = makePatternBuffer(w, h, 'gradient');
  const target = makePatternBuffer(w, h, 'inverse');

  const hybrid = rearrangePixels(source, target, w, h, {
    mode: 'hybrid-morph',
    morphStrength: 0.55,
    seed: 101,
  });

  const fullLap = rearrangePixels(source, target, w, h, {
    mode: 'optimal-lap',
    lapRounds: 2,
    spatialWeight: 0,
    seed: 101,
  });

  assert.equal(verifyPixelConservation(source, hybrid.outputData), true);
  assert.ok(hybrid.stats.lapBatchesSolved > 0);
  assert.ok(hybrid.stats.finalRmse < hybrid.stats.initialRmse);
  assert.ok(
    hybrid.stats.avgTravelPercent < fullLap.stats.avgTravelPercent,
    `Expected hybrid travel (${hybrid.stats.avgTravelPercent.toFixed(1)}%) < full LAP travel (${fullLap.stats.avgTravelPercent.toFixed(1)}%)`
  );
});

test('optimal-lap, kd-color, and luminance modes strictly conserve 100% of source pixels', () => {
  const w = 32;
  const h = 24;
  const source = makePatternBuffer(w, h, 'checker');
  const target = makePatternBuffer(w, h, 'inverse');

  const lap = rearrangePixels(source, target, w, h, { mode: 'optimal-lap', lapRounds: 2 });
  const kd = rearrangePixels(source, target, w, h, { mode: 'kd-color' });
  const lum = rearrangePixels(source, target, w, h, { mode: 'luminance' });

  assert.equal(verifyPixelConservation(source, lap.outputData), true);
  assert.equal(verifyPixelConservation(source, kd.outputData), true);
  assert.equal(verifyPixelConservation(source, lum.outputData), true);
  assert.ok(lap.stats.finalRmse < lap.stats.initialRmse);
  assert.ok(kd.stats.finalRmse < kd.stats.initialRmse);
  assert.equal(computeRgbRmse(source, source), 0);
});

test('temporal warm-start preserves 100% pixel conservation and adapts smoothly to changing target frames', () => {
  const w = 28;
  const h = 24;
  const sourceFrame0 = makePatternBuffer(w, h, 'gradient');
  const sourceFrame1 = makePatternBuffer(w, h, 'checker');
  const targetFrame0 = makePatternBuffer(w, h, 'inverse');
  const targetFrame1 = makePatternBuffer(w, h, 'gradient');

  const frame0 = rearrangePixels(sourceFrame0, targetFrame0, w, h, {
    mode: 'hybrid-morph',
    morphStrength: 0.65,
    seed: 42,
  });

  const frame1 = rearrangePixels(sourceFrame1, targetFrame1, w, h, {
    mode: 'hybrid-morph',
    morphStrength: 0.65,
    seed: 43,
    initialMapping: frame0.mapping,
    warmRefineScale: 0.5,
  });

  assert.equal(verifyPixelConservation(sourceFrame0, frame0.outputData), true);
  assert.equal(verifyPixelConservation(sourceFrame1, frame1.outputData), true);
  assert.ok(frame1.stats.finalRmse < frame1.stats.initialRmse);
});


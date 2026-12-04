import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAnimatedTimeline,
  decodeGifFrames,
  encodeAnimatedGif,
  formatDuration,
  isGifBytes,
  resizeRgbaBuffer,
  sampleGifFrameAtTime,
  shouldWarnLongDuration,
} from './mediaProcessor';

function makeSolidRgba(w: number, h: number, r: number, g: number, b: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    buf[o] = r;
    buf[o + 1] = g;
    buf[o + 2] = b;
    buf[o + 3] = 255;
  }
  return buf;
}

test('shouldWarnLongDuration triggers strictly above 45 seconds', () => {
  assert.equal(shouldWarnLongDuration(30, 45), false);
  assert.equal(shouldWarnLongDuration(45, 20), false);
  assert.equal(shouldWarnLongDuration(45.5, 10), true);
  assert.equal(shouldWarnLongDuration(5, 65), true);
  assert.equal(formatDuration(125), '2:05');
});

test('computeAnimatedTimeline aligns static + animated clips at true 15 fps and 30 fps', () => {
  const staticPlan = computeAnimatedTimeline({
    kindA: 'image',
    durationSecA: 0,
    kindB: 'image',
    durationSecB: 0,
    targetFps: 15,
  });
  assert.equal(staticPlan.isAnimated, false);
  assert.equal(staticPlan.frameCount, 1);

  const mixed15Plan = computeAnimatedTimeline({
    kindA: 'gif',
    durationSecA: 2.0,
    kindB: 'video',
    durationSecB: 4.0,
    targetFps: 15,
    maxFrames: 240,
  });
  assert.equal(mixed15Plan.isAnimated, true);
  assert.equal(mixed15Plan.targetFps, 15);
  assert.equal(mixed15Plan.frameCount, 60);
  assert.equal(mixed15Plan.frameDelaysMs[0], 67); // 1000 / 15 = 67ms
  assert.equal(mixed15Plan.exceedsLongThreshold, false);

  const fps30Plan = computeAnimatedTimeline({
    kindA: 'video',
    durationSecA: 2.0,
    kindB: 'video',
    durationSecB: 2.0,
    targetFps: 30,
    maxFrames: 300,
  });
  assert.equal(fps30Plan.targetFps, 30);
  assert.equal(fps30Plan.frameCount, 60);
  assert.equal(fps30Plan.frameDelaysMs[0], 33); // 1000 / 30 = 33ms

  const longPlan = computeAnimatedTimeline({
    kindA: 'video',
    durationSecA: 55,
    kindB: 'image',
    durationSecB: 0,
    targetFps: 15,
    maxFrames: 240,
  });
  assert.equal(longPlan.exceedsLongThreshold, true);
  assert.equal(longPlan.frameCount, 240);
});

test('encodeAnimatedGif and decodeGifFrames round-trip animated multi-frame GIFs', () => {
  const w = 16;
  const h = 12;
  const f0 = makeSolidRgba(w, h, 240, 40, 60);
  const f1 = makeSolidRgba(w, h, 30, 180, 240);
  const f2 = makeSolidRgba(w, h, 40, 220, 90);

  const gifBytes = encodeAnimatedGif(
    [
      { rgba: f0, delayMs: 80 },
      { rgba: f1, delayMs: 120 },
      { rgba: f2, delayMs: 100 },
    ],
    w,
    h
  );

  assert.equal(isGifBytes(gifBytes), true);
  const decoded = decodeGifFrames(gifBytes);
  assert.equal(decoded.width, w);
  assert.equal(decoded.height, h);
  assert.equal(decoded.isAnimated, true);
  assert.equal(decoded.frames.length, 3);
  assert.ok(decoded.frames[0].rgba[0] > 200);
  assert.ok(decoded.frames[1].rgba[2] > 200);
  assert.ok(decoded.frames[2].rgba[1] > 180);

  const sampled = sampleGifFrameAtTime(decoded, decoded.frames[0].delayMs + 10);
  assert.ok(sampled.rgba[2] > 200);
});

test('resizeRgbaBuffer resamples dimensions cleanly', () => {
  const src = makeSolidRgba(8, 8, 120, 180, 240);
  const dst = resizeRgbaBuffer(src, 8, 8, 16, 12);
  assert.equal(dst.length, 16 * 12 * 4);
  assert.equal(dst[0], 120);
  assert.equal(dst[1], 180);
  assert.equal(dst[2], 240);
  assert.equal(dst[3], 255);
});

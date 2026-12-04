import { GifReader } from 'omggif';
import * as gifencNs from 'gifenc';

type GifencShape = typeof import('gifenc');
const nsAny = gifencNs as unknown as { GIFEncoder?: unknown; default?: GifencShape };
const gifencApi = (
  typeof nsAny.GIFEncoder === 'function' ? nsAny : nsAny.default
) as GifencShape;
const { GIFEncoder, applyPalette, quantize } = gifencApi;

export type MediaKind = 'image' | 'gif' | 'video';

export interface DecodedMediaFrame {
  rgba: Uint8ClampedArray;
  delayMs: number;
}

export interface DecodedGifResult {
  width: number;
  height: number;
  frames: DecodedMediaFrame[];
  totalDurationMs: number;
  isAnimated: boolean;
}

export interface TimelinePlan {
  isAnimated: boolean;
  targetFps: number;
  frameCount: number;
  timestampsAMs: number[];
  timestampsBMs: number[];
  frameDelaysMs: number[];
  totalDurationMs: number;
  exceedsLongThreshold: boolean;
}

export const LONG_DURATION_THRESHOLD_SECONDS = 45;

export function isGifBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 6) return false;
  const header = String.fromCharCode(
    bytes[0],
    bytes[1],
    bytes[2],
    bytes[3],
    bytes[4],
    bytes[5]
  );
  return header === 'GIF87a' || header === 'GIF89a';
}

export function shouldWarnLongDuration(
  durationSecA?: number,
  durationSecB?: number
): boolean {
  return (
    (typeof durationSecA === 'number' && durationSecA > LONG_DURATION_THRESHOLD_SECONDS) ||
    (typeof durationSecB === 'number' && durationSecB > LONG_DURATION_THRESHOLD_SECONDS)
  );
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const totalSec = Math.round(seconds);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

/**
 * Bilinearly resizes an RGBA buffer to target dimensions (works in both Node and Browser).
 */
export function resizeRgbaBuffer(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): Uint8ClampedArray {
  if (srcW === dstW && srcH === dstH) {
    return src.slice();
  }
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;

  for (let dy = 0; dy < dstH; dy++) {
    const sy = Math.min(srcH - 1, Math.max(0, (dy + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fy = sy - y0;

    for (let dx = 0; dx < dstW; dx++) {
      const sx = Math.min(srcW - 1, Math.max(0, (dx + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(srcW - 1, x0 + 1);
      const fx = sx - x0;

      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const dstIdx = (dy * dstW + dx) * 4;
      out[dstIdx] = Math.round(
        src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11
      );
      out[dstIdx + 1] = Math.round(
        src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11
      );
      out[dstIdx + 2] = Math.round(
        src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11
      );
      out[dstIdx + 3] = Math.round(
        src[i00 + 3] * w00 + src[i10 + 3] * w10 + src[i01 + 3] * w01 + src[i11 + 3] * w11
      );
    }
  }

  return out;
}

/**
 * Decodes all frames of a GIF89a/GIF87a file with full disposal-method compositing.
 */
export function decodeGifFrames(bytes: Uint8Array): DecodedGifResult {
  const reader = new GifReader(bytes);
  const width = reader.width;
  const height = reader.height;
  const numFrames = reader.numFrames();

  if (numFrames <= 0) {
    throw new Error('GIF file contains no frames.');
  }

  const composite = new Uint8ClampedArray(width * height * 4);
  const prevBackup = new Uint8ClampedArray(width * height * 4);
  const frames: DecodedMediaFrame[] = [];
  let totalDurationMs = 0;

  for (let i = 0; i < numFrames; i++) {
    const info = reader.frameInfo(i);
    if (info.disposal === 3) {
      prevBackup.set(composite);
    }

    reader.decodeAndBlitFrameRGBA(i, composite);
    // GIF frame delays are in 1/100s; browsers clamp 0/1 centisecond to ~100ms
    const delayMs = info.delay > 1 ? info.delay * 10 : 100;
    totalDurationMs += delayMs;

    frames.push({
      rgba: composite.slice(),
      delayMs,
    });

    if (info.disposal === 2) {
      const endY = Math.min(height, info.y + info.height);
      const endX = Math.min(width, info.x + info.width);
      for (let y = Math.max(0, info.y); y < endY; y++) {
        for (let x = Math.max(0, info.x); x < endX; x++) {
          const o = (y * width + x) * 4;
          composite[o] = 0;
          composite[o + 1] = 0;
          composite[o + 2] = 0;
          composite[o + 3] = 0;
        }
      }
    } else if (info.disposal === 3) {
      composite.set(prevBackup);
    }
  }

  return {
    width,
    height,
    frames,
    totalDurationMs,
    isAnimated: frames.length > 1,
  };
}

/**
 * Encodes a sequence of RGBA frames into a looping animated GIF byte buffer.
 */
export function encodeAnimatedGif(
  frames: ReadonlyArray<{ rgba: Uint8ClampedArray; delayMs: number }>,
  width: number,
  height: number
): Uint8Array {
  if (frames.length === 0) {
    throw new Error('Cannot encode an animated GIF with zero frames.');
  }

  const encoder = GIFEncoder();
  for (let i = 0; i < frames.length; i++) {
    const { rgba, delayMs } = frames[i];
    const palette = quantize(rgba, 256);
    const indexed = applyPalette(rgba, palette);
    encoder.writeFrame(indexed, width, height, {
      palette,
      delay: Math.max(20, Math.round(delayMs)),
      repeat: 0,
    });
  }
  encoder.finish();
  return encoder.bytes();
}

export function sampleGifFrameAtTime(
  gif: DecodedGifResult,
  timeMs: number
): DecodedMediaFrame {
  if (gif.frames.length === 1 || gif.totalDurationMs <= 0) {
    return gif.frames[0];
  }
  const wrapped = ((timeMs % gif.totalDurationMs) + gif.totalDurationMs) % gif.totalDurationMs;
  let acc = 0;
  for (let i = 0; i < gif.frames.length; i++) {
    acc += gif.frames[i].delayMs;
    if (wrapped < acc) {
      return gif.frames[i];
    }
  }
  return gif.frames[gif.frames.length - 1];
}

export interface TimelineInput {
  kindA: MediaKind;
  durationSecA: number;
  kindB: MediaKind;
  durationSecB: number;
  targetFps: number;
  maxFrames?: number;
}

/**
 * Computes synchronized frame timestamps for Media A and Media B.
 * Shorter animated clips loop cleanly to match longer clips; static images hold frame 0.
 */
export function computeAnimatedTimeline(input: TimelineInput): TimelinePlan {
  const isAnimA = input.kindA === 'gif' || input.kindA === 'video';
  const isAnimB = input.kindB === 'gif' || input.kindB === 'video';
  const exceedsLongThreshold = shouldWarnLongDuration(input.durationSecA, input.durationSecB);
  const safeFps = Math.max(4, Math.min(30, Math.round(input.targetFps)));

  if (!isAnimA && !isAnimB) {
    return {
      isAnimated: false,
      targetFps: safeFps,
      frameCount: 1,
      timestampsAMs: [0],
      timestampsBMs: [0],
      frameDelaysMs: [100],
      totalDurationMs: 0,
      exceedsLongThreshold: false,
    };
  }

  const durAMs = isAnimA ? Math.max(200, Math.round(input.durationSecA * 1000)) : 0;
  const durBMs = isAnimB ? Math.max(200, Math.round(input.durationSecB * 1000)) : 0;
  const totalDurationMs = Math.max(durAMs, durBMs);

  const defaultMax = safeFps >= 30 ? 300 : 240;
  const maxFrames = Math.max(8, Math.min(450, input.maxFrames ?? defaultMax));

  const idealCount = Math.max(2, Math.round((totalDurationMs / 1000) * safeFps));
  const frameCount = Math.min(maxFrames, idealCount);
  const stepMs = totalDurationMs / frameCount;
  const targetFrameDelayMs = Math.max(20, Math.round(1000 / safeFps));

  const timestampsAMs: number[] = [];
  const timestampsBMs: number[] = [];
  const frameDelaysMs: number[] = [];

  for (let i = 0; i < frameCount; i++) {
    const t = i * stepMs;
    timestampsAMs.push(isAnimA && durAMs > 0 ? t % durAMs : 0);
    timestampsBMs.push(isAnimB && durBMs > 0 ? t % durBMs : 0);
    frameDelaysMs.push(
      idealCount <= maxFrames ? targetFrameDelayMs : Math.max(20, Math.round(stepMs))
    );
  }

  return {
    isAnimated: true,
    targetFps: safeFps,
    frameCount,
    timestampsAMs,
    timestampsBMs,
    frameDelaysMs,
    totalDurationMs,
    exceedsLongThreshold,
  };
}

/**
 * Extracts RGBA frames at specific timestamps (ms) from a browser video URL.
 */
export async function extractVideoFrames(
  videoUrl: string,
  width: number,
  height: number,
  timestampsMs: number[],
  onProgress?: (fraction: number) => void
): Promise<Uint8ClampedArray[]> {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.src = videoUrl;

  await new Promise<void>((resolve, reject) => {
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onErr = () => {
      cleanup();
      reject(new Error('Failed to load video stream for frame extraction.'));
    };
    const cleanup = () => {
      video.removeEventListener('loadeddata', onLoaded);
      video.removeEventListener('error', onErr);
    };
    if (video.readyState >= 2) {
      resolve();
      return;
    }
    video.addEventListener('loadeddata', onLoaded);
    video.addEventListener('error', onErr);
  });

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('Could not initialize 2D canvas for video extraction.');
  }

  const maxSeekSec = Math.max(0, (Number.isFinite(video.duration) ? video.duration : 1) - 0.02);
  const frames: Uint8ClampedArray[] = [];

  for (let i = 0; i < timestampsMs.length; i++) {
    const targetSec = Math.min(maxSeekSec, Math.max(0, timestampsMs[i] / 1000));

    if (Math.abs(video.currentTime - targetSec) > 0.005) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          video.removeEventListener('seeked', finish);
          clearTimeout(timer);
          resolve();
        };
        const timer = window.setTimeout(finish, 1200);
        video.addEventListener('seeked', finish);
        video.currentTime = targetSec;
      });
    }

    ctx.drawImage(video, 0, 0, width, height);
    frames.push(ctx.getImageData(0, 0, width, height).data.slice());
    onProgress?.((i + 1) / timestampsMs.length);
  }

  video.removeAttribute('src');
  video.load();
  return frames;
}

/**
 * Exports a sequence of RGBA frames into a playable WebM/MP4 video Blob at exact targetFps
 * using drift-compensated timing and sub-frame keyframe interpolation so long or high-FPS
 * clips maintain smooth 15 fps / 30 fps output without dropping to 1-5 fps.
 */
export async function exportFramesToVideo(
  framesRgba: ReadonlyArray<Uint8ClampedArray>,
  frameDelaysMs: ReadonlyArray<number>,
  width: number,
  height: number,
  onProgress?: (fraction: number) => void,
  targetFpsOverride?: number
): Promise<{ blob: Blob; mimeType: string; extension: 'webm' | 'mp4' }> {
  if (framesRgba.length === 0) {
    throw new Error('Cannot export video with zero frames.');
  }
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('MediaRecorder is not supported in this browser.');
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize export canvas context.');
  }

  const candidates = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
    'video/mp4',
  ];
  const supportedType = candidates.find((type) => MediaRecorder.isTypeSupported(type)) ?? '';

  const totalDurationMs = Math.max(
    200,
    frameDelaysMs.reduce((acc, d) => acc + Math.max(20, d), 0)
  );
  const fps = Math.max(
    8,
    Math.min(
      30,
      targetFpsOverride
        ? Math.round(targetFpsOverride)
        : Math.round((framesRgba.length * 1000) / totalDurationMs)
    )
  );
  const frameIntervalMs = 1000 / fps;
  // Cap wall-clock recording length cleanly while always hitting true target FPS
  const exportTotalFrames = Math.max(
    framesRgba.length,
    Math.min(fps * 30, Math.round((totalDurationMs / 1000) * fps))
  );

  // Prefer manual frame trigger captureStream(0) when supported so every rendered frame is captured cleanly
  let stream = canvas.captureStream(0);
  const videoTrack = stream.getVideoTracks()[0] as
    | (MediaStreamTrack & { requestFrame?: () => void })
    | undefined;
  const supportsRequestFrame = Boolean(videoTrack && typeof videoTrack.requestFrame === 'function');
  if (!supportsRequestFrame) {
    stream.getTracks().forEach((t) => t.stop());
    stream = canvas.captureStream(fps);
  }

  const recorder = supportedType
    ? new MediaRecorder(stream, { mimeType: supportedType, videoBitsPerSecond: 5_000_000 })
    : new MediaRecorder(stream);

  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) {
      chunks.push(ev.data);
    }
  };

  const stopped = new Promise<void>((resolve, reject) => {
    recorder.onstop = () => resolve();
    recorder.onerror = () => reject(new Error('Failed while recording output video.'));
  });

  recorder.start(200);

  const pixelBytes = width * height * 4;
  const interpBuffer = new Uint8ClampedArray(pixelBytes);
  const imgData = new ImageData(interpBuffer, width, height);
  const startAt = performance.now();

  for (let i = 0; i < exportTotalFrames; i++) {
    const pos =
      exportTotalFrames > 1
        ? (i / (exportTotalFrames - 1)) * (framesRgba.length - 1)
        : 0;
    const k0 = Math.floor(pos);
    const k1 = Math.min(framesRgba.length - 1, k0 + 1);
    const alpha = pos - k0;

    if (k0 === k1 || alpha < 0.02) {
      interpBuffer.set(framesRgba[k0]);
    } else if (alpha > 0.98) {
      interpBuffer.set(framesRgba[k1]);
    } else {
      const f0 = framesRgba[k0];
      const f1 = framesRgba[k1];
      const inv = 1 - alpha;
      for (let b = 0; b < pixelBytes; b += 4) {
        interpBuffer[b] = Math.round(f0[b] * inv + f1[b] * alpha);
        interpBuffer[b + 1] = Math.round(f0[b + 1] * inv + f1[b + 1] * alpha);
        interpBuffer[b + 2] = Math.round(f0[b + 2] * inv + f1[b + 2] * alpha);
        interpBuffer[b + 3] = 255;
      }
    }

    ctx.putImageData(imgData, 0, 0);
    if (supportsRequestFrame) {
      videoTrack?.requestFrame?.();
    }
    onProgress?.((i + 1) / exportTotalFrames);

    const nextDeadline = startAt + (i + 1) * frameIntervalMs;
    const waitMs = nextDeadline - performance.now();
    if (waitMs > 1) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  await new Promise((r) => setTimeout(r, Math.max(60, Math.round(frameIntervalMs * 2))));
  recorder.stop();
  await stopped;
  stream.getTracks().forEach((track) => track.stop());

  const mimeType = recorder.mimeType || supportedType || 'video/webm';
  const extension: 'webm' | 'mp4' = mimeType.includes('mp4') ? 'mp4' : 'webm';
  const blob = new Blob(chunks, { type: mimeType });
  return { blob, mimeType, extension };
}

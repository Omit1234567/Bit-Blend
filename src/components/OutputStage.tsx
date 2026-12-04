import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import type { RearrangeStats } from '../lib/pixelRearranger';
import type { LoadedMediaMeta } from './ImageSlotCard';

export type OutputViewMode = 'live' | 'result' | 'split' | 'side-by-side';
export type FlightStyle = 'swirl' | 'wave' | 'direct';

export interface CompletedRender {
  id: number;
  isAnimated: boolean;
  outputKind: 'png' | 'gif' | 'video';
  outputUrl: string;
  gifUrl?: string;
  sourceFrames: Uint8ClampedArray[];
  targetFrames: Uint8ClampedArray[];
  outputFrames: Uint8ClampedArray[];
  mappings: Uint32Array[];
  frameDelaysMs: number[];
  totalDurationMs: number;
  sourcePosterUrl: string;
  targetPosterUrl: string;
  sourceName: string;
  targetName: string;
  width: number;
  height: number;
  stats: RearrangeStats;
  savedFilename: string;
  gifFilename?: string;
  autoSaved: boolean;
}

interface OutputStageProps {
  sourceImage: LoadedMediaMeta | null;
  targetImage: LoadedMediaMeta | null;
  isProcessing: boolean;
  progress: number;
  progressStage: string;
  errorMessage: string | null;
  result: CompletedRender | null;
  onManualDownload: () => void;
  onExportGif?: () => void;
  isExportingGif?: boolean;
  highFpsWarning?: boolean;
  onRunBlend: () => void;
}

interface FlightBuffers {
  sx: Float32Array;
  sy: Float32Array;
  dx: Float32Array;
  dy: Float32Array;
  cx: Float32Array;
  cy: Float32Array;
  delay: Float32Array;
  packedColor: Uint32Array;
}

interface AnimatedFlightCache {
  invMappings: Uint32Array[];
  packedSourceFrames: Uint32Array[];
  packedOutputFrames: Uint32Array[];
  motionPhase: Float32Array;
}

function buildStaticFlightBuffers(
  result: CompletedRender,
  style: FlightStyle
): FlightBuffers {
  const { width, height, sourceFrames, mappings } = result;
  const sourceData = sourceFrames[0];
  const mapping = mappings[0];
  const n = width * height;

  const sx = new Float32Array(n);
  const sy = new Float32Array(n);
  const dx = new Float32Array(n);
  const dy = new Float32Array(n);
  const cx = new Float32Array(n);
  const cy = new Float32Array(n);
  const delay = new Float32Array(n);
  const packedColor = new Uint32Array(n);

  const midX = width * 0.5;
  const midY = height * 0.5;
  const maxDist = Math.hypot(midX, midY) || 1;

  for (let dstPos = 0; dstPos < n; dstPos++) {
    const srcPos = mapping[dstPos];
    const sX = srcPos % width;
    const sY = Math.floor(srcPos / width);
    const dX = dstPos % width;
    const dY = Math.floor(dstPos / width);

    sx[dstPos] = sX;
    sy[dstPos] = sY;
    dx[dstPos] = dX;
    dy[dstPos] = dY;

    const vx = dX - sX;
    const vy = dY - sY;
    const dist = Math.hypot(vx, vy);

    if (style === 'direct') {
      cx[dstPos] = (sX + dX) * 0.5;
      cy[dstPos] = (sY + dY) * 0.5;
      delay[dstPos] = 0;
    } else if (style === 'wave') {
      const arc = Math.min(height * 0.22, dist * 0.25) * ((dstPos & 1) === 0 ? -1 : 1);
      cx[dstPos] = (sX + dX) * 0.5;
      cy[dstPos] = (sY + dY) * 0.5 + arc;
      delay[dstPos] = (sX / Math.max(1, width)) * 0.34;
    } else {
      const nx = dist > 0.001 ? -vy / dist : 0;
      const ny = dist > 0.001 ? vx / dist : 0;
      const angle = Math.atan2(sY - midY, sX - midX);
      const swirlSign = Math.sin(angle * 2 + (srcPos % 7) * 0.2) >= 0 ? 1 : -1;
      const bend = dist * 0.28 * swirlSign;
      cx[dstPos] = (sX + dX) * 0.5 + nx * bend;
      cy[dstPos] = (sY + dY) * 0.5 + ny * bend;

      const radial = Math.hypot(sX - midX, sY - midY) / maxDist;
      delay[dstPos] = radial * 0.26;
    }

    const o = srcPos * 4;
    const r = sourceData[o];
    const g = sourceData[o + 1];
    const b = sourceData[o + 2];
    packedColor[dstPos] = (255 << 24) | (b << 16) | (g << 8) | r;
  }

  return { sx, sy, dx, dy, cx, cy, delay, packedColor };
}

function buildAnimatedFlightCache(result: CompletedRender): AnimatedFlightCache {
  const { width, height, mappings, sourceFrames, outputFrames } = result;
  const n = width * height;
  const fCount = mappings.length;

  const invMappings: Uint32Array[] = new Array(fCount);
  const packedSourceFrames: Uint32Array[] = new Array(fCount);
  const packedOutputFrames: Uint32Array[] = new Array(fCount);

  for (let f = 0; f < fCount; f++) {
    const map = mappings[f];
    const inv = new Uint32Array(n);
    for (let dstPos = 0; dstPos < n; dstPos++) {
      inv[map[dstPos]] = dstPos;
    }
    invMappings[f] = inv;

    const src = sourceFrames[f];
    const out = outputFrames[f];
    const packedSrc = new Uint32Array(n);
    const packedOut = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      packedSrc[i] = (255 << 24) | (src[o + 2] << 16) | (src[o + 1] << 8) | src[o];
      packedOut[i] = (255 << 24) | (out[o + 2] << 16) | (out[o + 1] << 8) | out[o];
    }
    packedSourceFrames[f] = packedSrc;
    packedOutputFrames[f] = packedOut;
  }

  const midX = width * 0.5;
  const midY = height * 0.5;
  const motionPhase = new Float32Array(n);
  for (let s = 0; s < n; s++) {
    const sx = s % width;
    const sy = Math.floor(s / width);
    const angle = Math.atan2(sy - midY, sx - midX);
    motionPhase[s] = Math.sin(angle * 2 + (s % 7) * 0.2) >= 0 ? 1 : -1;
  }

  return { invMappings, packedSourceFrames, packedOutputFrames, motionPhase };
}

function renderStaticFlightFrame(
  canvas: HTMLCanvasElement,
  result: CompletedRender,
  buffers: FlightBuffers,
  progress: number
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const { width, height } = result;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }

  const n = width * height;
  const imgData = ctx.createImageData(width, height);
  const buf32 = new Uint32Array(imgData.data.buffer);

  const bgPacked = (255 << 24) | (22 << 16) | (13 << 8) | 9;
  buf32.fill(bgPacked);

  const clamped = Math.max(0, Math.min(1, progress));
  const { sx, sy, dx, dy, cx, cy, delay, packedColor } = buffers;

  for (let i = 0; i < n; i++) {
    const d = delay[i];
    const span = 1 - d;
    const rawU = clamped <= d ? 0 : span > 0 ? Math.min(1, (clamped - d) / span) : 1;

    const u =
      rawU < 0.5
        ? 4 * rawU * rawU * rawU
        : 1 - Math.pow(-2 * rawU + 2, 3) / 2;

    const inv = 1 - u;
    const px = Math.round(inv * inv * sx[i] + 2 * inv * u * cx[i] + u * u * dx[i]);
    const py = Math.round(inv * inv * sy[i] + 2 * inv * u * cy[i] + u * u * dy[i]);

    if (px >= 0 && px < width && py >= 0 && py < height) {
      const idx = py * width + px;
      const col = packedColor[i];
      buf32[idx] = col;

      if (u > 0.02 && u < 0.98 && px + 1 < width && buf32[idx + 1] === bgPacked) {
        buf32[idx + 1] = col;
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

function renderAnimatedFlightFrame(
  canvas: HTMLCanvasElement,
  result: CompletedRender,
  cache: AnimatedFlightCache,
  progress: number,
  style: FlightStyle,
  withIntroRamp: boolean
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const { width, height, sourceFrames } = result;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }

  const n = width * height;
  const fCount = cache.invMappings.length;
  const clamped = Math.max(0, Math.min(1, progress));
  const fPos = clamped * (fCount - 1);
  const k0 = Math.floor(fPos);
  const k1 = Math.min(fCount - 1, k0 + 1);
  const subU = fPos - k0;
  const smoothSubU =
    subU < 0.5 ? 2 * subU * subU : 1 - Math.pow(-2 * subU + 2, 2) / 2;

  // Initial flight intro over first 20% blends smoothly from Media A's raw pixel layout
  let morphFactor = 1;
  if (withIntroRamp && clamped < 0.2) {
    const r = clamped / 0.2;
    morphFactor = r < 0.5 ? 4 * r * r * r : 1 - Math.pow(-2 * r + 2, 3) / 2;
  }

  const inv0 = cache.invMappings[k0];
  const inv1 = cache.invMappings[k1];
  const src0 = sourceFrames[k0];
  const src1 = sourceFrames[k1];
  const packed0 = cache.packedSourceFrames[k0];
  const motionPhase = cache.motionPhase;

  const imgData = ctx.createImageData(width, height);
  const buf32 = new Uint32Array(imgData.data.buffer);
  const bgPacked = (255 << 24) | (22 << 16) | (13 << 8) | 9;
  if (morphFactor >= 0.98) {
    buf32.set(cache.packedOutputFrames[k0]);
  } else {
    buf32.fill(bgPacked);
  }

  const bendScale = style === 'direct' ? 0 : style === 'wave' ? 0.22 : 0.26;
  const blendColor = smoothSubU > 0.02 && k0 !== k1;
  const invColorU = 1 - smoothSubU;

  for (let s = 0; s < n; s++) {
    const d0 = inv0[s];
    const d1 = inv1[s];

    const x0 = d0 % width;
    const y0 = Math.floor(d0 / width);
    const x1 = d1 % width;
    const y1 = Math.floor(d1 / width);

    // Target position evolving between frame k0 and k1
    let tx = x0 + (x1 - x0) * smoothSubU;
    let ty = y0 + (y1 - y0) * smoothSubU;

    if (bendScale > 0 && d0 !== d1 && smoothSubU > 0.01 && smoothSubU < 0.99) {
      const vx = x1 - x0;
      const vy = y1 - y0;
      const dist = Math.hypot(vx, vy);
      if (dist > 1) {
        const arc = Math.sin(Math.PI * smoothSubU) * dist * bendScale * motionPhase[s];
        tx += (-vy / dist) * arc;
        ty += (vx / dist) * arc;
      }
    }

    let px: number;
    let py: number;
    if (morphFactor < 0.999) {
      const sx = s % width;
      const sy = Math.floor(s / width);
      const vx = tx - sx;
      const vy = ty - sy;
      const dist = Math.hypot(vx, vy);
      const invM = 1 - morphFactor;
      if (bendScale > 0 && dist > 1) {
        const cx = (sx + tx) * 0.5 + (-vy / dist) * dist * bendScale * motionPhase[s];
        const cy = (sy + ty) * 0.5 + (vx / dist) * dist * bendScale * motionPhase[s];
        px = Math.round(invM * invM * sx + 2 * invM * morphFactor * cx + morphFactor * morphFactor * tx);
        py = Math.round(invM * invM * sy + 2 * invM * morphFactor * cy + morphFactor * morphFactor * ty);
      } else {
        px = Math.round(sx + vx * morphFactor);
        py = Math.round(sy + vy * morphFactor);
      }
    } else {
      px = Math.round(tx);
      py = Math.round(ty);
    }

    if (px >= 0 && px < width && py >= 0 && py < height) {
      let col: number;
      if (!blendColor) {
        col = packed0[s];
      } else {
        const o = s * 4;
        const r = Math.round(src0[o] * invColorU + src1[o] * smoothSubU);
        const g = Math.round(src0[o + 1] * invColorU + src1[o + 1] * smoothSubU);
        const b = Math.round(src0[o + 2] * invColorU + src1[o + 2] * smoothSubU);
        col = (255 << 24) | (b << 16) | (g << 8) | r;
      }

      const idx = py * width + px;
      buf32[idx] = col;
      if ((morphFactor < 0.98 || d0 !== d1) && px + 1 < width && buf32[idx + 1] === bgPacked) {
        buf32[idx + 1] = col;
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

function drawRgbaToCanvas(
  canvas: HTMLCanvasElement | null,
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): void {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
}

export const OutputStage: React.FC<OutputStageProps> = ({
  sourceImage,
  targetImage,
  isProcessing,
  progress,
  progressStage,
  errorMessage,
  result,
  onManualDownload,
  onExportGif,
  isExportingGif,
  highFpsWarning,
  onRunBlend,
}) => {
  const [viewMode, setViewMode] = useState<OutputViewMode>('live');
  const [flightStyle, setFlightStyle] = useState<FlightStyle>('swirl');
  const [speedMultiplier, setSpeedMultiplier] = useState<number>(1);
  const [animProgress, setAnimProgress] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [isLooping, setIsLooping] = useState<boolean>(true);
  const [hasCompletedIntro, setHasCompletedIntro] = useState<boolean>(false);
  const [splitPercent, setSplitPercent] = useState<number>(50);

  const liveCanvasRef = useRef<HTMLCanvasElement>(null);
  const splitCanvasRef = useRef<HTMLCanvasElement>(null);
  const sideARef = useRef<HTMLCanvasElement>(null);
  const sideBRef = useRef<HTMLCanvasElement>(null);
  const sideOutRef = useRef<HTMLCanvasElement>(null);
  const lastRunIdRef = useRef<number>(-1);
  const animProgressRef = useRef<number>(0);
  const hasCompletedIntroRef = useRef<boolean>(false);

  const staticBuffers = useMemo(() => {
    if (!result || result.isAnimated) return null;
    return buildStaticFlightBuffers(result, flightStyle);
  }, [result, flightStyle]);

  const animCache = useMemo(() => {
    if (!result || !result.isAnimated) return null;
    return buildAnimatedFlightCache(result);
  }, [result]);

  useEffect(() => {
    if (!result) {
      lastRunIdRef.current = -1;
      setIsPlaying(false);
      animProgressRef.current = 0;
      hasCompletedIntroRef.current = false;
      setAnimProgress(0);
      setHasCompletedIntro(false);
      return;
    }
    if (result.id !== lastRunIdRef.current) {
      lastRunIdRef.current = result.id;
      setViewMode('live');
      animProgressRef.current = 0;
      hasCompletedIntroRef.current = false;
      setAnimProgress(0);
      setHasCompletedIntro(false);
      setIsLooping(result.isAnimated);
      setIsPlaying(true);
    }
  }, [result]);

  const activeFrameIdx = useMemo(() => {
    if (!result || !result.isAnimated) return 0;
    return Math.min(
      result.outputFrames.length - 1,
      Math.max(0, Math.round(animProgress * (result.outputFrames.length - 1)))
    );
  }, [result, animProgress]);

  // Render Live Transform canvas
  useEffect(() => {
    if (viewMode !== 'live' || !result || !liveCanvasRef.current) return;
    if (result.isAnimated && animCache) {
      renderAnimatedFlightFrame(
        liveCanvasRef.current,
        result,
        animCache,
        animProgress,
        flightStyle,
        !hasCompletedIntro
      );
    } else if (staticBuffers) {
      renderStaticFlightFrame(liveCanvasRef.current, result, staticBuffers, animProgress);
    }
  }, [viewMode, result, staticBuffers, animCache, animProgress, flightStyle, hasCompletedIntro]);

  // Render Animated Split Compare canvas
  useEffect(() => {
    if (viewMode !== 'split' || !result || !result.isAnimated || !splitCanvasRef.current) {
      return;
    }
    const canvas = splitCanvasRef.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const { width, height } = result;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    const tgt = result.targetFrames[activeFrameIdx];
    const out = result.outputFrames[activeFrameIdx];
    const splitX = Math.round((splitPercent / 100) * width);

    const imgData = ctx.createImageData(width, height);
    const dst = imgData.data;

    for (let y = 0; y < height; y++) {
      const rowOff = y * width * 4;
      for (let x = 0; x < width; x++) {
        const o = rowOff + x * 4;
        const src = x < splitX ? tgt : out;
        dst[o] = src[o];
        dst[o + 1] = src[o + 1];
        dst[o + 2] = src[o + 2];
        dst[o + 3] = 255;
      }
    }
    ctx.putImageData(imgData, 0, 0);

    // Draw crisp split divider
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(Math.max(0, Math.min(width - 1, splitX)), 0, Math.max(1, Math.round(width / 240)), height);
  }, [viewMode, result, activeFrameIdx, splitPercent]);

  // Render Animated Side-by-Side canvases
  useEffect(() => {
    if (viewMode !== 'side-by-side' || !result || !result.isAnimated) return;
    drawRgbaToCanvas(sideARef.current, result.sourceFrames[activeFrameIdx], result.width, result.height);
    drawRgbaToCanvas(sideBRef.current, result.targetFrames[activeFrameIdx], result.width, result.height);
    drawRgbaToCanvas(sideOutRef.current, result.outputFrames[activeFrameIdx], result.width, result.height);
  }, [viewMode, result, activeFrameIdx]);

  // Master playback timer (draws Live Transform directly at full frame rate & throttles UI scrubber)
  useEffect(() => {
    const canAnimateView =
      viewMode === 'live' ||
      (result?.isAnimated && (viewMode === 'split' || viewMode === 'side-by-side'));

    if (!isPlaying || !canAnimateView || !result) return;

    const baseDuration = result.isAnimated
      ? Math.max(400, result.totalDurationMs)
      : 2800;
    const totalDurationMs = baseDuration / speedMultiplier;
    let startProgress = animProgressRef.current >= 0.999 ? 0 : animProgressRef.current;
    let startTime = performance.now() - startProgress * totalDurationMs;
    let lastUiSync = 0;
    let rafId = 0;

    const tick = (now: number) => {
      const next = (now - startTime) / totalDurationMs;
      if (next < 1) {
        animProgressRef.current = next;
        if (viewMode === 'live' && liveCanvasRef.current) {
          if (result.isAnimated && animCache) {
            renderAnimatedFlightFrame(
              liveCanvasRef.current,
              result,
              animCache,
              next,
              flightStyle,
              !hasCompletedIntroRef.current
            );
          } else if (staticBuffers) {
            renderStaticFlightFrame(liveCanvasRef.current, result, staticBuffers, next);
          }
          liveCanvasRef.current.dataset.progress = String(Math.round(next * 100));
        }
        if (now - lastUiSync >= 40) {
          lastUiSync = now;
          setAnimProgress(next);
        }
        rafId = requestAnimationFrame(tick);
      } else if (isLooping && result.isAnimated) {
        hasCompletedIntroRef.current = true;
        setHasCompletedIntro(true);
        startProgress = 0;
        startTime = now;
        animProgressRef.current = 0;
        lastUiSync = now;
        setAnimProgress(0);
        rafId = requestAnimationFrame(tick);
      } else {
        animProgressRef.current = 1;
        setAnimProgress(1);
        setIsPlaying(false);
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, viewMode, result, speedMultiplier, isLooping, animCache, staticBuffers, flightStyle]);

  const handleReplay = () => {
    setViewMode('live');
    hasCompletedIntroRef.current = false;
    animProgressRef.current = 0;
    setHasCompletedIntro(false);
    setAnimProgress(0);
    setIsPlaying(true);
  };

  const handleTogglePlay = () => {
    if (animProgressRef.current >= 0.999) {
      animProgressRef.current = 0;
      setAnimProgress(0);
      setIsPlaying(true);
    } else {
      setIsPlaying((prev) => !prev);
    }
  };

  const saveButtonLabel =
    result?.outputKind === 'video'
      ? 'Save Video'
      : result?.outputKind === 'gif'
      ? 'Save GIF'
      : 'Save PNG';

  return (
    <section
      id="output-stage"
      aria-label="Bit-Blend Output Stage"
      className="rounded-xl border border-slate-800 bg-[#111827] p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div>
          <h2 className="font-display text-lg font-semibold text-slate-50 tracking-tight">
            Live Pixel Transformation
          </h2>
          <p className="mt-0.5 text-sm text-slate-400">
            Watch pixels rearrange in real time as frames of Media A and Media B evolve
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div
            role="group"
            aria-label="Output view mode"
            className="flex flex-wrap items-center gap-1 rounded-lg bg-[#0B1120] p-1 border border-slate-800"
          >
            {(
              [
                { id: 'live', label: 'Live Transform' },
                { id: 'result', label: 'Final Result' },
                { id: 'split', label: 'Split Compare' },
                { id: 'side-by-side', label: 'Side by Side' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                aria-pressed={viewMode === tab.id}
                onClick={() => setViewMode(tab.id)}
                disabled={!result}
                className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 ${
                  viewMode === tab.id
                    ? 'bg-slate-800 text-white border border-slate-700'
                    : 'border border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {result && (
            <>
              <button
                type="button"
                onClick={onManualDownload}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-100 hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-sky-500"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{saveButtonLabel}</span>
              </button>

              {result.outputKind === 'video' && onExportGif && (
                <button
                  type="button"
                  onClick={onExportGif}
                  disabled={isExportingGif}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-sky-500"
                >
                  <Download className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                  <span>{isExportingGif ? 'Encoding GIF...' : 'Save as GIF'}</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>

      <div className="mt-5">
        {errorMessage && (
          <div
            role="alert"
            className="mb-4 rounded-lg border border-red-900/70 bg-red-950/50 px-4 py-3 text-sm text-red-200"
          >
            {errorMessage}
          </div>
        )}

        {isProcessing ? (
          <div
            data-testid="output-loading"
            className="flex h-[420px] flex-col items-center justify-center rounded-lg border border-slate-800 bg-[#0B1120] px-6 text-center"
          >
            <div className="w-full max-w-md">
              <div className="flex items-center justify-between text-xs font-medium text-slate-200">
                <span className="truncate pr-3">
                  {progressStage || 'Solving optimal pixel arrangement...'}
                </span>
                <span className="font-mono tabular-nums text-sky-400 shrink-0">
                  {Math.round(progress * 100)}%
                </span>
              </div>
              <div className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-slate-800">
                <div
                  className="h-full bg-sky-500 transition-all duration-150"
                  style={{ width: `${Math.max(6, Math.round(progress * 100))}%` }}
                />
              </div>
              <p className="mt-3 text-xs text-slate-400">
                Processing perceptual CIELAB pixel transport locally in your browser
              </p>
              {highFpsWarning && (
                <div
                  role="status"
                  data-testid="high-fps-warning"
                  className="mt-4 flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-950/40 px-3.5 py-2.5 text-left text-xs text-amber-200"
                >
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" aria-hidden="true" />
                  <span>
                    30 fps mode active — blending and encoding every frame locally will take a bit of time.
                  </span>
                </div>
              )}
            </div>
          </div>
        ) : !result ? (
          <div
            data-testid="output-empty"
            className="flex h-[420px] flex-col items-center justify-center rounded-lg border border-dashed border-slate-800 bg-[#0B1120] px-6 text-center"
          >
            <p className="font-display text-base font-semibold text-slate-100">
              {sourceImage && targetImage
                ? 'Both inputs loaded — ready to blend'
                : 'Upload Media A and Media B to begin'}
            </p>
            <p className="mt-1.5 max-w-md text-sm text-slate-400">
              {sourceImage && targetImage
                ? 'Click Blend Pixels to compute the pixel mapping and launch live animated playback.'
                : 'Drop images, animated GIFs, or videos into Media A and Media B above.'}
            </p>
            <button
              type="button"
              onClick={onRunBlend}
              disabled={!sourceImage || !targetImage}
              className="mt-5 rounded-lg bg-sky-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-sky-500 transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
            >
              Blend Pixels
            </button>
          </div>
        ) : (
          <div>
            {viewMode === 'live' && (
              <div className="space-y-4">
                <div className="flex min-h-[420px] max-h-[580px] w-full items-center justify-center overflow-hidden rounded-lg border border-slate-800 bg-[#090D16] p-4">
                  <canvas
                    ref={liveCanvasRef}
                    data-testid="live-anim-canvas"
                    data-playing={isPlaying ? 'true' : 'false'}
                    data-progress={Math.round(animProgress * 100)}
                    data-animated={result.isAnimated ? 'true' : 'false'}
                    className="h-[440px] max-h-[540px] w-auto max-w-full rounded object-contain"
                  />
                </div>

                {/* Interactive Playback & Timeline Controls */}
                <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-slate-800 bg-[#0B1120] px-4 py-3">
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={handleTogglePlay}
                      className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-500 transition-colors cursor-pointer"
                    >
                      {isPlaying ? (
                        <>
                          <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Pause</span>
                        </>
                      ) : (
                        <>
                          <Play className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{animProgress >= 0.999 ? 'Play Again' : 'Play'}</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={handleReplay}
                      className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Restart</span>
                    </button>

                    {result.isAnimated && (
                      <button
                        type="button"
                        aria-pressed={isLooping}
                        onClick={() => setIsLooping((v) => !v)}
                        title="Toggle continuous loop"
                        className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                          isLooping
                            ? 'border-sky-500/40 bg-sky-950/50 text-sky-300'
                            : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        <Repeat className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Loop</span>
                      </button>
                    )}
                  </div>

                  <div className="flex flex-1 min-w-[200px] items-center gap-3 text-xs text-slate-400">
                    <span className="font-medium text-slate-300 whitespace-nowrap">
                      {result.isAnimated ? 'Start' : 'Media A'}
                    </span>
                    <label htmlFor="flight-scrubber" className="sr-only">
                      Transformation timeline
                    </label>
                    <input
                      id="flight-scrubber"
                      type="range"
                      min={0}
                      max={1000}
                      value={Math.round(animProgress * 1000)}
                      onChange={(e) => {
                        const val = Number(e.target.value) / 1000;
                        setIsPlaying(false);
                        animProgressRef.current = val;
                        setAnimProgress(val);
                      }}
                      className="w-full accent-sky-500 cursor-pointer"
                    />
                    <span className="font-medium text-slate-300 whitespace-nowrap">
                      {result.isAnimated ? `F${activeFrameIdx + 1}/${result.outputFrames.length}` : 'Media B'}
                    </span>
                    <span className="w-11 text-right font-mono tabular-nums font-medium text-slate-100">
                      {Math.round(animProgress * 100)}%
                    </span>
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    <div className="flex items-center gap-1.5">
                      <label
                        htmlFor="flight-style"
                        className="text-xs font-medium text-slate-400 whitespace-nowrap"
                      >
                        Motion
                      </label>
                      <select
                        id="flight-style"
                        value={flightStyle}
                        onChange={(e) => {
                          setFlightStyle(e.target.value as FlightStyle);
                          setHasCompletedIntro(false);
                          setAnimProgress(0);
                          setIsPlaying(true);
                        }}
                        className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs font-medium text-slate-100 cursor-pointer"
                      >
                        <option value="swirl">Swirl Currents</option>
                        <option value="wave">Wave Sweep</option>
                        <option value="direct">Direct Vector</option>
                      </select>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <label
                        htmlFor="flight-speed"
                        className="text-xs font-medium text-slate-400 whitespace-nowrap"
                      >
                        Speed
                      </label>
                      <select
                        id="flight-speed"
                        value={speedMultiplier}
                        onChange={(e) => setSpeedMultiplier(Number(e.target.value))}
                        className="rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-xs font-medium font-mono tabular-nums text-slate-100 cursor-pointer"
                      >
                        <option value={0.5}>0.5×</option>
                        <option value={1}>1×</option>
                        <option value={2}>2×</option>
                      </select>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {viewMode === 'result' && (
              <div className="flex min-h-[420px] max-h-[580px] w-full items-center justify-center overflow-hidden rounded-lg border border-slate-800 checkerboard-dark p-4">
                {result.outputKind === 'video' ? (
                  <video
                    src={result.outputUrl}
                    data-testid="output-result-video"
                    controls
                    autoPlay
                    loop
                    muted
                    playsInline
                    className="h-[440px] max-h-[540px] w-auto max-w-full rounded object-contain bg-black"
                  />
                ) : (
                  <img
                    src={result.outputUrl}
                    alt={
                      result.outputKind === 'gif'
                        ? 'Bit-Blend animated GIF output'
                        : 'Bit-Blend rearranged pixel output'
                    }
                    data-testid="output-result-image"
                    referrerPolicy="no-referrer"
                    className="h-[440px] max-h-[540px] w-auto max-w-full rounded object-contain"
                  />
                )}
              </div>
            )}

            {viewMode === 'split' && (
              <div className="space-y-3">
                <div className="relative flex min-h-[420px] max-h-[580px] w-full items-center justify-center overflow-hidden rounded-lg border border-slate-800 bg-[#090D16] select-none p-4">
                  {result.isAnimated ? (
                    <canvas
                      ref={splitCanvasRef}
                      data-testid="split-anim-canvas"
                      className="block h-[420px] sm:h-[440px] max-h-[540px] w-auto max-w-full rounded object-contain"
                    />
                  ) : (
                    <div className="relative inline-block">
                      <img
                        src={result.outputUrl}
                        alt="Bit-Blend rearranged output"
                        referrerPolicy="no-referrer"
                        className="block h-[420px] sm:h-[440px] max-h-[540px] w-auto max-w-full rounded object-contain"
                      />
                      <div
                        className="absolute inset-0 overflow-hidden rounded"
                        style={{ clipPath: `inset(0 ${100 - splitPercent}% 0 0)` }}
                      >
                        <img
                          src={result.targetPosterUrl}
                          alt="Target reference Media B"
                          referrerPolicy="no-referrer"
                          className="block h-full w-full object-fill"
                        />
                      </div>
                      <div
                        className="pointer-events-none absolute inset-y-0 w-0.5 bg-white shadow"
                        style={{ left: `${splitPercent}%` }}
                      />
                    </div>
                  )}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-4 text-xs text-slate-400">
                  <span>Left: Target ({result.targetName})</span>
                  <div className="flex items-center gap-2 flex-1 min-w-[160px] max-w-xs">
                    <SlidersHorizontal className="h-3.5 w-3.5 text-slate-400 shrink-0" aria-hidden="true" />
                    <label htmlFor="split-slider" className="sr-only">
                      Comparison split position
                    </label>
                    <input
                      id="split-slider"
                      type="range"
                      min={0}
                      max={100}
                      value={splitPercent}
                      onChange={(e) => setSplitPercent(Number(e.target.value))}
                      className="w-full accent-sky-500 cursor-pointer"
                    />
                  </div>
                  <span>Right: Bit-Blend Output</span>
                </div>
              </div>
            )}

            {viewMode === 'side-by-side' && (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                <figure className="rounded-lg border border-slate-800 bg-[#0B1120] p-3">
                  {result.isAnimated ? (
                    <canvas
                      ref={sideARef}
                      className="h-56 w-full object-contain rounded"
                    />
                  ) : (
                    <img
                      src={result.sourcePosterUrl}
                      alt="Media A source pixels"
                      referrerPolicy="no-referrer"
                      className="h-56 w-full object-contain rounded"
                    />
                  )}
                  <figcaption className="mt-2 text-center text-xs font-medium text-slate-300">
                    1. Media A ({result.sourceName})
                  </figcaption>
                </figure>
                <figure className="rounded-lg border border-slate-800 bg-[#0B1120] p-3">
                  {result.isAnimated ? (
                    <canvas
                      ref={sideBRef}
                      className="h-56 w-full object-contain rounded"
                    />
                  ) : (
                    <img
                      src={result.targetPosterUrl}
                      alt="Media B target layout"
                      referrerPolicy="no-referrer"
                      className="h-56 w-full object-contain rounded"
                    />
                  )}
                  <figcaption className="mt-2 text-center text-xs font-medium text-slate-300">
                    2. Media B ({result.targetName})
                  </figcaption>
                </figure>
                <figure className="rounded-lg border border-sky-500/40 bg-sky-950/20 p-3">
                  {result.isAnimated ? (
                    <canvas
                      ref={sideOutRef}
                      className="h-56 w-full object-contain rounded"
                    />
                  ) : (
                    <img
                      src={result.outputUrl}
                      alt="Bit-Blend rearranged output"
                      referrerPolicy="no-referrer"
                      className="h-56 w-full object-contain rounded"
                    />
                  )}
                  <figcaption className="mt-2 text-center text-xs font-semibold text-sky-400">
                    3. Bit-Blend Output
                  </figcaption>
                </figure>
              </div>
            )}

            {/* Clean Unboxed Stats & Download Confirmation Row */}
            <div className="mt-4 flex flex-wrap items-center justify-between gap-4 border-t border-slate-800 pt-4 text-xs text-slate-400">
              <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums">
                <span className="font-medium text-slate-100">
                  {result.stats.width} × {result.stats.height}
                </span>
                {result.isAnimated && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-sky-300">
                      {result.outputFrames.length} frames ({(result.totalDurationMs / 1000).toFixed(1)}s)
                    </span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span>{result.stats.pixelCount.toLocaleString()} px/frame conserved (100%)</span>
                {result.stats.lapBatchesSolved > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{result.stats.lapBatchesSolved.toLocaleString()} LAP batches</span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span>{result.stats.avgTravelPercent.toFixed(1)}% avg travel</span>
                <span aria-hidden="true">·</span>
                <span>{result.stats.matchPercent.toFixed(1)}% match</span>
                <span aria-hidden="true">·</span>
                <span>{result.stats.durationMs} ms</span>
              </div>

              <div className="flex items-center gap-1.5 text-emerald-400 font-medium">
                <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>
                  {result.autoSaved
                    ? `Auto-saved ${result.savedFilename}`
                    : `Ready: ${result.savedFilename}`}
                </span>
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};

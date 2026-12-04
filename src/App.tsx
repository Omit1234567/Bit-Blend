import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeftRight, ArrowRight, Shuffle, X } from 'lucide-react';
import { TopBar } from './components/TopBar';
import { ImageSlotCard, type LoadedMediaMeta } from './components/ImageSlotCard';
import { OutputStage, type CompletedRender } from './components/OutputStage';
import { HowItWorksSection } from './components/HowItWorksSection';
import {
  computeWorkingDimensions,
  rearrangePixels,
  type RearrangeMode,
  type RearrangeStats,
} from './lib/pixelRearranger';
import {
  computeAnimatedTimeline,
  decodeGifFrames,
  encodeAnimatedGif,
  exportFramesToVideo,
  extractVideoFrames,
  formatDuration,
  isGifBytes,
  LONG_DURATION_THRESHOLD_SECONDS,
  resizeRgbaBuffer,
  sampleGifFrameAtTime,
  shouldWarnLongDuration,
  type DecodedGifResult,
} from './lib/mediaProcessor';
import type {
  SequenceWorkerRequest,
  SingleWorkerRequest,
  WorkerDoneMessage,
  WorkerErrorMessage,
  WorkerProgressMessage,
} from './workers/rearrangeWorker';

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode image file.'));
    img.src = src;
  });
}

function loadVideoMetadata(
  src: string
): Promise<{ width: number; height: number; durationSec: number }> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    const cleanup = () => {
      video.removeEventListener('loadedmetadata', onMeta);
      video.removeEventListener('error', onErr);
      video.removeAttribute('src');
      video.load();
    };
    const onMeta = () => {
      const width = video.videoWidth || 320;
      const height = video.videoHeight || 240;
      const durationSec = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 1;
      cleanup();
      resolve({ width, height, durationSec });
    };
    const onErr = () => {
      cleanup();
      reject(new Error('Failed to read video metadata. Try MP4 or WebM format.'));
    };
    video.addEventListener('loadedmetadata', onMeta);
    video.addEventListener('error', onErr);
    video.src = src;
  });
}

async function inspectMediaFile(file: File, url: string): Promise<LoadedMediaMeta> {
  if (file.type.startsWith('video/')) {
    const meta = await loadVideoMetadata(url);
    return {
      url,
      name: file.name,
      kind: 'video',
      width: meta.width,
      height: meta.height,
      durationSec: meta.durationSec,
    };
  }

  const headBytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (file.type === 'image/gif' || isGifBytes(headBytes)) {
    try {
      const fullBytes = new Uint8Array(await file.arrayBuffer());
      const decoded = decodeGifFrames(fullBytes);
      if (decoded.isAnimated) {
        return {
          url,
          name: file.name,
          kind: 'gif',
          width: decoded.width,
          height: decoded.height,
          durationSec: decoded.totalDurationMs / 1000,
          gifDecoded: decoded,
        };
      }
    } catch {
      // Fallback to single static image if malformed GIF
    }
  }

  const img = await loadImageElement(url);
  return {
    url,
    name: file.name,
    kind: 'image',
    width: img.naturalWidth,
    height: img.naturalHeight,
  };
}

function sampleImageToRgba(
  img: HTMLImageElement,
  width: number,
  height: number
): Uint8ClampedArray {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize 2D canvas context.');
  }
  ctx.drawImage(img, 0, 0, width, height);
  return ctx.getImageData(0, 0, width, height).data;
}

function rgbaToPngDataUrl(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): string {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize output canvas context.');
  }
  const imgData = new ImageData(new Uint8ClampedArray(rgba), width, height);
  ctx.putImageData(imgData, 0, 0);
  return canvas.toDataURL('image/png');
}

function sanitizeSlug(name: string): string {
  const base = name.replace(/\.[^.]+$/, '').toLowerCase();
  const clean = base.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return clean || 'media';
}

function triggerBrowserDownload(url: string, filename: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

function sampleDecodedGifFrames(
  gif: DecodedGifResult,
  timestampsMs: number[],
  width: number,
  height: number
): Uint8ClampedArray[] {
  const resizedCache = new Map<object, Uint8ClampedArray>();
  return timestampsMs.map((t) => {
    const frame = sampleGifFrameAtTime(gif, t);
    let cached = resizedCache.get(frame);
    if (!cached) {
      cached = resizeRgbaBuffer(frame.rgba, gif.width, gif.height, width, height);
      resizedCache.set(frame, cached);
    }
    return cached.slice();
  });
}

export default function App() {
  const [sourceImage, setSourceImage] = useState<LoadedMediaMeta | null>(null);
  const [targetImage, setTargetImage] = useState<LoadedMediaMeta | null>(null);

  const [mode, setMode] = useState<RearrangeMode>('hybrid-morph');
  const [morphStrength, setMorphStrength] = useState<number>(0.6);
  const [maxEdge, setMaxEdge] = useState<number>(480);
  const [targetFps, setTargetFps] = useState<number>(12);
  const [autoDownload, setAutoDownload] = useState<boolean>(true);
  const userPickedResRef = useRef<boolean>(false);

  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [isExportingGif, setIsExportingGif] = useState<boolean>(false);
  const [progress, setProgress] = useState<number>(0);
  const [progressStage, setProgressStage] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [result, setResult] = useState<CompletedRender | null>(null);
  const [showFirstMediaWarning, setShowFirstMediaWarning] = useState<boolean>(false);
  const [postBlend30FpsNotice, setPostBlend30FpsNotice] = useState<boolean>(false);

  const workerRef = useRef<Worker | null>(null);
  const jobIdRef = useRef<number>(0);
  const hasAddedFirstMediaRef = useRef<boolean>(false);
  const sourceObjectUrlRef = useRef<string | null>(null);
  const targetObjectUrlRef = useRef<string | null>(null);
  const resultObjectUrlsRef = useRef<string[]>([]);

  const revokeResultUrls = () => {
    for (const u of resultObjectUrlsRef.current) {
      if (u.startsWith('blob:')) {
        URL.revokeObjectURL(u);
      }
    }
    resultObjectUrlsRef.current = [];
  };

  useEffect(() => {
    return () => {
      if (workerRef.current) {
        workerRef.current.terminate();
        workerRef.current = null;
      }
      if (sourceObjectUrlRef.current) {
        URL.revokeObjectURL(sourceObjectUrlRef.current);
      }
      if (targetObjectUrlRef.current) {
        URL.revokeObjectURL(targetObjectUrlRef.current);
      }
      revokeResultUrls();
    };
  }, []);

  const hasAnimatedMedia =
    sourceImage?.kind === 'video' ||
    sourceImage?.kind === 'gif' ||
    targetImage?.kind === 'video' ||
    targetImage?.kind === 'gif';

  useEffect(() => {
    if (userPickedResRef.current) return;
    setMaxEdge(hasAnimatedMedia ? 240 : 480);
  }, [hasAnimatedMedia]);

  const handleSelectSourceFile = async (file: File) => {
    const url = URL.createObjectURL(file);
    try {
      const meta = await inspectMediaFile(file, url);
      if (sourceObjectUrlRef.current) {
        URL.revokeObjectURL(sourceObjectUrlRef.current);
      }
      sourceObjectUrlRef.current = url;
      setSourceImage(meta);
      setErrorMessage(null);
      if (!hasAddedFirstMediaRef.current) {
        hasAddedFirstMediaRef.current = true;
        setShowFirstMediaWarning(true);
      }
    } catch (err) {
      URL.revokeObjectURL(url);
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to read the selected Media A file.'
      );
    }
  };

  const handleSelectTargetFile = async (file: File) => {
    const url = URL.createObjectURL(file);
    try {
      const meta = await inspectMediaFile(file, url);
      if (targetObjectUrlRef.current) {
        URL.revokeObjectURL(targetObjectUrlRef.current);
      }
      targetObjectUrlRef.current = url;
      setTargetImage(meta);
      setErrorMessage(null);
      if (!hasAddedFirstMediaRef.current) {
        hasAddedFirstMediaRef.current = true;
        setShowFirstMediaWarning(true);
      }
    } catch (err) {
      URL.revokeObjectURL(url);
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to read the selected Media B file.'
      );
    }
  };

  const handleClearSource = () => {
    if (sourceObjectUrlRef.current) {
      URL.revokeObjectURL(sourceObjectUrlRef.current);
      sourceObjectUrlRef.current = null;
    }
    setSourceImage(null);
  };

  const handleClearTarget = () => {
    if (targetObjectUrlRef.current) {
      URL.revokeObjectURL(targetObjectUrlRef.current);
      targetObjectUrlRef.current = null;
    }
    setTargetImage(null);
  };

  const handleSwapImages = () => {
    if (!sourceImage && !targetImage) return;
    const prevSrcUrl = sourceObjectUrlRef.current;
    sourceObjectUrlRef.current = targetObjectUrlRef.current;
    targetObjectUrlRef.current = prevSrcUrl;

    const prevSrc = sourceImage;
    setSourceImage(targetImage);
    setTargetImage(prevSrc);
    setErrorMessage(null);
  };

  const handleResetWorkspace = () => {
    handleClearSource();
    handleClearTarget();
    revokeResultUrls();
    userPickedResRef.current = false;
    hasAddedFirstMediaRef.current = false;
    setShowFirstMediaWarning(false);
    setPostBlend30FpsNotice(false);
    setResult(null);
    setErrorMessage(null);
    setIsProcessing(false);
    setProgress(0);
    setProgressStage('');
  };

  const handleRunBlend = async () => {
    if (!sourceImage || !targetImage || isProcessing) return;

    setPostBlend30FpsNotice(hasAnimatedMedia && targetFps >= 30);
    setIsProcessing(true);
    setProgress(0.03);
    setProgressStage('Analyzing media streams and canvas grid');
    setErrorMessage(null);
    document.getElementById('output-stage')?.scrollIntoView({ behavior: 'smooth', block: 'center' });

    try {
      const dims = computeWorkingDimensions(targetImage.width, targetImage.height, maxEdge);
      const timeline = computeAnimatedTimeline({
        kindA: sourceImage.kind,
        durationSecA: sourceImage.durationSec ?? 0,
        kindB: targetImage.kind,
        durationSecB: targetImage.durationSec ?? 0,
        targetFps,
        maxFrames: targetFps >= 30 ? 300 : 240,
      });

      const extractMediaFrames = async (
        media: LoadedMediaMeta,
        timestampsMs: number[],
        label: string,
        progStart: number,
        progSpan: number
      ): Promise<Uint8ClampedArray[]> => {
        if (media.kind === 'video') {
          setProgressStage(`Extracting frames from ${label}`);
          return extractVideoFrames(media.url, dims.width, dims.height, timestampsMs, (f) => {
            setProgress(progStart + f * progSpan);
          });
        }
        if (media.kind === 'gif' && media.gifDecoded) {
          setProgressStage(`Decoding animated GIF frames (${label})`);
          const frames = sampleDecodedGifFrames(
            media.gifDecoded,
            timestampsMs,
            dims.width,
            dims.height
          );
          setProgress(progStart + progSpan);
          return frames;
        }
        const el = await loadImageElement(media.url);
        const rgba = sampleImageToRgba(el, dims.width, dims.height);
        setProgress(progStart + progSpan);
        return timestampsMs.map(() => rgba.slice());
      };

      const sourceFrames = await extractMediaFrames(
        sourceImage,
        timeline.timestampsAMs,
        'Media A',
        0.04,
        0.14
      );
      const targetFrames = await extractMediaFrames(
        targetImage,
        timeline.timestampsBMs,
        'Media B',
        0.18,
        0.14
      );

      const sourceFramesDisplay = sourceFrames.map((f) => f.slice());
      const targetFramesDisplay = targetFrames.map((f) => f.slice());
      const sourcePosterUrl = rgbaToPngDataUrl(sourceFramesDisplay[0], dims.width, dims.height);
      const targetPosterUrl = rgbaToPngDataUrl(targetFramesDisplay[0], dims.width, dims.height);

      const sourceLabel = sourceImage.name;
      const targetLabel = targetImage.name;
      const slugBase = `bit-blend-${sanitizeSlug(sourceLabel)}-to-${sanitizeSlug(targetLabel)}`;
      const hasVideoInput = sourceImage.kind === 'video' || targetImage.kind === 'video';
      const wantsGifDirect = timeline.isAnimated && !hasVideoInput;

      const finalizeOutput = async (
        outputFrames: Uint8ClampedArray[],
        mappings: Uint32Array[],
        stats: RearrangeStats,
        runId: number,
        gifBytes?: Uint8Array
      ) => {
        revokeResultUrls();

        let outputKind: CompletedRender['outputKind'] = 'png';
        let outputUrl = '';
        let gifUrl: string | undefined;
        let savedFilename = `${slugBase}.png`;
        const gifFilename = `${slugBase}.gif`;

        if (!timeline.isAnimated) {
          outputKind = 'png';
          outputUrl = rgbaToPngDataUrl(outputFrames[0], dims.width, dims.height);
          savedFilename = `${slugBase}.png`;
        } else if (wantsGifDirect && gifBytes) {
          outputKind = 'gif';
          const blob = new Blob([gifBytes.slice().buffer], { type: 'image/gif' });
          outputUrl = URL.createObjectURL(blob);
          gifUrl = outputUrl;
          resultObjectUrlsRef.current.push(outputUrl);
          savedFilename = gifFilename;
        } else {
          // Video output via MediaRecorder (fallback to animated GIF if MediaRecorder unavailable)
          setProgressStage('Encoding output video stream');
          try {
            const videoRes = await exportFramesToVideo(
              outputFrames,
              timeline.frameDelaysMs,
              dims.width,
              dims.height,
              (f) => setProgress(0.88 + f * 0.11),
              targetFps
            );
            outputKind = 'video';
            outputUrl = URL.createObjectURL(videoRes.blob);
            resultObjectUrlsRef.current.push(outputUrl);
            savedFilename = `${slugBase}.${videoRes.extension}`;
          } catch {
            const fallbackGif = encodeAnimatedGif(
              outputFrames.map((rgba, idx) => ({
                rgba,
                delayMs: timeline.frameDelaysMs[idx] ?? 80,
              })),
              dims.width,
              dims.height
            );
            const blob = new Blob([fallbackGif.slice().buffer], { type: 'image/gif' });
            outputKind = 'gif';
            outputUrl = URL.createObjectURL(blob);
            gifUrl = outputUrl;
            resultObjectUrlsRef.current.push(outputUrl);
            savedFilename = gifFilename;
          }
        }

        if (autoDownload) {
          triggerBrowserDownload(outputUrl, savedFilename);
        }

        setResult({
          id: runId,
          isAnimated: timeline.isAnimated,
          outputKind,
          outputUrl,
          gifUrl,
          sourceFrames: sourceFramesDisplay,
          targetFrames: targetFramesDisplay,
          outputFrames,
          mappings,
          frameDelaysMs: timeline.frameDelaysMs,
          totalDurationMs: timeline.totalDurationMs,
          sourcePosterUrl,
          targetPosterUrl,
          sourceName: sourceLabel,
          targetName: targetLabel,
          width: dims.width,
          height: dims.height,
          stats,
          savedFilename,
          gifFilename,
          autoSaved: autoDownload,
        });
        setIsProcessing(false);
        setProgress(1);
        setProgressStage('Complete');
      };

      const currentJobId = ++jobIdRef.current;

      const runSynchronousFallback = async () => {
        const outputFrames: Uint8ClampedArray[] = [];
        const mappings: Uint32Array[] = [];
        let prevMap: Uint32Array | undefined;
        let lastStats!: RearrangeStats;

        for (let i = 0; i < sourceFrames.length; i++) {
          const res = rearrangePixels(
            sourceFramesDisplay[i],
            targetFramesDisplay[i],
            dims.width,
            dims.height,
            {
              mode,
              morphStrength,
              seed: 515099 + i * 17,
              initialMapping: prevMap,
              warmRefineScale: i === 0 ? 1 : 0.45,
            }
          );
          prevMap = res.mapping.slice();
          outputFrames.push(res.outputData);
          mappings.push(res.mapping);
          lastStats = res.stats;
        }

        const gifBytes = wantsGifDirect
          ? encodeAnimatedGif(
              outputFrames.map((rgba, idx) => ({
                rgba,
                delayMs: timeline.frameDelaysMs[idx] ?? 80,
              })),
              dims.width,
              dims.height
            )
          : undefined;

        await finalizeOutput(outputFrames, mappings, lastStats, currentJobId, gifBytes);
      };

      if (typeof Worker !== 'undefined') {
        if (!workerRef.current) {
          workerRef.current = new Worker(
            new URL('./workers/rearrangeWorker.ts', import.meta.url),
            { type: 'module' }
          );
        }

        const worker = workerRef.current;

        const onMessage = async (
          ev: MessageEvent<WorkerProgressMessage | WorkerDoneMessage | WorkerErrorMessage>
        ) => {
          const msg = ev.data;
          if (msg.id !== currentJobId) return;

          if (msg.type === 'progress') {
            const mapped = timeline.isAnimated ? 0.32 + msg.progress * 0.56 : 0.32 + msg.progress * 0.66;
            setProgress(mapped);
            setProgressStage(msg.stage);
          } else if (msg.type === 'done') {
            worker.removeEventListener('message', onMessage);
            worker.removeEventListener('error', onWorkerErr);

            const outputFrames = msg.outputBuffers.map((b) => new Uint8ClampedArray(b));
            const mappings = msg.mappingBuffers.map((b) => new Uint32Array(b));
            const gifBytes = msg.gifBuffer ? new Uint8Array(msg.gifBuffer) : undefined;
            await finalizeOutput(outputFrames, mappings, msg.stats, currentJobId, gifBytes);
          } else if (msg.type === 'error') {
            worker.removeEventListener('message', onMessage);
            worker.removeEventListener('error', onWorkerErr);
            setErrorMessage(msg.message);
            setIsProcessing(false);
          }
        };

        const onWorkerErr = () => {
          worker.removeEventListener('message', onMessage);
          worker.removeEventListener('error', onWorkerErr);
          void runSynchronousFallback();
        };

        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', onWorkerErr);

        if (!timeline.isAnimated) {
          const srcBuf = sourceFrames[0].buffer as ArrayBuffer;
          const tgtBuf = targetFrames[0].buffer as ArrayBuffer;

          const req: SingleWorkerRequest = {
            type: 'single',
            id: currentJobId,
            sourceBuffer: srcBuf,
            targetBuffer: tgtBuf,
            width: dims.width,
            height: dims.height,
            options: { mode, morphStrength },
          };
          worker.postMessage(req, [srcBuf, tgtBuf]);
        } else {
          const srcBufs = sourceFrames.map((f) => f.buffer as ArrayBuffer);
          const tgtBufs = targetFrames.map((f) => f.buffer as ArrayBuffer);

          const req: SequenceWorkerRequest = {
            type: 'sequence',
            id: currentJobId,
            sourceBuffers: srcBufs,
            targetBuffers: tgtBufs,
            frameDelaysMs: timeline.frameDelaysMs,
            width: dims.width,
            height: dims.height,
            encodeGif: wantsGifDirect,
            options: { mode, morphStrength },
          };
          worker.postMessage(req, [...srcBufs, ...tgtBufs]);
        }
      } else {
        await runSynchronousFallback();
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not process media.');
      setIsProcessing(false);
    }
  };

  const handleManualDownload = () => {
    if (!result) return;
    triggerBrowserDownload(result.outputUrl, result.savedFilename);
  };

  const handleExportGif = async () => {
    if (!result || isExportingGif) return;
    if (result.gifUrl) {
      triggerBrowserDownload(result.gifUrl, result.gifFilename ?? `${result.savedFilename}.gif`);
      return;
    }
    setIsExportingGif(true);
    try {
      const bytes = encodeAnimatedGif(
        result.outputFrames.map((rgba, idx) => ({
          rgba,
          delayMs: result.frameDelaysMs[idx] ?? 80,
        })),
        result.width,
        result.height
      );
      const blob = new Blob([bytes.slice().buffer], { type: 'image/gif' });
      const url = URL.createObjectURL(blob);
      resultObjectUrlsRef.current.push(url);
      setResult((prev) => (prev ? { ...prev, gifUrl: url } : prev));
      triggerBrowserDownload(url, result.gifFilename ?? 'bit-blend-output.gif');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to encode GIF.');
    } finally {
      setIsExportingGif(false);
    }
  };

  const hasAnyContent = Boolean(sourceImage || targetImage || result);
  const longVideoWarning = shouldWarnLongDuration(
    sourceImage?.durationSec,
    targetImage?.durationSec
  );

  return (
    <div className="min-h-screen bg-[#090D16] text-slate-100">
      <TopBar hasContent={hasAnyContent} onResetWorkspace={handleResetWorkspace} />

      <main className="mx-auto max-w-[1280px] px-6 py-10 space-y-8">
        {/* Studio Intro */}
        <section id="workspace" className="max-w-3xl">
          <h1 className="font-display text-3xl sm:text-4xl font-bold tracking-tight text-slate-50 text-balance">
            Rearrange every pixel from Media A into Media B
          </h1>
          <p className="mt-3 text-base italic leading-relaxed text-slate-400">
            Upload images, animated GIFs, or videos below. Bit-Blend rearranges pixels locally in your browser, animates pixels as frames evolve, and exports PNG, moving GIF, or WebM video automatically.
          </p>
        </section>

        {/* Source & Target Upload Pair */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 items-stretch">
          <ImageSlotCard
            role="source"
            title="1. Media A — Source Pixels"
            subtitle="Every pixel in this image, GIF, or video moves"
            image={sourceImage}
            onSelectFile={handleSelectSourceFile}
            onClear={handleClearSource}
            onInvalidFile={setErrorMessage}
          />

          <ImageSlotCard
            role="target"
            title="2. Media B — Target Layout"
            subtitle="Target layout pixels rearrange toward"
            image={targetImage}
            onSelectFile={handleSelectTargetFile}
            onClear={handleClearTarget}
            onInvalidFile={setErrorMessage}
          />
        </div>

        {showFirstMediaWarning && (
          <div
            role="status"
            data-testid="first-media-warning"
            className="flex items-start justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-950/35 px-4 py-3 text-xs text-amber-200"
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" aria-hidden="true" />
              <span className="italic">
                Heads up: Strict 1-to-1 pixel rearrangement keeps only the exact colors from Media A without generating new shades, so blends may look rough or abstract and might not turn out that great depending on your inputs.
              </span>
            </div>
            <button
              type="button"
              onClick={() => setShowFirstMediaWarning(false)}
              aria-label="Dismiss quality notice"
              className="rounded p-1 text-amber-300/80 hover:bg-amber-900/40 hover:text-amber-100 transition-colors cursor-pointer shrink-0"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        )}

        {/* Control Bar */}
        <section
          aria-label="Rearrangement controls"
          className="space-y-3"
        >
          <div className="flex flex-wrap lg:flex-nowrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-[#111827] px-5 py-4">
            <div className="flex flex-wrap items-center gap-3 xl:gap-4">
              <div className="flex items-center gap-2">
                <label
                  htmlFor="rearrange-mode"
                  className="text-xs font-medium text-slate-400 whitespace-nowrap"
                >
                  Algorithm
                </label>
                <select
                  id="rearrange-mode"
                  value={mode}
                  onChange={(e) => setMode(e.target.value as RearrangeMode)}
                  className="rounded-lg border border-slate-700 bg-[#0B1120] px-2.5 py-2 text-xs font-medium text-slate-100 focus-visible:outline-2 focus-visible:outline-sky-500 cursor-pointer"
                >
                  <option value="hybrid-morph">Hybrid Morph</option>
                  <option value="optimal-lap">Optimal LAP</option>
                  <option value="kd-color">Color KD-Match</option>
                  <option value="luminance">Luminance Sort</option>
                </select>
              </div>

              {mode === 'hybrid-morph' && (
                <div className="flex items-center gap-2">
                  <label
                    htmlFor="morph-strength"
                    className="text-xs font-medium text-slate-400 whitespace-nowrap"
                  >
                    Target Reveal
                  </label>
                  <input
                    id="morph-strength"
                    type="range"
                    min={25}
                    max={90}
                    step={5}
                    value={Math.round(morphStrength * 100)}
                    onChange={(e) => setMorphStrength(Number(e.target.value) / 100)}
                    className="w-16 xl:w-20 accent-sky-500 cursor-pointer"
                  />
                  <span className="w-8 text-xs font-mono tabular-nums font-medium text-slate-200">
                    {Math.round(morphStrength * 100)}%
                  </span>
                </div>
              )}

              <div className="flex items-center gap-2">
                <label
                  htmlFor="working-resolution"
                  className="text-xs font-medium text-slate-400 whitespace-nowrap"
                >
                  Resolution
                </label>
                <select
                  id="working-resolution"
                  value={maxEdge}
                  onChange={(e) => {
                    userPickedResRef.current = true;
                    setMaxEdge(Number(e.target.value));
                  }}
                  className="rounded-lg border border-slate-700 bg-[#0B1120] px-2.5 py-2 text-xs font-medium text-slate-100 font-mono tabular-nums focus-visible:outline-2 focus-visible:outline-sky-500 cursor-pointer"
                >
                  <option value={160}>160 px</option>
                  <option value={240}>240 px</option>
                  <option value={320}>320 px</option>
                  <option value={480}>480 px</option>
                  <option value={640}>640 px</option>
                  <option value={800}>800 px</option>
                </select>
              </div>

              {hasAnimatedMedia && (
                <div className="flex items-center gap-2">
                  <label
                    htmlFor="target-fps"
                    className="text-xs font-medium text-slate-400 whitespace-nowrap"
                  >
                    FPS
                  </label>
                  <select
                    id="target-fps"
                    value={targetFps}
                    onChange={(e) => {
                      const next = Number(e.target.value);
                      setTargetFps(next);
                      if (next < 30) {
                        setPostBlend30FpsNotice(false);
                      }
                    }}
                    className="rounded-lg border border-slate-700 bg-[#0B1120] px-2.5 py-2 text-xs font-medium text-slate-100 font-mono tabular-nums focus-visible:outline-2 focus-visible:outline-sky-500 cursor-pointer"
                  >
                    <option value={8}>8 fps</option>
                    <option value={12}>12 fps</option>
                    <option value={15}>15 fps</option>
                    <option value={30}>30 fps</option>
                  </select>
                </div>
              )}

              <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-300 cursor-pointer select-none whitespace-nowrap">
                <input
                  type="checkbox"
                  checked={autoDownload}
                  onChange={(e) => setAutoDownload(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-700 bg-[#0B1120] accent-sky-500 cursor-pointer"
                />
                <span>{hasAnimatedMedia ? 'Auto-save' : 'Auto-save PNG'}</span>
              </label>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={handleSwapImages}
                disabled={!sourceImage && !targetImage}
                title="Swap Media A and Media B"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3.5 py-2.5 text-xs font-medium text-slate-200 hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-sky-500"
              >
                <ArrowLeftRight className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                <span>Swap A ↔ B</span>
              </button>

              <button
                type="button"
                onClick={handleRunBlend}
                disabled={!sourceImage || !targetImage || isProcessing}
                className="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-sky-500 active:bg-sky-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-500"
              >
                <Shuffle className="h-4 w-4" aria-hidden="true" />
                <span>{isProcessing ? 'Blending...' : 'Blend Pixels'}</span>
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          </div>

          {postBlend30FpsNotice && (
            <div
              role="status"
              data-testid="blend-30fps-notice"
              className="flex items-start justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-950/35 px-4 py-3 text-xs text-amber-200"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" aria-hidden="true" />
                <span className="italic">
                  30 fps mode selected: Blending and encoding twice as many frames per second locally in your browser will take a bit of time.
                </span>
              </div>
              <button
                type="button"
                onClick={() => setPostBlend30FpsNotice(false)}
                aria-label="Dismiss 30 fps warning"
                className="rounded p-1 text-amber-300/80 hover:bg-amber-900/40 hover:text-amber-100 transition-colors cursor-pointer shrink-0"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          {longVideoWarning && (
            <div
              role="alert"
              data-testid="long-video-warning"
              className="flex items-start gap-2.5 rounded-xl border border-amber-500/40 bg-amber-950/35 px-4 py-3 text-xs text-amber-200"
            >
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" aria-hidden="true" />
              <span className="italic">
                Long video warning: One or more clips exceed 45 seconds (
                {[
                  sourceImage?.kind === 'video' &&
                  (sourceImage.durationSec ?? 0) > LONG_DURATION_THRESHOLD_SECONDS
                    ? `Media A: ${formatDuration(sourceImage.durationSec ?? 0)}`
                    : null,
                  targetImage?.kind === 'video' &&
                  (targetImage.durationSec ?? 0) > LONG_DURATION_THRESHOLD_SECONDS
                    ? `Media B: ${formatDuration(targetImage.durationSec ?? 0)}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(', ')}
                ). Because Bit-Blend processes every pixel locally on your device, blending may take a long time—lowering Resolution or FPS will speed it up.
              </span>
            </div>
          )}
        </section>

        {/* Output Viewport */}
        <OutputStage
          sourceImage={sourceImage}
          targetImage={targetImage}
          isProcessing={isProcessing}
          progress={progress}
          progressStage={progressStage}
          errorMessage={errorMessage}
          result={result}
          onManualDownload={handleManualDownload}
          onExportGif={handleExportGif}
          isExportingGif={isExportingGif}
          highFpsWarning={hasAnimatedMedia && targetFps >= 30}
          onRunBlend={handleRunBlend}
        />

        {/* Editorial Method Explanation */}
        <HowItWorksSection />
      </main>

      <footer className="mt-16 border-t border-slate-800/90 bg-[#0B1120]">
        <div className="mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-4 px-6 py-6 text-xs text-slate-400">
          <span>Bit-Blend · Client-side HTML5 pixel rearrangement studio</span>
          <span>100% browser-native · Zero server uploads</span>
        </div>
      </footer>
    </div>
  );
}

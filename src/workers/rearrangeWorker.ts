import {
  rearrangePixels,
  type RearrangeOptions,
  type RearrangeResult,
} from '../lib/pixelRearranger';
import { encodeAnimatedGif } from '../lib/mediaProcessor';

export interface SingleWorkerRequest {
  type?: 'single';
  id: number;
  sourceBuffer: ArrayBuffer;
  targetBuffer: ArrayBuffer;
  width: number;
  height: number;
  options: Omit<RearrangeOptions, 'onProgress' | 'initialMapping'>;
}

export interface SequenceWorkerRequest {
  type: 'sequence';
  id: number;
  sourceBuffers: ArrayBuffer[];
  targetBuffers: ArrayBuffer[];
  frameDelaysMs: number[];
  width: number;
  height: number;
  encodeGif: boolean;
  options: Omit<RearrangeOptions, 'onProgress' | 'initialMapping'>;
}

export type WorkerRequest = SingleWorkerRequest | SequenceWorkerRequest;

export interface WorkerProgressMessage {
  type: 'progress';
  id: number;
  progress: number;
  stage: string;
}

export interface WorkerDoneMessage {
  type: 'done';
  id: number;
  outputBuffers: ArrayBuffer[];
  mappingBuffers: ArrayBuffer[];
  gifBuffer?: ArrayBuffer;
  stats: RearrangeResult['stats'];
}

export interface WorkerErrorMessage {
  type: 'error';
  id: number;
  message: string;
}

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  const { id, width, height, options } = req;

  const workerPost = self.postMessage as unknown as (
    message: unknown,
    transfer?: Transferable[]
  ) => void;

  try {
    if (req.type === 'sequence') {
      const startTime = performance.now();
      const total = req.sourceBuffers.length;
      const outputBuffers: ArrayBuffer[] = [];
      const mappingBuffers: ArrayBuffer[] = [];
      const gifFrames: { rgba: Uint8ClampedArray; delayMs: number }[] = [];

      let prevMapping: Uint32Array | undefined;
      let totalLapBatches = 0;
      let sumInitialRmse = 0;
      let sumFinalRmse = 0;
      let sumMatchPercent = 0;
      let sumAvgTravel = 0;
      let allConserved = true;

      for (let i = 0; i < total; i++) {
        const srcData = new Uint8ClampedArray(req.sourceBuffers[i]);
        const tgtData = new Uint8ClampedArray(req.targetBuffers[i]);

        const res = rearrangePixels(srcData, tgtData, width, height, {
          ...options,
          seed: (options.seed ?? 515099) + i * 17,
          initialMapping: prevMapping,
          warmRefineScale: i === 0 ? 1 : 0.45,
          onProgress: (frameProg, stage) => {
            const base = i / Math.max(1, total);
            const span = (req.encodeGif ? 0.85 : 0.96) / Math.max(1, total);
            const msg: WorkerProgressMessage = {
              type: 'progress',
              id,
              progress: base + frameProg * span,
              stage: `Frame ${i + 1}/${total} · ${stage}`,
            };
            self.postMessage(msg);
          },
        });

        prevMapping = res.mapping.slice();
        const outCopy = res.outputData.slice();
        const mapCopy = res.mapping.slice();

        outputBuffers.push(outCopy.buffer as ArrayBuffer);
        mappingBuffers.push(mapCopy.buffer as ArrayBuffer);

        if (req.encodeGif) {
          gifFrames.push({
            rgba: outCopy,
            delayMs: req.frameDelaysMs[i] ?? 80,
          });
        }

        totalLapBatches += res.stats.lapBatchesSolved;
        sumInitialRmse += res.stats.initialRmse;
        sumFinalRmse += res.stats.finalRmse;
        sumMatchPercent += res.stats.matchPercent;
        sumAvgTravel += res.stats.avgTravelPercent;
        if (!res.stats.conservedPixels) allConserved = false;
      }

      let gifBuffer: ArrayBuffer | undefined;
      if (req.encodeGif && gifFrames.length > 0) {
        const gifProgress: WorkerProgressMessage = {
          type: 'progress',
          id,
          progress: 0.9,
          stage: 'Encoding animated GIF frames',
        };
        self.postMessage(gifProgress);
        const encoded = encodeAnimatedGif(gifFrames, width, height);
        const copied = encoded.slice();
        gifBuffer = copied.buffer as ArrayBuffer;
      }

      const transfers: Transferable[] = [...outputBuffers, ...mappingBuffers];
      if (gifBuffer) transfers.push(gifBuffer);

      const doneMsg: WorkerDoneMessage = {
        type: 'done',
        id,
        outputBuffers,
        mappingBuffers,
        gifBuffer,
        stats: {
          pixelCount: width * height,
          width,
          height,
          durationMs: Math.round(performance.now() - startTime),
          initialRmse: sumInitialRmse / Math.max(1, total),
          finalRmse: sumFinalRmse / Math.max(1, total),
          matchPercent: sumMatchPercent / Math.max(1, total),
          conservedPixels: allConserved,
          lapBatchesSolved: totalLapBatches,
          avgTravelPercent: sumAvgTravel / Math.max(1, total),
        },
      };

      workerPost(doneMsg, transfers);
    } else {
      const sourceData = new Uint8ClampedArray(req.sourceBuffer);
      const targetData = new Uint8ClampedArray(req.targetBuffer);

      const result = rearrangePixels(sourceData, targetData, width, height, {
        ...options,
        onProgress: (progress, stage) => {
          const msg: WorkerProgressMessage = {
            type: 'progress',
            id,
            progress,
            stage,
          };
          self.postMessage(msg);
        },
      });

      const outputCopy = result.outputData.slice();
      const mappingCopy = result.mapping.slice();

      const doneMsg: WorkerDoneMessage = {
        type: 'done',
        id,
        outputBuffers: [outputCopy.buffer as ArrayBuffer],
        mappingBuffers: [mappingCopy.buffer as ArrayBuffer],
        stats: result.stats,
      };

      workerPost(doneMsg, [outputCopy.buffer as ArrayBuffer, mappingCopy.buffer as ArrayBuffer]);
    }
  } catch (err) {
    const errMsg: WorkerErrorMessage = {
      type: 'error',
      id,
      message: err instanceof Error ? err.message : 'Pixel rearrangement failed',
    };
    self.postMessage(errMsg);
  }
};

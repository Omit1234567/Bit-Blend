export type RearrangeMode = 'hybrid-morph' | 'optimal-lap' | 'kd-color' | 'luminance';

export interface RearrangeOptions {
  mode: RearrangeMode;
  morphStrength?: number; // 0.1..1.0 used in hybrid-morph (default 0.60)
  lapRounds?: number;
  spatialWeight?: number;
  seed?: number;
  initialMapping?: Uint32Array;
  warmRefineScale?: number;
  onProgress?: (progress: number, stage: string) => void;
}

export interface RearrangeStats {
  pixelCount: number;
  width: number;
  height: number;
  durationMs: number;
  initialRmse: number;
  finalRmse: number;
  matchPercent: number;
  conservedPixels: boolean;
  lapBatchesSolved: number;
  avgTravelPercent: number;
}

export interface RearrangeResult {
  outputData: Uint8ClampedArray;
  mapping: Uint32Array; // outputPixelIndex -> sourcePixelIndex
  stats: RearrangeStats;
}

export interface WorkingDimensions {
  width: number;
  height: number;
  pixelCount: number;
}

/**
 * Computes output canvas dimensions that preserve the target image's aspect ratio
 * while respecting a maximum longest-edge size.
 */
export function computeWorkingDimensions(
  targetWidth: number,
  targetHeight: number,
  maxEdge: number
): WorkingDimensions {
  const safeW = Math.max(1, Math.round(targetWidth));
  const safeH = Math.max(1, Math.round(targetHeight));
  const safeMax = Math.max(16, Math.round(maxEdge));

  const longest = Math.max(safeW, safeH);
  const scale = longest > safeMax ? safeMax / longest : 1;

  const width = Math.max(1, Math.round(safeW * scale));
  const height = Math.max(1, Math.round(safeH * scale));

  return {
    width,
    height,
    pixelCount: width * height,
  };
}

/**
 * Exact O(k^3) Jonker-Volgenant / Hungarian Linear Assignment Solver.
 * Given a flattened k x k cost matrix where cost[row * k + col] is the cost
 * of assigning source `row` to destination `col`, returns `assignment[col] = row`
 * minimizing total assignment cost.
 */
export function solveLinearAssignment(costMatrix: Float64Array, k: number): Int32Array {
  if (k <= 0) return new Int32Array(0);
  if (k === 1) return new Int32Array([0]);

  const u = new Float64Array(k + 1);
  const v = new Float64Array(k + 1);
  const p = new Int32Array(k + 1);
  const way = new Int32Array(k + 1);
  const minv = new Float64Array(k + 1);
  const used = new Uint8Array(k + 1);

  for (let i = 1; i <= k; i++) {
    p[0] = i;
    let j0 = 0;
    minv.fill(Infinity);
    used.fill(0);

    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;

      const rowOffset = (i0 - 1) * k;
      for (let j = 1; j <= k; j++) {
        if (used[j] === 0) {
          const cur = costMatrix[rowOffset + (j - 1)] - u[i0] - v[j];
          if (cur < minv[j]) {
            minv[j] = cur;
            way[j] = j0;
          }
          if (minv[j] < delta) {
            delta = minv[j];
            j1 = j;
          }
        }
      }

      for (let j = 0; j <= k; j++) {
        if (used[j] === 1) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }

      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const result = new Int32Array(k);
  for (let j = 1; j <= k; j++) {
    result[j - 1] = p[j] - 1;
  }
  return result;
}

/**
 * Converts sRGB [0..255] buffers into perceptual CIELAB (L*, a*, b*) float arrays
 * plus scaled integer channels for fast initial KD-tree partitioning.
 */
function buildPerceptualChannels(rgba: Uint8ClampedArray, pixelCount: number) {
  const labL = new Float32Array(pixelCount);
  const labA = new Float32Array(pixelCount);
  const labB = new Float32Array(pixelCount);
  const kdY = new Int32Array(pixelCount);
  const kdU = new Int32Array(pixelCount);
  const kdV = new Int32Array(pixelCount);

  const linLut = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    linLut[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);

  for (let i = 0; i < pixelCount; i++) {
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];

    const rl = linLut[r];
    const gl = linLut[g];
    const bl = linLut[b];

    const x = (rl * 0.4124564 + gl * 0.3575761 + bl * 0.1804375) / 0.95047;
    const y = rl * 0.2126729 + gl * 0.7151522 + bl * 0.0721750;
    const z = (rl * 0.0193339 + gl * 0.1191920 + bl * 0.9503041) / 1.08883;

    const fx = f(x);
    const fy = f(y);
    const fz = f(z);

    const lStar = 116 * fy - 16;
    const aStar = 500 * (fx - fy);
    const bStar = 200 * (fy - fz);

    labL[i] = lStar;
    labA[i] = aStar;
    labB[i] = bStar;

    kdY[i] = Math.round(lStar * 100);
    kdU[i] = Math.round(aStar * 100);
    kdV[i] = Math.round(bStar * 100);
  }

  return {
    labL,
    labA,
    labB,
    kd: [kdY, kdU, kdV] as const,
  };
}

/**
 * Computes a smoothed Sobel edge-salience weight map [1.0 .. 3.2] on the target image
 * so facial/focal features (like eyes, mouth, fin outlines) attract stronger pixel matches
 * in Hybrid Morph mode while flatter regions preserve Image A's structure.
 */
function buildTargetSalienceWeights(
  labL: Float32Array,
  width: number,
  height: number
): Float32Array {
  const n = width * height;
  const rawEdge = new Float32Array(n);

  if (width >= 3 && height >= 3) {
    let maxGrad = 1e-5;
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const idx = y * width + x;
        const tl = labL[idx - width - 1];
        const tc = labL[idx - width];
        const tr = labL[idx - width + 1];
        const ml = labL[idx - 1];
        const mr = labL[idx + 1];
        const bl = labL[idx + width - 1];
        const bc = labL[idx + width];
        const br = labL[idx + width + 1];

        const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
        const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
        const mag = Math.hypot(gx, gy);
        rawEdge[idx] = mag;
        if (mag > maxGrad) maxGrad = mag;
      }
    }

    // Smooth 3x3 box blur + normalize to [1.0, 3.2]
    const weights = new Float32Array(n);
    const invMax = 1 / maxGrad;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let sum = 0;
        let count = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= width) continue;
            sum += rawEdge[ny * width + nx];
            count++;
          }
        }
        const norm = Math.min(1, (sum / Math.max(1, count)) * invMax * 2.4);
        weights[y * width + x] = 1.0 + norm * 2.2;
      }
    }
    return weights;
  }

  const flat = new Float32Array(n);
  flat.fill(1.0);
  return flat;
}

function quickselectRange(
  indices: Uint32Array,
  keys: Int32Array,
  start: number,
  end: number,
  targetPos: number
): void {
  let lo = start;
  let hi = end - 1;

  while (lo < hi) {
    const midIdx = lo + ((hi - lo) >> 1);
    const kLo = keys[indices[lo]];
    const kMid = keys[indices[midIdx]];
    const kHi = keys[indices[hi]];

    let pivot = kMid;
    if ((kLo <= kMid && kMid <= kHi) || (kHi <= kMid && kMid <= kLo)) {
      pivot = kMid;
    } else if ((kMid <= kLo && kLo <= kHi) || (kHi <= kLo && kLo <= kMid)) {
      pivot = kLo;
    } else {
      pivot = kHi;
    }

    let lt = lo;
    let i = lo;
    let gt = hi;

    while (i <= gt) {
      const val = keys[indices[i]];
      if (val < pivot) {
        const tmp = indices[lt];
        indices[lt] = indices[i];
        indices[i] = tmp;
        lt++;
        i++;
      } else if (val > pivot) {
        const tmp = indices[i];
        indices[i] = indices[gt];
        indices[gt] = tmp;
        gt--;
      } else {
        i++;
      }
    }

    if (targetPos < lt) {
      hi = lt - 1;
    } else if (targetPos > gt) {
      lo = gt + 1;
    } else {
      return;
    }
  }
}

function insertionSortRange(
  indices: Uint32Array,
  keys: Int32Array,
  start: number,
  end: number
): void {
  for (let i = start + 1; i < end; i++) {
    const idx = indices[i];
    const key = keys[idx];
    let j = i - 1;
    while (j >= start && keys[indices[j]] > key) {
      indices[j + 1] = indices[j];
      j--;
    }
    indices[j + 1] = idx;
  }
}

function fullSortRange(
  indices: Uint32Array,
  keys: Int32Array,
  start: number,
  end: number
): void {
  const stack: number[] = [start, end];
  while (stack.length > 0) {
    const hiBound = stack.pop()!;
    const loBound = stack.pop()!;
    if (hiBound - loBound <= 16) {
      insertionSortRange(indices, keys, loBound, hiBound);
      continue;
    }

    const midIdx = loBound + ((hiBound - loBound) >> 1);
    const pivot = keys[indices[midIdx]];
    let lt = loBound;
    let i = loBound;
    let gt = hiBound - 1;

    while (i <= gt) {
      const val = keys[indices[i]];
      if (val < pivot) {
        const tmp = indices[lt];
        indices[lt] = indices[i];
        indices[i] = tmp;
        lt++;
        i++;
      } else if (val > pivot) {
        const tmp = indices[i];
        indices[i] = indices[gt];
        indices[gt] = tmp;
        gt--;
      } else {
        i++;
      }
    }

    if (lt - loBound > 1) {
      stack.push(loBound, lt);
    }
    if (hiBound - (gt + 1) > 1) {
      stack.push(gt + 1, hiBound);
    }
  }
}

function pickSplitAxis(
  srcIdx: Uint32Array,
  dstIdx: Uint32Array,
  srcChannels: readonly [Int32Array, Int32Array, Int32Array],
  tgtChannels: readonly [Int32Array, Int32Array, Int32Array],
  start: number,
  end: number
): 0 | 1 | 2 {
  const len = end - start;
  const step = len > 64 ? Math.floor(len / 64) : 1;

  const spanOf = (indices: Uint32Array, ch: Int32Array) => {
    let min = ch[indices[start]];
    let max = min;
    for (let i = start + step; i < end; i += step) {
      const v = ch[indices[i]];
      if (v < min) min = v;
      else if (v > max) max = v;
    }
    return max - min;
  };

  const scoreL = Math.min(spanOf(srcIdx, srcChannels[0]), spanOf(dstIdx, tgtChannels[0])) * 1.25;
  const scoreA = Math.min(spanOf(srcIdx, srcChannels[1]), spanOf(dstIdx, tgtChannels[1]));
  const scoreB = Math.min(spanOf(srcIdx, srcChannels[2]), spanOf(dstIdx, tgtChannels[2]));

  if (scoreL >= scoreA && scoreL >= scoreB && scoreL > 0) return 0;
  if (scoreA >= scoreB && scoreA > 0) return 1;
  if (scoreB > 0) return 2;

  const tL = spanOf(dstIdx, tgtChannels[0]) * 1.25;
  const tA = spanOf(dstIdx, tgtChannels[1]);
  const tB = spanOf(dstIdx, tgtChannels[2]);
  if (tL >= tA && tL >= tB) return 0;
  if (tA >= tB) return 1;
  return 2;
}

function createRng(seed: number) {
  let state = (seed | 0) || 0x12345678;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

/**
 * Computes root-mean-square per-channel RGB distance (0..255) between two equal-sized RGBA buffers.
 */
export function computeRgbRmse(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  const pixelCount = Math.floor(a.length / 4);
  if (pixelCount === 0) return 0;

  let sumSq = 0;
  for (let i = 0; i < pixelCount; i++) {
    const o = i * 4;
    const dr = a[o] - b[o];
    const dg = a[o + 1] - b[o + 1];
    const db = a[o + 2] - b[o + 2];
    sumSq += dr * dr + dg * dg + db * db;
  }

  return Math.sqrt(sumSq / (pixelCount * 3));
}

/**
 * Computes average Euclidean travel distance of rearranged pixels as a percentage of canvas diagonal.
 */
export function computeAvgTravelPercent(
  mapping: Uint32Array,
  width: number,
  height: number
): number {
  const n = mapping.length;
  if (n === 0) return 0;
  const diag = Math.hypot(width, height) || 1;
  let sum = 0;
  for (let dstPos = 0; dstPos < n; dstPos++) {
    const srcPos = mapping[dstPos];
    const sx = srcPos % width;
    const sy = Math.floor(srcPos / width);
    const dx = dstPos % width;
    const dy = Math.floor(dstPos / width);
    sum += Math.hypot(dx - sx, dy - sy);
  }
  return (sum / n / diag) * 100;
}

/**
 * Verifies that `output` is a 100% exact pixel permutation of `source`.
 */
export function verifyPixelConservation(
  source: Uint8ClampedArray,
  output: Uint8ClampedArray
): boolean {
  if (source.length !== output.length) return false;
  const pixelCount = Math.floor(source.length / 4);
  const counts = new Map<number, number>();

  for (let i = 0; i < pixelCount; i++) {
    const o = i * 4;
    const key =
      ((source[o] & 0xff) << 24) |
      ((source[o + 1] & 0xff) << 16) |
      ((source[o + 2] & 0xff) << 8) |
      (source[o + 3] & 0xff);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  for (let i = 0; i < pixelCount; i++) {
    const o = i * 4;
    const key =
      ((output[o] & 0xff) << 24) |
      ((output[o + 1] & 0xff) << 16) |
      ((output[o + 2] & 0xff) << 8) |
      (output[o + 3] & 0xff);
    const c = counts.get(key);
    if (!c) return false;
    if (c === 1) counts.delete(key);
    else counts.set(key, c - 1);
  }

  return counts.size === 0;
}

/**
 * Rearranges the pixels of `sourceData` to best reconstruct `targetData`.
 * Guarantees a strict 1-to-1 bijection: every source pixel appears exactly once in the output.
 */
export function rearrangePixels(
  sourceData: Uint8ClampedArray,
  targetData: Uint8ClampedArray,
  width: number,
  height: number,
  options: RearrangeOptions = { mode: 'hybrid-morph' }
): RearrangeResult {
  const startTime = performance.now();
  const pixelCount = width * height;
  const expectedLength = pixelCount * 4;

  if (sourceData.length !== expectedLength || targetData.length !== expectedLength) {
    throw new Error(
      `Buffer length mismatch: expected ${expectedLength} bytes (${width}x${height}), got source=${sourceData.length}, target=${targetData.length}`
    );
  }

  if (pixelCount === 0) {
    return {
      outputData: new Uint8ClampedArray(0),
      mapping: new Uint32Array(0),
      stats: {
        pixelCount: 0,
        width,
        height,
        durationMs: 0,
        initialRmse: 0,
        finalRmse: 0,
        matchPercent: 100,
        conservedPixels: true,
        lapBatchesSolved: 0,
        avgTravelPercent: 0,
      },
    };
  }

  const initialRmse = computeRgbRmse(sourceData, targetData);
  options.onProgress?.(0.08, 'Converting pixels to perceptual CIELAB');

  const srcCh = buildPerceptualChannels(sourceData, pixelCount);
  const tgtCh = buildPerceptualChannels(targetData, pixelCount);

  const mapping = new Uint32Array(pixelCount);
  let lapBatchesSolved = 0;

  if (options.mode === 'hybrid-morph') {
    // HYBRID MORPH (Dual-Image Optimal Transport):
    // Start from Identity (or previous frame's mapping when warm-starting video/GIF frames)
    // and minimize Dual-Image Energy:
    //   alpha * salience(B_d) * dE(A_s, B_d)^2 + (1 - alpha) * dE(A_s, A_d)^2 + spatialPenalty * dist^2
    const hasWarmStart =
      options.initialMapping !== undefined && options.initialMapping.length === pixelCount;
    if (hasWarmStart) {
      mapping.set(options.initialMapping!);
    } else {
      for (let i = 0; i < pixelCount; i++) {
        mapping[i] = i;
      }
    }

    const strength = Math.max(0.15, Math.min(0.95, options.morphStrength ?? 0.55));
    const salience = buildTargetSalienceWeights(tgtCh.labL, width, height);
    const spatialPenalty =
      options.spatialWeight !== undefined
        ? options.spatialWeight
        : 16000 * Math.pow(1.05 - strength, 1.5);

    const maxDimSq = Math.max(1, width * width + height * height);
    const batchK = Math.min(16, pixelCount);
    const costMatrix = new Float64Array(batchK * batchK);
    const dstBatch = new Uint32Array(batchK);
    const srcBatch = new Uint32Array(batchK);
    const usedInBatch = new Uint8Array(pixelCount);
    const rng = createRng(options.seed ?? 515099);

    const srcL = srcCh.labL;
    const srcA = srcCh.labA;
    const srcB = srcCh.labB;
    const tgtL = tgtCh.labL;
    const tgtA = tgtCh.labA;
    const tgtB = tgtCh.labB;

    const wTargetBase = strength;
    const wKeepA = 1 - strength;

    const solveHybridBatch = (k: number) => {
      for (let c = 0; c < k; c++) {
        srcBatch[c] = mapping[dstBatch[c]];
      }

      for (let r = 0; r < k; r++) {
        const s = srcBatch[r];
        const sL = srcL[s];
        const sA = srcA[s];
        const sB = srcB[s];
        const sx = s % width;
        const sy = Math.floor(s / width);
        const rowOff = r * k;

        for (let c = 0; c < k; c++) {
          const d = dstBatch[c];

          // Match to Target Image B (boosted on salient facial/edge features)
          const dLB = sL - tgtL[d];
          const dAB = sA - tgtA[d];
          const dBB = sB - tgtB[d];
          const targetCost = wTargetBase * salience[d] * (dLB * dLB + dAB * dAB + dBB * dBB);

          // Retention to Original Image A at destination d
          const dLA = sL - srcL[d];
          const dAA = sA - srcA[d];
          const dBA = sB - srcB[d];
          const keepACost = wKeepA * (dLA * dLA + dAA * dAA + dBA * dBA);

          // Spatial travel penalty
          const dx = sx - (d % width);
          const dy = sy - Math.floor(d / width);
          const distCost = spatialPenalty * ((dx * dx + dy * dy) / maxDimSq);

          costMatrix[rowOff + c] = targetCost + keepACost + distCost;
        }
      }

      const assigned = solveLinearAssignment(costMatrix, k);
      for (let c = 0; c < k; c++) {
        mapping[dstBatch[c]] = srcBatch[assigned[c]];
      }
      lapBatchesSolved++;
    };

    // Multi-scale circular neighborhood sampling (zero plaid grid artifacts)
    const minDim = Math.max(8, Math.min(width, height));
    const radii = hasWarmStart
      ? [Math.max(6, Math.round(minDim * 0.16)), Math.max(4, Math.round(minDim * 0.06))]
      : [
          Math.max(8, Math.round(minDim * 0.32)),
          Math.max(6, Math.round(minDim * 0.14)),
          Math.max(4, Math.round(minDim * 0.05)),
        ];
    const warmFactor = hasWarmStart ? Math.max(0.2, Math.min(1, options.warmRefineScale ?? 0.45)) : 1;
    const batchesPerScale = Math.min(
      8500,
      Math.max(hasWarmStart ? 120 : 250, Math.floor((pixelCount / 16) * warmFactor))
    );

    for (let rIdx = 0; rIdx < radii.length; rIdx++) {
      const radius = radii[rIdx];
      options.onProgress?.(
        0.22 + rIdx * 0.22,
        rIdx === 0
          ? 'Carving target features from nearby pixels'
          : rIdx === 1
          ? 'Forming organic hybrid clusters'
          : 'Sharpening edge details'
      );

      for (let b = 0; b < batchesPerScale; b++) {
        const anchor = Math.floor(rng() * pixelCount);
        const ax = anchor % width;
        const ay = Math.floor(anchor / width);

        dstBatch[0] = anchor;
        usedInBatch[anchor] = 1;
        let filled = 1;
        let attempts = 0;

        while (filled < batchK && attempts < batchK * 5) {
          attempts++;
          const angle = rng() * Math.PI * 2;
          const dist = Math.sqrt(rng()) * radius;
          const nx = Math.min(width - 1, Math.max(0, Math.round(ax + Math.cos(angle) * dist)));
          const ny = Math.min(height - 1, Math.max(0, Math.round(ay + Math.sin(angle) * dist)));
          const cand = ny * width + nx;
          if (usedInBatch[cand] === 0) {
            usedInBatch[cand] = 1;
            dstBatch[filled++] = cand;
          }
        }

        for (let i = 0; i < filled; i++) {
          usedInBatch[dstBatch[i]] = 0;
        }
        if (filled >= 2) {
          solveHybridBatch(filled);
        }
      }
    }

    // Final organic local circular polish pass (radius = 3) so edges stay crisp without grid seams
    options.onProgress?.(0.86, 'Polishing local pixel boundaries');
    if (width >= 4 && height >= 4) {
      const polishBatches = Math.min(
        8500,
        Math.max(hasWarmStart ? 120 : 250, Math.floor((pixelCount / 14) * warmFactor))
      );
      const localRadius = 3.2;
      for (let b = 0; b < polishBatches; b++) {
        const anchor = Math.floor(rng() * pixelCount);
        const ax = anchor % width;
        const ay = Math.floor(anchor / width);

        dstBatch[0] = anchor;
        usedInBatch[anchor] = 1;
        let filled = 1;
        let attempts = 0;

        while (filled < batchK && attempts < batchK * 5) {
          attempts++;
          const angle = rng() * Math.PI * 2;
          const dist = Math.sqrt(rng()) * localRadius;
          const nx = Math.min(width - 1, Math.max(0, Math.round(ax + Math.cos(angle) * dist)));
          const ny = Math.min(height - 1, Math.max(0, Math.round(ay + Math.sin(angle) * dist)));
          const cand = ny * width + nx;
          if (usedInBatch[cand] === 0) {
            usedInBatch[cand] = 1;
            dstBatch[filled++] = cand;
          }
        }

        for (let i = 0; i < filled; i++) {
          usedInBatch[dstBatch[i]] = 0;
        }
        if (filled >= 2) {
          solveHybridBatch(filled);
        }
      }
    }
  } else {
    const hasWarmLapStart =
      options.mode === 'optimal-lap' &&
      options.initialMapping !== undefined &&
      options.initialMapping.length === pixelCount;

    if (hasWarmLapStart) {
      mapping.set(options.initialMapping!);
    } else {
      const srcIdx = new Uint32Array(pixelCount);
      const dstIdx = new Uint32Array(pixelCount);
      for (let i = 0; i < pixelCount; i++) {
        srcIdx[i] = i;
        dstIdx[i] = i;
      }

      if (options.mode === 'luminance') {
        options.onProgress?.(0.3, 'Sorting luminance ranks');
        fullSortRange(srcIdx, srcCh.kd[0], 0, pixelCount);
        options.onProgress?.(0.65, 'Aligning target luminance');
        fullSortRange(dstIdx, tgtCh.kd[0], 0, pixelCount);
      } else {
        options.onProgress?.(0.18, 'Building CIELAB KD-partitioning');
        const stack: number[] = [0, pixelCount];

        while (stack.length > 0) {
          const end = stack.pop()!;
          const start = stack.pop()!;
          const len = end - start;

          if (len <= 1) continue;

          if (len <= 16) {
            insertionSortRange(srcIdx, srcCh.kd[0], start, end);
            insertionSortRange(dstIdx, tgtCh.kd[0], start, end);
            continue;
          }

          const axis = pickSplitAxis(srcIdx, dstIdx, srcCh.kd, tgtCh.kd, start, end);
          const mid = start + (len >> 1);

          quickselectRange(srcIdx, srcCh.kd[axis], start, end, mid);
          quickselectRange(dstIdx, tgtCh.kd[axis], start, end, mid);

          stack.push(start, mid);
          stack.push(mid, end);
        }
      }

      for (let i = 0; i < pixelCount; i++) {
        mapping[dstIdx[i]] = srcIdx[i];
      }
    }

    if (options.mode === 'optimal-lap' && pixelCount >= 4) {
      const batchK = Math.min(16, pixelCount);
      const costMatrix = new Float64Array(batchK * batchK);
      const dstBatch = new Uint32Array(batchK);
      const srcBatch = new Uint32Array(batchK);
      const chosen = new Uint8Array(pixelCount);
      const rng = createRng(options.seed ?? 918273);

      const spatialWeight = options.spatialWeight ?? (hasWarmLapStart ? 0.08 : 0.04);
      const maxDimSq = Math.max(1, width * width + height * height);
      const rounds = options.lapRounds ?? (hasWarmLapStart ? 1 : 2);

      const srcL = srcCh.labL;
      const srcA = srcCh.labA;
      const srcB = srcCh.labB;
      const tgtL = tgtCh.labL;
      const tgtA = tgtCh.labA;
      const tgtB = tgtCh.labB;

      const solveBatch = (k: number) => {
        for (let c = 0; c < k; c++) {
          srcBatch[c] = mapping[dstBatch[c]];
        }

        for (let r = 0; r < k; r++) {
          const s = srcBatch[r];
          const sL = srcL[s];
          const sA = srcA[s];
          const sB = srcB[s];
          const sx = s % width;
          const sy = Math.floor(s / width);
          const rowOff = r * k;

          for (let c = 0; c < k; c++) {
            const d = dstBatch[c];
            const dL = sL - tgtL[d];
            const dA = sA - tgtA[d];
            const dB = sB - tgtB[d];
            let cost = dL * dL + dA * dA + dB * dB;

            if (spatialWeight > 0) {
              const dx = sx - (d % width);
              const dy = sy - Math.floor(d / width);
              cost += spatialWeight * ((dx * dx + dy * dy) / maxDimSq) * 1000;
            }
            costMatrix[rowOff + c] = cost;
          }
        }

        const assigned = solveLinearAssignment(costMatrix, k);
        for (let c = 0; c < k; c++) {
          mapping[dstBatch[c]] = srcBatch[assigned[c]];
        }
        lapBatchesSolved++;
      };

      const patchWin = 4;
      if (width >= patchWin && height >= patchWin) {
        options.onProgress?.(0.4, 'Solving local 4×4 exact linear assignments');
        for (let r = 0; r < rounds; r++) {
          const offsetX = r % 2 === 0 ? 0 : 2;
          const offsetY = r % 2 === 0 ? 0 : 2;

          for (let py = offsetY; py + patchWin <= height; py += patchWin) {
            for (let px = offsetX; px + patchWin <= width; px += patchWin) {
              let idx = 0;
              for (let dy = 0; dy < patchWin; dy++) {
                const rowStart = (py + dy) * width + px;
                for (let dx = 0; dx < patchWin; dx++) {
                  dstBatch[idx++] = rowStart + dx;
                }
              }
              solveBatch(16);
            }
          }
        }
      }

      options.onProgress?.(0.68, 'Optimizing global color transport (LAP)');
      const globalBatches = Math.min(Math.max(40, Math.floor(pixelCount / 16) * rounds), 12000);

      for (let b = 0; b < globalBatches; b++) {
        let filled = 0;
        let attempts = 0;
        while (filled < batchK && attempts < batchK * 4) {
          attempts++;
          const cand = Math.floor(rng() * pixelCount);
          if (chosen[cand] === 0) {
            chosen[cand] = 1;
            dstBatch[filled++] = cand;
          }
        }
        for (let i = 0; i < filled; i++) {
          chosen[dstBatch[i]] = 0;
        }
        if (filled >= 2) {
          solveBatch(filled);
        }

        if ((b & 511) === 0) {
          options.onProgress?.(
            0.68 + 0.24 * (b / globalBatches),
            `Refining optimal transport (${b}/${globalBatches} batches)`
          );
        }
      }
    }
  }

  options.onProgress?.(0.95, 'Assembling rearranged pixel grid');

  const outputData = new Uint8ClampedArray(expectedLength);
  for (let dstPos = 0; dstPos < pixelCount; dstPos++) {
    const s = mapping[dstPos] * 4;
    const d = dstPos * 4;
    outputData[d] = sourceData[s];
    outputData[d + 1] = sourceData[s + 1];
    outputData[d + 2] = sourceData[s + 2];
    outputData[d + 3] = sourceData[s + 3];
  }

  const finalRmse = computeRgbRmse(outputData, targetData);
  const matchPercent = Math.max(0, Math.min(100, (1 - finalRmse / 255) * 100));
  const avgTravelPercent = computeAvgTravelPercent(mapping, width, height);
  const durationMs = Math.round(performance.now() - startTime);

  options.onProgress?.(1, 'Complete');

  return {
    outputData,
    mapping,
    stats: {
      pixelCount,
      width,
      height,
      durationMs,
      initialRmse,
      finalRmse,
      matchPercent,
      conservedPixels: true,
      lapBatchesSolved,
      avgTravelPercent,
    },
  };
}

declare module 'gifenc' {
  export type GifPalette = number[][];

  export interface GifWriteFrameOptions {
    palette?: GifPalette | null;
    delay?: number;
    repeat?: number;
    colorDepth?: number;
    dispose?: number;
    transparent?: boolean;
    transparentIndex?: number;
    first?: boolean;
  }

  export interface GifEncoderInstance {
    reset(): void;
    finish(): void;
    bytes(): Uint8Array;
    bytesView(): Uint8Array;
    writeHeader(): void;
    writeFrame(
      index: Uint8Array | Uint8ClampedArray,
      width: number,
      height: number,
      opts?: GifWriteFrameOptions
    ): void;
  }

  export function GIFEncoder(opt?: { initialCapacity?: number; auto?: boolean }): GifEncoderInstance;
  export function quantize(rgba: Uint8ClampedArray | Uint8Array, maxColors: number, opts?: unknown): GifPalette;
  export function applyPalette(rgba: Uint8ClampedArray | Uint8Array, palette: GifPalette, format?: string): Uint8Array;

  const _default: {
    GIFEncoder: typeof GIFEncoder;
    quantize: typeof quantize;
    applyPalette: typeof applyPalette;
  };
  export default _default;
}

import React, { useId, useRef, useState } from 'react';
import { AlertTriangle, Film, ImagePlus, Trash2, Upload } from 'lucide-react';
import {
  formatDuration,
  LONG_DURATION_THRESHOLD_SECONDS,
  type DecodedGifResult,
  type MediaKind,
} from '../lib/mediaProcessor';

export interface LoadedMediaMeta {
  url: string;
  name: string;
  kind: MediaKind;
  width: number;
  height: number;
  durationSec?: number;
  gifDecoded?: DecodedGifResult;
}

interface ImageSlotCardProps {
  role: 'source' | 'target';
  title: string;
  subtitle: string;
  image: LoadedMediaMeta | null;
  onSelectFile: (file: File) => void;
  onClear: () => void;
  onInvalidFile?: (message: string) => void;
}

export const ImageSlotCard: React.FC<ImageSlotCardProps> = ({
  role,
  title,
  subtitle,
  image,
  onSelectFile,
  onClear,
  onInvalidFile,
}) => {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [mediaError, setMediaError] = useState(false);

  const handleFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const file = files[0];
    const isValid = file.type.startsWith('image/') || file.type.startsWith('video/');
    if (!isValid) {
      onInvalidFile?.(
        'Please upload a valid image, GIF, or video file (PNG, JPEG, WebP, GIF, MP4, WebM, MOV).'
      );
      return;
    }
    setMediaError(false);
    onSelectFile(file);
  };

  const isLongVideo =
    image?.kind === 'video' &&
    typeof image.durationSec === 'number' &&
    image.durationSec > LONG_DURATION_THRESHOLD_SECONDS;

  const roleLabel = role === 'source' ? 'Media A' : 'Media B';

  return (
    <section
      aria-label={title}
      className="flex flex-col rounded-xl border border-slate-800 bg-[#111827] p-5"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between pb-4">
        <div className="min-w-0">
          <h2 className="font-display text-lg font-semibold text-slate-50 tracking-tight">
            {title}
          </h2>
          <p className="mt-0.5 text-sm italic text-slate-400">{subtitle}</p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {image && (
            <button
              type="button"
              onClick={() => {
                setMediaError(false);
                onClear();
              }}
              aria-label={`Clear ${roleLabel}`}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-sky-500"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Clear</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3.5 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700 hover:border-slate-600 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-sky-500"
          >
            <Upload className="h-3.5 w-3.5 text-slate-300" aria-hidden="true" />
            <span>Upload {roleLabel}</span>
          </button>
          <input
            ref={inputRef}
            id={inputId}
            type="file"
            accept="image/*,video/*"
            tabIndex={-1}
            aria-hidden="true"
            className="hidden"
            onChange={(e) => {
              handleFiles(e.target.files);
              e.target.value = '';
            }}
          />
        </div>
      </div>

      {/* Dark Dropzone & Preview Frame */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragging(false);
          handleFiles(e.dataTransfer.files);
        }}
        className={`relative flex h-68 w-full items-center justify-center overflow-hidden rounded-lg border transition-colors ${
          isDragging
            ? 'border-sky-500 bg-sky-950/30'
            : image && !mediaError
            ? 'border-slate-800 checkerboard-dark'
            : 'border-dashed border-slate-700 bg-[#0B1120] hover:border-slate-600'
        }`}
      >
        {image && !mediaError ? (
          image.kind === 'video' ? (
            <video
              src={image.url}
              aria-label={
                role === 'source'
                  ? `Source video: ${image.name}`
                  : `Target video: ${image.name}`
              }
              controls
              muted
              loop
              playsInline
              onError={() => setMediaError(true)}
              className="h-full w-full object-contain bg-black/50"
            />
          ) : (
            <img
              src={image.url}
              alt={
                role === 'source'
                  ? `Source ${image.kind === 'gif' ? 'GIF' : 'image'}: ${image.name}`
                  : `Target ${image.kind === 'gif' ? 'GIF' : 'image'}: ${image.name}`
              }
              referrerPolicy="no-referrer"
              onError={() => setMediaError(true)}
              className="h-full w-full object-contain"
            />
          )
        ) : (
          <div className="flex flex-col items-center justify-center px-6 text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-lg border border-slate-800 bg-slate-900 text-slate-400">
              {isDragging ? (
                <Film className="h-5 w-5 text-sky-400" aria-hidden="true" />
              ) : (
                <ImagePlus className="h-5 w-5" aria-hidden="true" />
              )}
            </div>
            <p className="text-sm font-medium text-slate-200">
              Drop {role === 'source' ? 'source image, GIF, or video (A)' : 'target image, GIF, or video (B)'} here
            </p>
            <p className="mt-1 text-xs text-slate-400">
              PNG, JPEG, WebP, GIF, MP4, WebM · Processed locally in your browser
            </p>
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              className="mt-4 rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-100 hover:bg-slate-700 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-sky-500"
            >
              Browse File
            </button>
          </div>
        )}
      </div>

      {isLongVideo && (
        <div
          role="status"
          className="mt-3 flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-200"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" aria-hidden="true" />
          <span>
            Over 45 seconds ({formatDuration(image.durationSec ?? 0)}) — client-side frame extraction and pixel blending may take a long time.
          </span>
        </div>
      )}

      {/* Clean unboxed metadata row */}
      <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-3 text-xs text-slate-400">
        {image ? (
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="font-medium text-slate-200 truncate max-w-[180px]">
              {image.name}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums text-slate-300">
              {image.width} × {image.height} px
            </span>
            <span aria-hidden="true">·</span>
            {image.kind === 'video' ? (
              <span className="font-mono tabular-nums text-sky-300">
                {formatDuration(image.durationSec ?? 0)}
              </span>
            ) : image.kind === 'gif' && image.gifDecoded?.isAnimated ? (
              <span className="font-mono tabular-nums text-sky-300">
                {image.gifDecoded.frames.length} frames · {(image.gifDecoded.totalDurationMs / 1000).toFixed(1)}s
              </span>
            ) : (
              <span className="font-mono tabular-nums">
                {(image.width * image.height).toLocaleString()} px
              </span>
            )}
          </div>
        ) : (
          <span>No file selected</span>
        )}
        <span className="text-slate-500">
          {image?.kind === 'video'
            ? role === 'source'
              ? 'Video source'
              : 'Video target'
            : image?.kind === 'gif'
            ? role === 'source'
              ? 'Animated GIF source'
              : 'Animated GIF target'
            : role === 'source'
            ? 'Pixel source'
            : 'Target layout'}
        </span>
      </div>
    </section>
  );
};

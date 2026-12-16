/**
 * Client-side image processing and compression pipeline for terminal pasting.
 *
 * Why this pipeline exists:
 *
 * 1. Semantic mismatch: Terminal emulators run character grids and cannot directly
 *    display or ingest arbitrary binary image payloads. However, AI coding agents
 *    (Claude Code, Pi, Herdr workflows) operating inside the session accept local
 *    filesystem paths. We bridge this by uploading the image to the host, storing it
 *    in the host's private state directory, and pasting the resulting path into the PTY.
 *
 * 2. Resolution vs Agent Utility:
 *    Modern smartphone cameras and high-DPI displays routinely capture images at
 *    4000x3000 (12-20 MP) or higher. Feeding full-resolution images wastes cellular
 *    bandwidth and workstation storage without providing any additional cognitive value
 *    to vision-enabled language models, whose vision encoders downsample inputs to
 *    roughly 1568px on the longest dimension anyway. We clamp the longest edge to 1568px.
 *    Images smaller than 1568px are never upscaled.
 *
 * 3. Strict Payload Ceiling:
 *    The WebSocket server enforces a strict `maxPayload` limit (configured at 5 MiB in
 *    the relay). Frame overflow triggers an immediate hard WebSocket closure with code 1009
 *    rather than a simple frame drop. Because Base64 encoding expands raw binary by ~33%,
 *    the raw image payload is strictly capped at 3 MB (`PASTE_MAX_BYTES`, shared with the
 *    relay and the host through the protocol module).
 *    If an image exceeds 3 MB at quality 0.85, we gracefully step down through quality
 *    tiers (0.85 -> 0.7 -> 0.55 -> 0.4). If it still exceeds 3 MB, compression fails
 *    gracefully so the UI can reject it with a toast without terminating the connection.
 *
 * 4. Content Security Policy (CSP):
 *    The relay server serves the web application under `img-src 'self' data:`.
 *    Blob URLs (`blob:http://...`) are blocked by modern browser CSP directives.
 *    Consequently, client-side preview thumbnails MUST use `data:` URLs, never `blob:` URLs.
 */

import { PASTE_MAX_BYTES } from '@protocol/paste';
import { decodeBase64 } from '@/features/hostFont/hostFont';

export const MAX_LONG_EDGE = 1568;
export const QUALITY_STEPS = [0.85, 0.7, 0.55, 0.4];

export interface PreparedImagePaste {
  mime: string;
  /** Raw compressed image bytes. Guaranteed to be <= PASTE_MAX_BYTES. */
  readonly bytes: Uint8Array;
  /** Base64 payload, computed lazily when legacy one-shot paste or preview needs it. */
  readonly dataBase64: string;
  /** CSP-compliant `data:` URL suitable for thumbnail rendering in <img src>, computed lazily. */
  readonly dataUrl: string;
  /** Raw binary byte length. Guaranteed to be <= PASTE_MAX_BYTES. */
  byteLength: number;
  width: number;
  height: number;
}
export type ImageUploadPhase =
  | 'idle'
  | 'reading'
  | 'processing'
  | 'sending'
  | 'waitingHost'
  | 'completed'
  | 'error';

/** Which key bar button started an upload, so only that one shows its progress. */
export type UploadKind = 'image' | 'file';

export interface ImageUploadProgress {
  active: boolean;
  kind?: UploadKind;
  phase: ImageUploadPhase;
  ratio: number; // 0..1
  percent: number; // 0..100
  statusText: string;
  error?: string;
}

export const IDLE_IMAGE_UPLOAD_PROGRESS: ImageUploadProgress = {
  active: false,
  phase: 'idle',
  ratio: 0,
  percent: 0,
  statusText: '',
};

/**
 * Calculates proportional dimensions keeping aspect ratio intact,
 * capping the longest edge at `maxLongEdge` without upscaling smaller dimensions.
 */
export function calculateScaledDimensions(
  width: number,
  height: number,
  maxLongEdge = MAX_LONG_EDGE,
): { width: number; height: number } {
  if (width <= 0 || height <= 0) {
    return { width: Math.max(1, width), height: Math.max(1, height) };
  }
  const longEdge = Math.max(width, height);
  if (longEdge <= maxLongEdge) {
    return { width, height };
  }
  const scale = maxLongEdge / longEdge;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Calculates raw byte size of a Base64 string taking padding characters into account.
 */
export function getBase64ByteLength(base64: string): number {
  if (typeof base64 !== 'string' || base64.length === 0) return 0;
  const len = base64.length;
  let padding = 0;
  if (base64.endsWith('==')) padding = 2;
  else if (base64.endsWith('=')) padding = 1;
  const bytes = Math.floor((len * 3) / 4) - padding;
  return Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
}

/**
 * Base64 of bytes, for one upload slice. `btoa` only takes binary strings, so
 * the input crosses in pieces small enough for a spread call.
 */
export function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  const STEP = 0x8000;
  for (let i = 0; i < bytes.length; i += STEP) {
    binary += String.fromCharCode(...bytes.subarray(i, i + STEP));
  }
  return btoa(binary);
}

/**
 * Formats byte size into human-readable units (B, KB, MB) for display in modals.
 */
export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface DecodedSource {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup?: () => void;
}

/**
 * Decodes a raw image Blob using `createImageBitmap` where available (non-blocking offscreen decode),
 * falling back to HTML `Image` with object URL for environments or formats where ImageBitmap fails.
 * Applies EXIF orientation metadata where supported (`imageOrientation: 'from-image'`).
 */
async function decodeImageSource(blob: Blob): Promise<DecodedSource> {
  if (typeof createImageBitmap === 'function') {
    try {
      // EXIF orientation: 'from-image' automatically corrects photo rotation on mobile devices
      const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => {
          if (typeof bitmap.close === 'function') {
            bitmap.close();
          }
        },
      };
    } catch {
      try {
        const bitmap = await createImageBitmap(blob);
        return {
          source: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          cleanup: () => {
            if (typeof bitmap.close === 'function') {
              bitmap.close();
            }
          },
        };
      } catch {
        // Fall through to Image + onload fallback
      }
    }
  }

  return new Promise((resolve, reject) => {
    if (typeof Image === 'undefined') {
      return reject(new Error('Image decoding not supported in this environment'));
    }
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => {
      resolve({
        source: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        cleanup: () => {
          try {
            URL.revokeObjectURL(url);
          } catch {
            // Revoking an already revoked URL is harmless.
          }
        },
      });
    };
    img.onerror = () => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Revoking an already revoked URL is harmless.
      }
      reject(new Error('Failed to decode image source'));
    };
    img.src = url;
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mime: string,
  quality: number,
): Promise<Blob | null> {
  if (typeof canvas.toBlob !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), mime, quality);
    } catch {
      // Environments without working canvas.toBlob fall back to toDataURL.
      resolve(null);
    }
  });
}

async function blobToBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image blob'));
    reader.readAsArrayBuffer(blob);
  });
}

function createPreparedFromBytes(
  mime: string,
  bytes: Uint8Array,
  width: number,
  height: number,
): PreparedImagePaste {
  let cachedBase64: string | undefined;
  let cachedDataUrl: string | undefined;
  return {
    mime,
    bytes,
    byteLength: bytes.byteLength,
    width,
    height,
    get dataBase64(): string {
      cachedBase64 ??= encodeBase64(bytes);
      return cachedBase64;
    },
    get dataUrl(): string {
      cachedDataUrl ??= `data:${mime};base64,${this.dataBase64}`;
      return cachedDataUrl;
    },
  };
}

function createPreparedFromDataUrl(
  mime: string,
  dataBase64: string,
  dataUrl: string,
  byteLength: number,
  width: number,
  height: number,
): PreparedImagePaste {
  let cachedBytes: Uint8Array | undefined;
  return {
    mime,
    dataBase64,
    dataUrl,
    byteLength,
    width,
    height,
    get bytes(): Uint8Array {
      cachedBytes ??= decodeBase64(dataBase64);
      return cachedBytes;
    },
  };
}

async function exportCanvasViaBlob(
  canvas: HTMLCanvasElement,
  targetWidth: number,
  targetHeight: number,
  maxBytes: number,
): Promise<{ supported: boolean; result: PreparedImagePaste | null }> {
  const firstBlob = await canvasToBlob(canvas, 'image/webp', QUALITY_STEPS[0]);
  if (!firstBlob) return { supported: false, result: null };

  const webpSupported = firstBlob.type === 'image/webp';
  const preferredMime = webpSupported ? 'image/webp' : 'image/jpeg';

  for (let i = 0; i < QUALITY_STEPS.length; i++) {
    const candidate =
      i === 0 && webpSupported
        ? firstBlob
        : await canvasToBlob(canvas, preferredMime, QUALITY_STEPS[i]);
    if (!candidate || candidate.size === 0) continue;
    if (candidate.size <= maxBytes) {
      const bytes = await blobToBytes(candidate);
      return {
        supported: true,
        result: createPreparedFromBytes(preferredMime, bytes, targetWidth, targetHeight),
      };
    }
  }
  return { supported: true, result: null };
}

function exportCanvasViaDataUrl(
  canvas: HTMLCanvasElement,
  targetWidth: number,
  targetHeight: number,
  maxBytes: number,
): PreparedImagePaste | null {
  // Detect WebP export capability. Modern Chrome, Firefox, Safari 14+, Edge support WebP.
  // When unsupported, toDataURL falls back to 'image/png'.
  let preferredMime = 'image/webp';
  let firstWebpUrl: string | null = null;
  try {
    const probeUrl = canvas.toDataURL('image/webp', QUALITY_STEPS[0]);
    if (probeUrl?.startsWith('data:image/webp')) {
      firstWebpUrl = probeUrl;
    } else {
      preferredMime = 'image/jpeg';
    }
  } catch {
    preferredMime = 'image/jpeg';
  }

  for (let i = 0; i < QUALITY_STEPS.length; i++) {
    let dataUrl: string;
    if (i === 0 && firstWebpUrl !== null) {
      dataUrl = firstWebpUrl;
    } else {
      try {
        dataUrl = canvas.toDataURL(preferredMime, QUALITY_STEPS[i]);
      } catch {
        continue;
      }
    }

    if (!dataUrl?.startsWith('data:')) {
      continue;
    }

    const commaIdx = dataUrl.indexOf(',');
    const dataBase64 = commaIdx !== -1 ? dataUrl.slice(commaIdx + 1) : '';
    const byteLength = getBase64ByteLength(dataBase64);

    if (byteLength <= maxBytes) {
      return createPreparedFromDataUrl(
        preferredMime,
        dataBase64,
        dataUrl,
        byteLength,
        targetWidth,
        targetHeight,
      );
    }
  }

  // Even at the lowest quality threshold, the compressed image exceeds 3 MB limit.
  return null;
}

/**
 * Compresses and scales an image Blob down to <= 1568px long edge and <= 3 MB payload.
 *
 * Export preference:
 *   - Encodes directly to binary via `canvas.toBlob` so streaming uploads avoid
 *     Base64 encode/decode round trips, falling back to `toDataURL` when unavailable.
 *   - Attempts `image/webp` first with quality 0.85, falling back to `image/jpeg`
 *     when the browser cannot export WebP.
 *   - Steps down through [0.85, 0.7, 0.55, 0.4] if the output exceeds `maxBytes`,
 *     returning `null` if even 0.4 is too large.
 */
export async function compressAndPrepareImage(
  blob: Blob,
  maxLongEdge = MAX_LONG_EDGE,
  maxBytes = PASTE_MAX_BYTES,
): Promise<PreparedImagePaste | null> {
  if (!blob || blob.size === 0) {
    return null;
  }
  if (blob.type && !blob.type.startsWith('image/')) {
    return null;
  }

  let decoded: DecodedSource;
  try {
    decoded = await decodeImageSource(blob);
  } catch (err) {
    console.warn('Failed to decode image for paste:', err);
    return null;
  }

  try {
    const { width: targetWidth, height: targetHeight } = calculateScaledDimensions(
      decoded.width,
      decoded.height,
      maxLongEdge,
    );

    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return null;
    }

    ctx.drawImage(decoded.source, 0, 0, targetWidth, targetHeight);

    const viaBlob = await exportCanvasViaBlob(canvas, targetWidth, targetHeight, maxBytes);
    if (viaBlob.supported) {
      return viaBlob.result;
    }
    return exportCanvasViaDataUrl(canvas, targetWidth, targetHeight, maxBytes);
  } finally {
    decoded.cleanup?.();
  }
}

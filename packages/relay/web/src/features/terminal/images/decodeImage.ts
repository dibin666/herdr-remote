import type { DecodeTargetSize, ImageFormat } from './kittyProtocol';

/** Dimension and pixel guardrails so malformed payloads cannot OOM the tab. */
const MAX_IMAGE_EDGE_PX = 16_384;
const MAX_IMAGE_PIXELS = 64_000_000;
const MAX_INFLATED_BYTES = 64 * 1024 * 1024;

/**
 * Reads natural pixel dimensions from a PNG's fixed 24-byte IHDR header without
 * decoding pixels, so layout and visibility culling know the exact image box
 * synchronously.
 */
export function readPngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 24) return null;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a ||
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, 24);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width === 0 || height === 0) return null;
  return { width, height };
}

function computeResizeOptions(
  naturalWidth: number,
  naturalHeight: number,
  target?: DecodeTargetSize,
): ImageBitmapOptions | undefined {
  if (!target || naturalWidth <= 0 || naturalHeight <= 0) return undefined;
  const maxW = target.maxWidth && target.maxWidth > 0 ? target.maxWidth : naturalWidth;
  const maxH = target.maxHeight && target.maxHeight > 0 ? target.maxHeight : naturalHeight;
  if (naturalWidth <= maxW && naturalHeight <= maxH) return undefined;
  const scale = Math.min(maxW / naturalWidth, maxH / naturalHeight);
  return {
    resizeWidth: Math.max(1, Math.round(naturalWidth * scale)),
    resizeHeight: Math.max(1, Math.round(naturalHeight * scale)),
    resizeQuality: 'medium',
  };
}

async function createBitmap(
  source: ImageBitmapSource,
  resize?: ImageBitmapOptions,
): Promise<ImageBitmap> {
  if (!resize) return createImageBitmap(source);
  try {
    return await createImageBitmap(source, resize);
  } catch {
    // Older browsers or test doubles may not support resize options; decode natively.
    return createImageBitmap(source);
  }
}

/** Turns a Kitty graphics payload into a bitmap the image layer can draw. */
export async function decodeImage(
  bytes: Uint8Array,
  format: ImageFormat,
  target?: DecodeTargetSize,
): Promise<ImageBitmap> {
  const data = format.compressed ? await inflateBounded(bytes, MAX_INFLATED_BYTES) : bytes;
  if (format.format === 100) {
    const dims = readPngDimensions(data);
    if (
      dims &&
      (dims.width > MAX_IMAGE_EDGE_PX ||
        dims.height > MAX_IMAGE_EDGE_PX ||
        dims.width * dims.height > MAX_IMAGE_PIXELS)
    ) {
      throw new RangeError(`PNG dimensions ${dims.width}x${dims.height} exceed safe decode limit`);
    }
    const resize = dims ? computeResizeOptions(dims.width, dims.height, target) : undefined;
    return createBitmap(new Blob([data as BlobPart], { type: 'image/png' }), resize);
  }
  const { width, height } = format;
  const channels = format.format === 24 ? 3 : 4;
  if (
    !width ||
    !height ||
    width > MAX_IMAGE_EDGE_PX ||
    height > MAX_IMAGE_EDGE_PX ||
    width * height > MAX_IMAGE_PIXELS ||
    data.length < width * height * channels
  ) {
    throw new Error(`${data.length} bytes do not hold a ${width}x${height} image`);
  }
  const rgbaLen = width * height * 4;
  let rgba: Uint8ClampedArray<ArrayBuffer>;
  if (channels === 4 && data.buffer instanceof ArrayBuffer) {
    rgba = new Uint8ClampedArray(data.buffer, data.byteOffset, rgbaLen);
  } else {
    rgba = new Uint8ClampedArray(rgbaLen);
    if (channels === 4) {
      rgba.set(data.subarray(0, rgbaLen));
    } else {
      for (let src = 0, dst = 0; dst < rgbaLen; src += 3, dst += 4) {
        rgba[dst] = data[src];
        rgba[dst + 1] = data[src + 1];
        rgba[dst + 2] = data[src + 2];
        rgba[dst + 3] = 255;
      }
    }
  }
  const resize = computeResizeOptions(width, height, target);
  return createBitmap(new ImageData(rgba, width, height), resize);
}

async function inflateBounded(bytes: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream('deflate'));
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {
          // Ignore cancel error after tripping the decompression ceiling.
        });
        throw new RangeError('Decompressed Kitty image exceeds size limit');
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (parts.length === 0) return new Uint8Array(0);
  if (parts.length === 1) return parts[0];
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}

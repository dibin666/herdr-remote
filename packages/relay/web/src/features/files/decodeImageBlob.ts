// CSP-safe decoding of downloaded image blobs into an ImageBitmap for ImageLightbox.
//
// The relay serves the app under `img-src 'self' data:`, which blocks `blob:`
// object URLs. Raster formats decode straight through `createImageBitmap(blob)`,
// and SVGs (or engines where direct Blob decode fails) fall back to a `data:`
// URL drawn onto an Image/canvas before producing an ImageBitmap.

import { imageMimeForName } from './fileList';

const DEFAULT_SVG_WIDTH_PX = 800;
const DEFAULT_SVG_HEIGHT_PX = 600;

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image data'));
    reader.readAsDataURL(blob);
  });
}

function loadImageElement(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode image'));
    img.src = dataUrl;
  });
}

/** Turn a downloaded file blob into an ImageBitmap without violating `img-src 'self' data:`. */
export async function decodeImageBlob(blob: Blob, name: string): Promise<ImageBitmap> {
  const mime = imageMimeForName(name);
  const typed = blob.type === mime ? blob : new Blob([blob], { type: mime });
  const isSvg = mime === 'image/svg+xml';

  if (!isSvg && typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(typed, { imageOrientation: 'from-image' });
    } catch {
      try {
        return await createImageBitmap(typed);
      } catch {
        // Fall through to data-URL + Image fallback.
      }
    }
  }

  const dataUrl = await blobToDataUrl(typed);
  const img = await loadImageElement(dataUrl);
  const width = Math.max(1, img.naturalWidth || img.width || (isSvg ? DEFAULT_SVG_WIDTH_PX : 1));
  const height = Math.max(
    1,
    img.naturalHeight || img.height || (isSvg ? DEFAULT_SVG_HEIGHT_PX : 1),
  );

  if (typeof createImageBitmap !== 'function') {
    throw new Error('ImageBitmap is not supported in this browser');
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.drawImage(img, 0, 0, width, height);
    return createImageBitmap(canvas);
  }
  return createImageBitmap(img);
}

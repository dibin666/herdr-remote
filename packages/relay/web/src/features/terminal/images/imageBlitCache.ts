/**
 * LRU cache of downscaled full-image canvases for ImageLayer.
 *
 * Keyed by `(bitmap, fullDevW, fullDevH)` rather than per-crop `(sx, sy, sw, sh)`,
 * so scrolling an image past a pane border reuses the exact same scaled canvas
 * every frame instead of reallocating and rescaling on every scroll tick.
 */

export function releaseCanvas(canvas: HTMLCanvasElement): void {
  // Zeroing dimensions releases the GPU backing store immediately on mobile engines.
  canvas.width = 0;
  canvas.height = 0;
}

interface BlitCacheEntry {
  image: ImageBitmap;
  canvas: HTMLCanvasElement;
  bytes: number;
}

export class ImageBlitCache {
  private readonly entries = new Map<string, BlitCacheEntry>();
  private readonly keysByImage = new Map<ImageBitmap, Set<string>>();
  private readonly imageTags = new WeakMap<ImageBitmap, number>();
  private nextTag = 1;
  private totalBytes = 0;

  constructor(
    private readonly ownerDocument: Document,
    private readonly maxBytes: number,
  ) {}

  getOrCreate(
    image: ImageBitmap,
    devW: number,
    devH: number,
  ): { key: string; canvas: HTMLCanvasElement } | null {
    let tag = this.imageTags.get(image);
    if (!tag) {
      tag = this.nextTag;
      this.nextTag += 1;
      this.imageTags.set(image, tag);
    }
    const key = `${tag}:${devW}x${devH}`;
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.entries.set(key, existing);
      return { key, canvas: existing.canvas };
    }
    // Absorb ±2px rounding jitter when integer source cropping changes sy/sh on scroll.
    const existingKeys = this.keysByImage.get(image);
    if (existingKeys) {
      for (const candidateKey of existingKeys) {
        const candidate = this.entries.get(candidateKey);
        if (!candidate) continue;
        if (
          Math.abs(candidate.canvas.width - devW) <= 2 &&
          Math.abs(candidate.canvas.height - devH) <= 2
        ) {
          this.entries.delete(candidateKey);
          this.entries.set(candidateKey, candidate);
          return { key: candidateKey, canvas: candidate.canvas };
        }
      }
    }
    const canvas = this.ownerDocument.createElement('canvas');
    canvas.width = devW;
    canvas.height = devH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      releaseCanvas(canvas);
      return null;
    }
    ctx.drawImage(image, 0, 0, image.width, image.height, 0, 0, devW, devH);
    const bytes = devW * devH * 4;
    this.entries.set(key, { image, canvas, bytes });
    let keys = this.keysByImage.get(image);
    if (!keys) {
      keys = new Set();
      this.keysByImage.set(image, keys);
    }
    keys.add(key);
    this.totalBytes += bytes;
    return { key, canvas };
  }

  /** Drop blits belonging to bitmaps no placement references any more. */
  dropUnusedImages(liveImages: ReadonlySet<ImageBitmap>): void {
    for (const [image, keys] of [...this.keysByImage]) {
      if (liveImages.has(image)) continue;
      for (const key of keys) this.deleteKey(key);
      this.keysByImage.delete(image);
    }
  }

  /** Evict oldest unused blits until total GPU backing memory fits within `maxBytes`. */
  evictToBudget(usedKeys: ReadonlySet<string>): void {
    if (this.totalBytes <= this.maxBytes) return;
    for (const key of [...this.entries.keys()]) {
      if (this.totalBytes <= this.maxBytes) return;
      if (usedKeys.has(key)) continue;
      this.deleteKey(key);
    }
  }

  clear(): void {
    for (const entry of this.entries.values()) releaseCanvas(entry.canvas);
    this.entries.clear();
    this.keysByImage.clear();
    this.totalBytes = 0;
  }

  private deleteKey(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
    releaseCanvas(entry.canvas);
    const keys = this.keysByImage.get(entry.image);
    if (keys) {
      keys.delete(key);
      if (keys.size === 0) this.keysByImage.delete(entry.image);
    }
  }
}

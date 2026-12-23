import type { Terminal } from '@xterm/xterm';
import { measureCellDimensions } from '@/features/terminal/terminalFit';
import { ImageBlitCache, releaseCanvas } from './imageBlitCache';
import type { KittyGraphics } from './kittyGraphics';
import {
  type DecodedImage,
  isConstrainedDevice,
  type Placement,
  type VisibleImageDemand,
} from './kittyProtocol';

/** The on-screen box a placement draws into, in CSS pixels. */
export interface PlacementBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface HitImageResult<T extends DecodedImage> {
  imageId: number;
  image: T;
}

export interface ImageLayerOptions {
  /** True while Herdr is between `?2026h` and `?2026l`; holds draws to avoid flicker. */
  isSynchronizing?: () => boolean;
  /** Longest a frame is held back waiting for `?2026l`. */
  maxSyncHoldMs?: number;
  /** Blit cache GPU memory budget in bytes. */
  maxBlitBytes?: number;
}

/**
 * Where a placement lands on screen — the same box `draw` paints into.
 * `cols`/`rows` are cells to fill; an unset side follows the source aspect.
 */
export function placementBox(
  placement: Placement,
  image: DecodedImage,
  cellWidth: number,
  cellHeight: number,
  viewportY: number,
): PlacementBox {
  const sx = Math.min(placement.sx, image.width);
  const sy = Math.min(placement.sy, image.height);
  const sw = Math.min(placement.sw || image.width, image.width - sx);
  const sh = Math.min(placement.sh || image.height, image.height - sy);
  let dw = placement.cols * cellWidth;
  let dh = placement.rows * cellHeight;
  if (!dw && !dh) {
    dw = sw;
    dh = sh;
  } else if (!dw) {
    dw = sh > 0 ? (sw * dh) / sh : 0;
  } else if (!dh) {
    dh = sw > 0 ? (sh * dw) / sw : 0;
  }
  return {
    x: placement.col * cellWidth + placement.offsetX,
    y: (placement.line - viewportY) * cellHeight + placement.offsetY,
    w: dw,
    h: dh,
  };
}

/** The topmost image drawn under (`x`, `y`) in screen CSS pixels, if any. */
export function hitImage<T extends DecodedImage>(
  placements: Placement[],
  imageOf: (imageId: number) => T | null,
  cellWidth: number,
  cellHeight: number,
  viewportY: number,
  x: number,
  y: number,
  naturalSizeOf?: (imageId: number) => DecodedImage | null,
): T | null {
  return (
    hitImageEntry(placements, imageOf, cellWidth, cellHeight, viewportY, x, y, naturalSizeOf)
      ?.image ?? null
  );
}

/** Like `hitImage`, also returning the Kitty image id for pinning or full-res zoom. */
export function hitImageEntry<T extends DecodedImage>(
  placements: Placement[],
  imageOf: (imageId: number) => T | null,
  cellWidth: number,
  cellHeight: number,
  viewportY: number,
  x: number,
  y: number,
  naturalSizeOf?: (imageId: number) => DecodedImage | null,
): HitImageResult<T> | null {
  for (let i = placements.length - 1; i >= 0; i -= 1) {
    const placement = placements[i];
    const image = imageOf(placement.imageId);
    if (!image) continue;
    const size = naturalSizeOf?.(placement.imageId) ?? image;
    const box = placementBox(placement, size, cellWidth, cellHeight, viewportY);
    if (x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h) {
      return { imageId: placement.imageId, image };
    }
  }
  return null;
}

const DEFAULT_DESKTOP_BLIT_BYTES = 48 * 1024 * 1024;
const DEFAULT_MOBILE_BLIT_BYTES = 24 * 1024 * 1024;
const MAX_BLIT_EDGE_PX = 2_048;
const BLIT_DOWNSCALE_THRESHOLD = 1.25;
const DEFAULT_MAX_SYNC_HOLD_MS = 150;

/**
 * One canvas over the terminal's cells, holding every visible placement.
 * Herdr blanks the cells an image covers and draws it at z=0, above the text,
 * so the layer sits over the text canvas and under the selection and cursor.
 */
export class ImageLayer {
  private readonly canvas: HTMLCanvasElement;
  private readonly blitCache: ImageBlitCache;
  private frame = 0;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private syncHoldStartedAt: number | null = null;
  private drawn = false;
  private dirty = true;
  private lastKey = '';
  private readonly isSynchronizing: () => boolean;
  private readonly maxSyncHoldMs: number;

  static create(
    term: Terminal,
    graphics: KittyGraphics<ImageBitmap>,
    options: ImageLayerOptions = {},
  ): ImageLayer | null {
    const screen = term.element?.querySelector<HTMLElement>('.xterm-screen');
    if (!screen) return null;
    const canvas = screen.ownerDocument.createElement('canvas');
    let context: CanvasRenderingContext2D | null = null;
    try {
      context = canvas.getContext('2d');
    } catch {
      // No 2D canvas here: images stay undrawn, as they always were.
    }
    if (!context) return null;
    return new ImageLayer(screen, canvas, context, term, graphics, options);
  }

  private constructor(
    private readonly screen: HTMLElement,
    canvas: HTMLCanvasElement,
    private readonly context: CanvasRenderingContext2D,
    private readonly term: Terminal,
    private readonly graphics: KittyGraphics<ImageBitmap>,
    options: ImageLayerOptions,
  ) {
    this.canvas = canvas;
    this.isSynchronizing = options.isSynchronizing ?? (() => false);
    this.maxSyncHoldMs = options.maxSyncHoldMs ?? DEFAULT_MAX_SYNC_HOLD_MS;
    const maxBlitBytes =
      options.maxBlitBytes ??
      (isConstrainedDevice() ? DEFAULT_MOBILE_BLIT_BYTES : DEFAULT_DESKTOP_BLIT_BYTES);
    this.blitCache = new ImageBlitCache(screen.ownerDocument, maxBlitBytes);
    canvas.classList.add('xterm-image-layer');
    Object.assign(canvas.style, {
      position: 'absolute',
      left: '0',
      top: '0',
      zIndex: '1',
      pointerEvents: 'none',
    });
    screen.appendChild(canvas);
  }

  /** Marks the pixels stale; a change Herdr announced always repaints. */
  markDirty(): void {
    this.dirty = true;
  }

  /** Herdr closed a `?2026` frame: paint any held image updates right away. */
  flushHeld(): void {
    this.clearSyncHold();
    if (this.dirty || this.drawn || this.graphics.hasPlacements()) {
      this.schedule();
    }
  }

  /**
   * Redraws on the next frame; many changes in one frame draw once. Skips even
   * scheduling an rAF when nothing is drawn and no placements exist.
   */
  schedule(): void {
    if (!this.dirty && !this.drawn && !this.graphics.hasPlacements()) return;
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (this.isSynchronizing()) {
        const now = performance.now();
        if (this.syncHoldStartedAt === null) this.syncHoldStartedAt = now;
        const remaining = this.maxSyncHoldMs - (now - this.syncHoldStartedAt);
        if (remaining > 0) {
          if (!this.syncTimer) {
            this.syncTimer = setTimeout(() => {
              this.syncTimer = null;
              this.syncHoldStartedAt = null;
              this.schedule();
            }, remaining);
          }
          return;
        }
      }
      this.clearSyncHold();
      const { cellWidth, cellHeight } = measureCellDimensions(this.term);
      const viewportY = this.term.buffer.active.viewportY;
      const dpr = window.devicePixelRatio || 1;
      const key = `${viewportY}|${this.term.cols}x${this.term.rows}|${cellWidth}x${cellHeight}|${dpr}`;
      if (!this.dirty && key === this.lastKey) return;
      this.lastKey = key;
      this.dirty = false;
      this.draw(cellWidth, cellHeight, dpr, viewportY);
    });
  }

  /** The image under these client coordinates — the one a click would open. */
  hitAt(clientX: number, clientY: number): HitImageResult<ImageBitmap> | null {
    if (typeof this.screen.getBoundingClientRect !== 'function') return null;
    const rect = this.screen.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0) return null;
    const { cellWidth, cellHeight } = measureCellDimensions(this.term);
    return hitImageEntry(
      this.graphics.placements(),
      (imageId) => this.graphics.image(imageId),
      cellWidth,
      cellHeight,
      this.term.buffer.active.viewportY,
      x,
      y,
      (imageId) => this.graphics.naturalSize(imageId),
    );
  }

  dispose(): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.clearSyncHold();
    this.blitCache.clear();
    releaseCanvas(this.canvas);
    this.canvas.remove();
  }

  private clearSyncHold(): void {
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.syncHoldStartedAt = null;
  }

  private draw(cellWidth: number, cellHeight: number, dpr: number, viewportY: number): void {
    const placements = this.graphics.placements();
    if (!placements.length && !this.drawn) {
      this.graphics.syncVisible([]);
      this.blitCache.dropUnusedImages(new Set());
      return;
    }

    const width = cellWidth * this.term.cols;
    const height = cellHeight * this.term.rows;
    const deviceWidth = Math.round(width * dpr);
    const deviceHeight = Math.round(height * dpr);
    const { canvas, context } = this;
    if (canvas.width !== deviceWidth || canvas.height !== deviceHeight) {
      canvas.width = deviceWidth;
      canvas.height = deviceHeight;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, deviceWidth, deviceHeight);
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.drawn = false;

    const liveImages = new Set<ImageBitmap>();
    const usedBlitKeys = new Set<string>();
    const demands: VisibleImageDemand[] = [];

    for (const placement of placements) {
      const entry = this.graphics.imageEntry(placement.imageId);
      const natural = entry
        ? { width: entry.naturalWidth, height: entry.naturalHeight }
        : this.graphics.naturalSize(placement.imageId);

      if (!natural) {
        const approxY = (placement.line - viewportY) * cellHeight + placement.offsetY;
        const approxH = (placement.rows || this.term.rows) * cellHeight;
        const inViewport = approxY < height && approxY + approxH > 0;
        const nearViewport = approxY < height * 2 && approxY + approxH > -height;
        if (nearViewport) {
          demands.push({
            imageId: placement.imageId,
            targetWidth: Math.max(
              1,
              Math.round((placement.cols || this.term.cols) * cellWidth * dpr),
            ),
            targetHeight: Math.max(1, Math.round(approxH * dpr)),
            visible: inViewport,
          });
        }
        continue;
      }

      const sx = Math.min(placement.sx, natural.width);
      const sy = Math.min(placement.sy, natural.height);
      const sw = Math.min(placement.sw || natural.width, natural.width - sx);
      const sh = Math.min(placement.sh || natural.height, natural.height - sy);
      if (sw <= 0 || sh <= 0) continue;

      const box = placementBox(placement, natural, cellWidth, cellHeight, viewportY);
      if (box.w <= 0 || box.h <= 0) continue;
      const inViewport = box.y < height && box.y + box.h > 0 && box.x < width && box.x + box.w > 0;
      const nearViewport =
        box.y < height * 2 && box.y + box.h > -height && box.x < width && box.x + box.w > 0;

      // Full image device dimensions stay constant while scrolling clips sy/sh.
      const fullDevW = Math.max(1, Math.round(box.w * dpr * (natural.width / sw)));
      const fullDevH = Math.max(1, Math.round(box.h * dpr * (natural.height / sh)));

      if (nearViewport) {
        demands.push({
          imageId: placement.imageId,
          targetWidth: fullDevW,
          targetHeight: fullDevH,
          visible: inViewport,
        });
      }

      if (!entry) continue;
      const bitmap = entry.bitmap;
      liveImages.add(bitmap);
      if (!inViewport) continue;

      const drawnBlit = this.drawPlacement(
        context,
        bitmap,
        natural.width,
        natural.height,
        sx,
        sy,
        sw,
        sh,
        fullDevW,
        fullDevH,
        box,
      );
      if (drawnBlit) usedBlitKeys.add(drawnBlit);
      this.drawn = true;
    }

    this.graphics.syncVisible(demands);
    this.blitCache.dropUnusedImages(liveImages);
    this.blitCache.evictToBudget(usedBlitKeys);
  }

  private drawPlacement(
    context: CanvasRenderingContext2D,
    bitmap: ImageBitmap,
    naturalW: number,
    naturalH: number,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    fullDevW: number,
    fullDevH: number,
    box: PlacementBox,
  ): string | null {
    const needsDownscaleBlit =
      (bitmap.width > fullDevW * BLIT_DOWNSCALE_THRESHOLD ||
        bitmap.height > fullDevH * BLIT_DOWNSCALE_THRESHOLD) &&
      fullDevW <= MAX_BLIT_EDGE_PX &&
      fullDevH <= MAX_BLIT_EDGE_PX;

    if (needsDownscaleBlit) {
      const blit = this.blitCache.getOrCreate(bitmap, fullDevW, fullDevH);
      if (blit) {
        const bx = (sx / naturalW) * blit.canvas.width;
        const by = (sy / naturalH) * blit.canvas.height;
        const bw = (sw / naturalW) * blit.canvas.width;
        const bh = (sh / naturalH) * blit.canvas.height;
        context.drawImage(blit.canvas, bx, by, bw, bh, box.x, box.y, box.w, box.h);
        return blit.key;
      }
    }

    const scaleX = bitmap.width / naturalW;
    const scaleY = bitmap.height / naturalH;
    context.drawImage(
      bitmap,
      sx * scaleX,
      sy * scaleY,
      sw * scaleX,
      sh * scaleY,
      box.x,
      box.y,
      box.w,
      box.h,
    );
    return null;
  }
}

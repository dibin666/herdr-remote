import { describe, expect, it, vi } from 'vitest';
import { ImageBlitCache } from './imageBlitCache';
import { hitImage, hitImageEntry, placementBox } from './imageLayer';
import type { Placement } from './kittyProtocol';

const image = { width: 200, height: 100 };

const placement = (overrides: Partial<Placement> = {}): Placement => ({
  imageId: 1,
  col: 2,
  line: 5,
  cols: 10,
  rows: 4,
  sx: 0,
  sy: 0,
  sw: 0,
  sh: 0,
  offsetX: 0,
  offsetY: 0,
  z: 0,
  ...overrides,
});

describe('placementBox', () => {
  it('fills the cells the placement spans', () => {
    const box = placementBox(placement(), image, 8, 20, 0);
    expect(box).toEqual({ x: 16, y: 100, w: 80, h: 80 });
  });

  it('scrolls with the viewport like the layer draws', () => {
    const box = placementBox(placement(), image, 8, 20, 3);
    expect(box.y).toBe(40);
  });

  it('derives the missing axis from the source aspect', () => {
    // Rows only: the width follows the image's own shape.
    const box = placementBox(placement({ cols: 0, rows: 2 }), image, 8, 20, 0);
    expect(box.h).toBe(40);
    expect(box.w).toBe(80);
  });
});

describe('hitImage & hitImageEntry', () => {
  const imageOf = (id: number) => (id === 1 ? image : null);

  it('finds the image a click lands on', () => {
    const hit = hitImage([placement()], imageOf, 8, 20, 0, 20, 110);
    expect(hit).toBe(image);
  });

  it('misses beside the box', () => {
    expect(hitImage([placement()], imageOf, 8, 20, 0, 15, 110)).toBeNull();
    expect(hitImage([placement()], imageOf, 8, 20, 0, 20, 99)).toBeNull();
    expect(hitImage([placement()], imageOf, 8, 20, 0, 20, 181)).toBeNull();
  });

  it('hits the topmost placement where two overlap', () => {
    const upper = { width: 50, height: 50 };
    const lower = { width: 60, height: 60 };
    // `placements` arrives bottom layer first, sorted by z.
    const placements = [placement(), placement({ imageId: 2, z: 1 })];
    const of = (id: number) => (id === 2 ? upper : id === 1 ? lower : null);
    expect(hitImage(placements, of, 8, 20, 0, 20, 110)).toBe(upper);
    expect(hitImageEntry(placements, of, 8, 20, 0, 20, 110)).toEqual({
      imageId: 2,
      image: upper,
    });
  });

  it('skips placements whose pixels are not decoded yet', () => {
    expect(hitImage([placement()], () => null, 8, 20, 0, 20, 110)).toBeNull();
  });

  it('uses naturalSizeOf for aspect-derived geometry when decoded bitmap is downscaled', () => {
    // Natural 2000x1000 cropped to sw=1000, sh=1000 (square), decoded down to 256x128.
    const downscaled = { width: 256, height: 128 };
    const natural = { width: 2000, height: 1000 };
    const p = placement({ cols: 0, rows: 4, sx: 500, sy: 0, sw: 1000, sh: 1000 });
    // Square crop with rows=4 (80px tall) spans 80px wide -> x=16..96.
    const hit = hitImageEntry(
      [p],
      () => downscaled,
      8,
      20,
      0,
      90,
      110,
      () => natural,
    );
    expect(hit).toEqual({ imageId: 1, image: downscaled });
  });
});

describe('ImageBlitCache', () => {
  function makeMockDoc() {
    const canvases: Array<{ width: number; height: number; drawCalls: number }> = [];
    const doc = {
      createElement: vi.fn(() => {
        const record = { width: 0, height: 0, drawCalls: 0 };
        canvases.push(record);
        return {
          get width() {
            return record.width;
          },
          set width(v: number) {
            record.width = v;
          },
          get height() {
            return record.height;
          },
          set height(v: number) {
            record.height = v;
          },
          getContext: () => ({
            drawImage: () => {
              record.drawCalls += 1;
            },
          }),
        };
      }),
    } as unknown as Document;
    return { doc, canvases };
  }

  it('reuses the same canvas on identical size and ±2px crop-rounding jitter', () => {
    const { doc, canvases } = makeMockDoc();
    const cache = new ImageBlitCache(doc, 1024 * 1024);
    const bmp = { width: 2000, height: 1000 } as ImageBitmap;

    const first = cache.getOrCreate(bmp, 400, 200);
    const exact = cache.getOrCreate(bmp, 400, 200);
    const jittered = cache.getOrCreate(bmp, 401, 199);

    expect(first).not.toBeNull();
    expect(exact?.canvas).toBe(first?.canvas);
    expect(jittered?.canvas).toBe(first?.canvas);
    expect(canvases).toHaveLength(1);
    expect(canvases[0].drawCalls).toBe(1);
  });

  it('zeros canvas dimensions immediately on eviction and clear to free GPU memory', () => {
    const { doc, canvases } = makeMockDoc();
    // Budget fits only one 10x10 canvas (400 bytes).
    const cache = new ImageBlitCache(doc, 400);
    const bmp1 = { width: 100, height: 100 } as ImageBitmap;
    const bmp2 = { width: 100, height: 100 } as ImageBitmap;

    const e1 = cache.getOrCreate(bmp1, 10, 10);
    const e2 = cache.getOrCreate(bmp2, 10, 10);
    expect(e1 && e2).toBeTruthy();

    cache.evictToBudget(new Set([e2!.key]));
    expect(canvases[0].width).toBe(0);
    expect(canvases[0].height).toBe(0);
    expect(canvases[1].width).toBe(10);

    cache.clear();
    expect(canvases[1].width).toBe(0);
    expect(canvases[1].height).toBe(0);
  });
});

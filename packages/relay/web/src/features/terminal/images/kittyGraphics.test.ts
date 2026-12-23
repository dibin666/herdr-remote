import { describe, expect, it, vi } from 'vitest';
import { KittyGraphics } from './kittyGraphics';

const CURSOR = { col: 3, line: 10, viewportY: 0 };
const PNG_B64 = 'aGVsbG8='; // "hello" — contents don't matter to a stub decoder
// Interior chunks carry no padding; only the last may end in `=`.
const CHUNK_1 = 'aGVsbG8v';
const CHUNK_2 = 'aGVsbG8v';
const CHUNK_LAST = 'bGQ=';

interface StubBitmap {
  width: number;
  height: number;
  closed: boolean;
  close: () => void;
}

function makeBitmap(width = 4, height = 4): StubBitmap {
  const bitmap: StubBitmap = {
    width,
    height,
    closed: false,
    close() {
      bitmap.closed = true;
    },
  };
  return bitmap;
}

function makeGraphics() {
  const changes: number[] = [];
  const graphics = new KittyGraphics(
    async () => makeBitmap(4, 4),
    () => {
      changes.push(1);
    },
  );
  return { graphics, changes };
}

describe('KittyGraphics chunked transfers', () => {
  it('joins m=1 chunks before decoding', async () => {
    const { graphics } = makeGraphics();
    graphics.handle(`a=t,t=d,f=100,i=7,m=1;${CHUNK_1}`, CURSOR);
    graphics.handle(`m=1;${CHUNK_2}`, CURSOR);
    graphics.handle(`m=0;${CHUNK_LAST}`, CURSOR);
    await vi.waitFor(() => {
      expect(graphics.image(7)).not.toBeNull();
    });
    expect(graphics.image(7)?.width).toBe(4);
  });

  it('drops an interrupted transfer instead of feeding it a foreign command', async () => {
    const decode = vi.fn(async () => makeBitmap(4, 4));
    const graphics = new KittyGraphics(decode, () => {});
    graphics.handle(`a=t,t=d,f=100,i=7,m=1;${PNG_B64}`, CURSOR);
    // A placement command arriving mid-transfer is its own command, not data.
    graphics.handle('a=p,i=9,p=1,c=2,r=2;', CURSOR);
    // A new transfer starting while the old one was open replaces it cleanly.
    graphics.handle(`a=t,t=d,f=100,i=9;${PNG_B64}`, CURSOR);
    await vi.waitFor(() => {
      expect(graphics.image(9)).not.toBeNull();
    });
    expect(graphics.image(7)).toBeNull();
    expect(decode).toHaveBeenCalledTimes(1);
  });

  it('places and deletes placements the way Herdr drives them', async () => {
    const { graphics } = makeGraphics();
    graphics.handle(`a=t,t=d,f=100,i=7;${PNG_B64}`, CURSOR);
    graphics.handle('a=p,i=7,p=2,c=10,r=5;', CURSOR);
    expect(graphics.placements()).toHaveLength(1);
    expect(graphics.placements()[0]).toMatchObject({ imageId: 7, col: 3, line: 10 });
    graphics.handle('a=d,d=i,i=7,p=2;', CURSOR);
    expect(graphics.placements()).toHaveLength(0);
    await vi.waitFor(() => {
      expect(graphics.image(7)).not.toBeNull();
    });
  });

  it('forgets an image that fails to decode', async () => {
    const graphics = new KittyGraphics(
      async () => {
        throw new Error('bad png');
      },
      () => {},
    );
    graphics.handle(`a=t,t=d,f=100,i=7;${PNG_B64}`, CURSOR);
    graphics.handle('a=p,i=7,p=2,c=10,r=5;', CURSOR);
    await vi.waitFor(() => {
      expect(graphics.image(7)).toBeNull();
    });
    expect(graphics.placements()).toHaveLength(1);
  });
});

describe('KittyGraphics GPU memory lifecycle, concurrency, and selectors', () => {
  it('calls close() on replaced, deleted, reset, and stale async decoded bitmaps', async () => {
    const pendingResolvers: Array<(bmp: StubBitmap) => void> = [];
    const graphics = new KittyGraphics<StubBitmap>(
      () =>
        new Promise<StubBitmap>((resolve) => {
          pendingResolvers.push(resolve);
        }),
      () => {},
    );

    // 1. Transmit id=1 and complete decode.
    graphics.handle(`a=t,t=d,f=100,i=1;${PNG_B64}`, CURSOR);
    const bmp1 = makeBitmap(10, 10);
    pendingResolvers.shift()?.(bmp1);
    await vi.waitFor(() => expect(graphics.image(1)).toBe(bmp1));

    // 2. Replacing id=1 immediately closes bmp1.
    graphics.handle(`a=t,t=d,f=100,i=1;${PNG_B64}`, CURSOR);
    expect(bmp1.closed).toBe(true);
    const bmp1Stale = makeBitmap(10, 10);
    // Reset before the second decode finishes -> late decode must close itself!
    graphics.reset();
    pendingResolvers.shift()?.(bmp1Stale);
    await Promise.resolve();
    await Promise.resolve();
    expect(bmp1Stale.closed).toBe(true);
    expect(graphics.image(1)).toBeNull();

    // 3. Delete with uppercase selector (d=I) closes bitmap.
    graphics.handle(`a=T,t=d,f=100,i=2,p=1;${PNG_B64}`, CURSOR);
    const bmp2 = makeBitmap(10, 10);
    pendingResolvers.shift()?.(bmp2);
    await vi.waitFor(() => expect(graphics.image(2)).toBe(bmp2));
    graphics.handle('a=d,d=I,i=2;', CURSOR);
    expect(bmp2.closed).toBe(true);
    expect(graphics.image(2)).toBeNull();
  });

  it('defers close() while a bitmap is pinned for the lightbox and closes it on unpin', async () => {
    const { graphics } = makeGraphics();
    graphics.handle(`a=T,t=d,f=100,i=1,p=1;${PNG_B64}`, CURSOR);
    await vi.waitFor(() => expect(graphics.image(1)).not.toBeNull());
    const bmp = graphics.image(1) as StubBitmap;
    graphics.pin(bmp);

    // Deleting or resetting the store must NOT close the pinned bitmap while lightbox uses it.
    graphics.handle('a=d,d=A;', CURSOR);
    expect(bmp.closed).toBe(false);

    graphics.unpin(bmp);
    expect(bmp.closed).toBe(true);
  });

  it('evicts off-screen decoded bitmaps even when placed, then re-decodes on scroll-back', async () => {
    const created = new Map<number, StubBitmap[]>();
    let decodeCount = 0;
    const graphics = new KittyGraphics<StubBitmap>(
      async (bytes) => {
        decodeCount += 1;
        const id = bytes[0];
        const bmp = makeBitmap(10, 10); // 400 bytes decoded
        const list = created.get(id) ?? [];
        list.push(bmp);
        created.set(id, list);
        return bmp;
      },
      () => {},
      {
        // Only room for 2 decoded 10x10 bitmaps (800 bytes), while keeping sources.
        maxDecodedBytes: 800,
        maxSourceBytes: 64 * 1024,
        demandDriven: true,
      },
    );

    // Transmit and place 3 images with distinct 1-byte payloads (ids 1, 2, 3).
    for (const id of [1, 2, 3]) {
      const b64 = btoa(String.fromCharCode(id));
      graphics.handle(`a=T,t=d,f=100,i=${id},p=1,c=5,r=2;${b64}`, { col: 0, line: id * 10 });
    }
    expect(decodeCount).toBe(0); // demandDriven waits for syncVisible

    // Viewport shows images 1 and 2.
    graphics.syncVisible([
      { imageId: 1, targetWidth: 10, targetHeight: 10, visible: true },
      { imageId: 2, targetWidth: 10, targetHeight: 10, visible: true },
    ]);
    await vi.waitFor(() => {
      expect(graphics.image(1)).not.toBeNull();
      expect(graphics.image(2)).not.toBeNull();
    });
    const firstBmp1 = graphics.image(1) as StubBitmap;
    expect(firstBmp1.closed).toBe(false);

    // Scroll so 2 and 3 are visible (1 scrolled off-screen). Image 1's bitmap must evict + close!
    graphics.syncVisible([
      { imageId: 2, targetWidth: 10, targetHeight: 10, visible: true },
      { imageId: 3, targetWidth: 10, targetHeight: 10, visible: true },
    ]);
    await vi.waitFor(() => {
      expect(graphics.image(3)).not.toBeNull();
    });
    expect(firstBmp1.closed).toBe(true);
    expect(graphics.image(1)).toBeNull();
    // Placement for image 1 is still preserved for scroll-back!
    expect(graphics.placements()).toHaveLength(3);

    // Scroll back to image 1 -> seamlessly re-decodes from retained compact source!
    graphics.syncVisible([{ imageId: 1, targetWidth: 10, targetHeight: 10, visible: true }]);
    await vi.waitFor(() => {
      expect(graphics.image(1)).not.toBeNull();
    });
    expect(created.get(1)).toHaveLength(2);
  });

  it('bounds concurrent decodes and prioritizes visible images ahead of prefetched ones', async () => {
    let active = 0;
    let maxActive = 0;
    const order: number[] = [];
    const resolvers: Array<() => void> = [];

    const graphics = new KittyGraphics<StubBitmap>(
      (bytes) => {
        const id = bytes[0];
        order.push(id);
        active += 1;
        maxActive = Math.max(maxActive, active);
        return new Promise<StubBitmap>((resolve) => {
          resolvers.push(() => {
            active -= 1;
            resolve(makeBitmap(8, 8));
          });
        });
      },
      () => {},
      { maxConcurrentDecodes: 2, demandDriven: true },
    );

    for (const id of [1, 2, 3, 4]) {
      graphics.handle(`a=T,t=d,f=100,i=${id},p=1;${btoa(String.fromCharCode(id))}`, CURSOR);
    }

    // Request 1 & 2 as off-screen prefetch, 3 & 4 as visible.
    graphics.syncVisible([
      { imageId: 1, targetWidth: 8, targetHeight: 8, visible: false },
      { imageId: 2, targetWidth: 8, targetHeight: 8, visible: false },
      { imageId: 3, targetWidth: 8, targetHeight: 8, visible: true },
      { imageId: 4, targetWidth: 8, targetHeight: 8, visible: true },
    ]);

    // Visible images (3 & 4) must start BEFORE off-screen prefetches (1 & 2), capped at 2 active.
    expect(maxActive).toBe(2);
    expect(order).toEqual([3, 4]);
    while (resolvers.length > 0) {
      resolvers.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(maxActive).toBe(2);
    expect(order).toEqual([3, 4, 1, 2]);
  });

  it('supports extended Kitty delete selectors and skips redundant onChange notifications', async () => {
    const changes: number[] = [];
    const graphics = new KittyGraphics<StubBitmap>(
      async () => makeBitmap(4, 4),
      () => {
        changes.push(1);
      },
    );
    for (const id of [1, 2, 3, 4]) {
      graphics.handle(`a=t,t=d,f=100,i=${id};${PNG_B64}`, CURSOR);
    }
    await vi.waitFor(() => expect(graphics.image(4)).not.toBeNull());

    graphics.handle('a=p,i=1,p=1,c=4,r=2,z=0;', { col: 0, line: 0, viewportY: 0 });
    graphics.handle('a=p,i=2,p=1,c=4,r=2,z=5;', { col: 10, line: 4, viewportY: 0 });
    graphics.handle('a=p,i=3,p=1,c=4,r=2,z=0;', { col: 20, line: 8, viewportY: 0 });
    graphics.handle('a=p,i=4,p=1,c=4,r=2,z=0;', { col: 30, line: 12, viewportY: 0 });

    const beforeNoop = changes.length;
    // Re-placing identical geometry produces zero onChange.
    graphics.handle('a=p,i=1,p=1,c=4,r=2,z=0;', { col: 0, line: 0, viewportY: 0 });
    // Deleting non-existent id produces zero onChange.
    graphics.handle('a=d,d=i,i=999;', CURSOR);
    expect(changes.length).toBe(beforeNoop);

    // d=z deletes z=5 (image 2).
    graphics.handle('a=d,d=z,z=5;', CURSOR);
    expect(graphics.placements().map((p) => p.imageId)).toEqual([1, 3, 4]);

    // d=c deletes placement under cursor (col 1, line 1 -> image 1).
    graphics.handle('a=d,d=c;', { col: 1, line: 1, viewportY: 0 });
    expect(graphics.placements().map((p) => p.imageId)).toEqual([3, 4]);

    // d=R deletes id range 3..4 AND frees stored images.
    graphics.handle('a=d,d=R,x=3,y=4;', CURSOR);
    expect(graphics.placements()).toHaveLength(0);
    expect(graphics.image(3)).toBeNull();
    expect(graphics.image(4)).toBeNull();
  });

  it('upgrades downscaled bitmaps in decodeFullRes and returns null when already full-res', async () => {
    const graphics = new KittyGraphics<StubBitmap>(
      async (_bytes, format, target) => {
        const w = target?.maxWidth ? Math.min(format.width || 2000, target.maxWidth) : 2000;
        const h = target?.maxHeight ? Math.min(format.height || 1000, target.maxHeight) : 1000;
        return makeBitmap(w, h);
      },
      () => {},
      { demandDriven: true },
    );

    graphics.handle(`a=T,t=d,f=100,s=2000,v=1000,i=1,p=1;${PNG_B64}`, CURSOR);
    graphics.syncVisible([{ imageId: 1, targetWidth: 200, targetHeight: 100, visible: true }]);
    await vi.waitFor(() => expect(graphics.image(1)).not.toBeNull());
    expect(graphics.image(1)?.width).toBe(256);

    const full = await graphics.decodeFullRes(1);
    expect(full).not.toBeNull();
    expect(full?.width).toBe(2000);

    // When already decoded at full natural resolution, decodeFullRes returns null.
    graphics.syncVisible([{ imageId: 1, targetWidth: 2000, targetHeight: 1000, visible: true }]);
    await vi.waitFor(() => expect(graphics.image(1)?.width).toBe(2000));
    expect(await graphics.decodeFullRes(1)).toBeNull();
  });
});

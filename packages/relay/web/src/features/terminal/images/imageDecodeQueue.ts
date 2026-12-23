/**
 * Reference-counted bitmap pinning and bounded-concurrency priority decode
 * queue backing `KittyGraphics`.
 */

import {
  type DecodedImage,
  type DecodeTargetSize,
  mergeTargets,
  targetCovers,
} from './kittyProtocol';

/**
 * Tracks bitmaps currently displayed by ImageLightbox so eviction or deletion
 * defers `.close()` until the lightbox releases its pin.
 */
export class ImagePinPool<T extends DecodedImage> {
  private readonly pinnedCounts = new Map<T, number>();
  private readonly deferredCloses = new Set<T>();

  pin(bitmap: T): void {
    this.pinnedCounts.set(bitmap, (this.pinnedCounts.get(bitmap) ?? 0) + 1);
  }

  unpin(bitmap: T): void {
    const count = this.pinnedCounts.get(bitmap) ?? 0;
    if (count <= 1) {
      this.pinnedCounts.delete(bitmap);
      if (this.deferredCloses.delete(bitmap)) bitmap.close?.();
      return;
    }
    this.pinnedCounts.set(bitmap, count - 1);
  }

  release(bitmap: T | null): void {
    if (!bitmap) return;
    if ((this.pinnedCounts.get(bitmap) ?? 0) > 0) {
      this.deferredCloses.add(bitmap);
      return;
    }
    bitmap.close?.();
  }

  disposeAll(): void {
    for (const bitmap of this.deferredCloses) bitmap.close?.();
    this.deferredCloses.clear();
    this.pinnedCounts.clear();
  }
}

export interface QueuedDecode {
  priority: number;
  target?: DecodeTargetSize;
}

/** Priority queue capping concurrent async image decodes so UI frames stay smooth. */
export class ImageDecodeQueue {
  private readonly queued = new Map<number, QueuedDecode>();
  private active = 0;

  constructor(private readonly maxConcurrent: number) {}

  enqueue(id: number, priority: number, target?: DecodeTargetSize): void {
    const existing = this.queued.get(id);
    if (existing) {
      existing.priority = Math.max(existing.priority, priority);
      if (!target || (existing.target && !targetCovers(existing.target, target))) {
        existing.target = mergeTargets(existing.target, target);
      }
      return;
    }
    this.queued.set(id, { priority, target });
  }

  retainOnly(keepIds: ReadonlySet<number>): void {
    for (const id of [...this.queued.keys()]) {
      if (!keepIds.has(id)) this.queued.delete(id);
    }
  }

  delete(id: number): void {
    this.queued.delete(id);
  }

  clear(): void {
    this.queued.clear();
  }

  /**
   * Starts up to `maxConcurrent` jobs in priority order. `run` returns a
   * Promise if it actually launched an async decode, or null to skip the job.
   */
  pump(run: (id: number, job: QueuedDecode) => Promise<void> | null): void {
    while (this.active < this.maxConcurrent && this.queued.size > 0) {
      let bestId: number | null = null;
      let bestPriority = -1;
      for (const [id, item] of this.queued) {
        if (item.priority > bestPriority) {
          bestPriority = item.priority;
          bestId = id;
        }
      }
      if (bestId === null) return;
      const job = this.queued.get(bestId)!;
      this.queued.delete(bestId);
      const pending = run(bestId, job);
      if (!pending) continue;
      this.active += 1;
      void pending.finally(() => {
        this.active -= 1;
        this.pump(run);
      });
    }
  }
}

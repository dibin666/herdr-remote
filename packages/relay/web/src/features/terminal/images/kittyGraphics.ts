/**
 * Stateful Kitty graphics store with bounded concurrency decoding, two-tier
 * memory budgets (compact source RAM + decoded GPU bitmap LRU), explicit
 * `ImageBitmap.close()` lifecycle management, and lightbox pinning.
 */

import { decodeBase64String } from './base64Stream';
import { readPngDimensions } from './decodeImage';
import { ImageDecodeQueue, ImagePinPool } from './imageDecodeQueue';
import type { ExtractedKittyCommand } from './kittyApc';
import {
  bitmapSatisfiesTarget,
  type Cursor,
  type DecodedImage,
  type DecodeTargetSize,
  type ImageDecoder,
  type ImageEntry,
  isConstrainedDevice,
  type KittyKeys,
  KittyPlacementStore,
  kittyNum,
  MAX_LIGHTBOX_EDGE_PX,
  mergeVisibleDemands,
  normalizeTarget,
  type Placement,
  parseKittyControl,
  type StoredImage,
  targetCovers,
  type VisibleImageDemand,
} from './kittyProtocol';

export interface KittyGraphicsOptions {
  maxDecodedBytes?: number;
  maxSourceBytes?: number;
  maxConcurrentDecodes?: number;
  /**
   * When true (live browser ImageLayer), decode images on demand at display
   * scale based on `syncVisible`. When false (headless/tests), decode eagerly.
   */
  demandDriven?: boolean;
}

const DEFAULT_DESKTOP_DECODED_BYTES = 96 * 1024 * 1024;
const DEFAULT_MOBILE_DECODED_BYTES = 48 * 1024 * 1024;
const DEFAULT_DESKTOP_SOURCE_BYTES = 96 * 1024 * 1024;
const DEFAULT_MOBILE_SOURCE_BYTES = 48 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT_DECODES = 2;
const SUPPORTED_FORMATS = new Set([24, 32, 100]);

export class KittyGraphics<T extends DecodedImage> {
  private readonly images = new Map<number, StoredImage<T>>();
  /** Insertion-ordered LRU set of image ids currently holding a decoded bitmap. */
  private readonly decodedOrder = new Set<number>();
  private readonly placementStore = new KittyPlacementStore();
  private readonly visibleIds = new Set<number>();
  private readonly decodeQueue: ImageDecodeQueue;
  private readonly pins = new ImagePinPool<T>();
  private pending: { keys: KittyKeys; payload: string[] } | null = null;
  private nextAnonymous = -1;
  private generation = 0;
  private decodedBytesTotal = 0;
  private sourceBytesTotal = 0;

  private readonly maxDecodedBytes: number;
  private readonly maxSourceBytes: number;
  private demandDriven: boolean;

  constructor(
    private readonly decode: ImageDecoder<T>,
    private readonly onChange: () => void,
    options: KittyGraphicsOptions = {},
  ) {
    const mobile = isConstrainedDevice();
    this.maxDecodedBytes =
      options.maxDecodedBytes ??
      (mobile ? DEFAULT_MOBILE_DECODED_BYTES : DEFAULT_DESKTOP_DECODED_BYTES);
    this.maxSourceBytes =
      options.maxSourceBytes ??
      (mobile ? DEFAULT_MOBILE_SOURCE_BYTES : DEFAULT_DESKTOP_SOURCE_BYTES);
    this.decodeQueue = new ImageDecodeQueue(
      Math.max(1, options.maxConcurrentDecodes ?? DEFAULT_MAX_CONCURRENT_DECODES),
    );
    this.demandDriven = options.demandDriven ?? false;
  }

  setDemandDriven(enabled: boolean): void {
    this.demandDriven = enabled;
  }

  handleCommand(command: ExtractedKittyCommand, cursor: Cursor): void {
    const action = command.keys.get('a') ?? 't';
    if (action === 't' || action === 'T') {
      if (command.invalidPayload || command.payload === null) return;
      this.applyAction(action, command.keys, command.payload, cursor);
      return;
    }
    this.applyAction(action, command.keys, null, cursor);
  }

  handle(data: string, cursor: Cursor): void {
    const separator = data.indexOf(';');
    const control = separator === -1 ? data : data.slice(0, separator);
    const payload = separator === -1 ? '' : data.slice(separator + 1);
    const keys = parseKittyControl(control);

    if (this.pending) {
      const foreign = [...keys.keys()].some((key) => key !== 'm' && key !== 'q');
      if (foreign) {
        this.pending = null;
      } else {
        this.pending.payload.push(payload);
        if (keys.get('m') === '1') return;
        const { keys: first, payload: parts } = this.pending;
        this.pending = null;
        this.runString(first, parts.join(''), cursor);
        return;
      }
    }
    if (keys.get('m') === '1') {
      this.pending = { keys, payload: [payload] };
      return;
    }
    this.runString(keys, payload, cursor);
  }

  hasPlacements(): boolean {
    return this.placementStore.hasAny();
  }

  placements(): Placement[] {
    return this.placementStore.sorted();
  }

  naturalSize(id: number): { width: number; height: number } | null {
    const entry = this.images.get(id);
    if (!entry) return null;
    const width = entry.naturalWidth || entry.decoded?.width || 0;
    const height = entry.naturalHeight || entry.decoded?.height || 0;
    return width > 0 && height > 0 ? { width, height } : null;
  }

  image(id: number): T | null {
    return this.imageEntry(id)?.bitmap ?? null;
  }

  imageEntry(id: number): ImageEntry<T> | null {
    const entry = this.images.get(id);
    if (!entry?.decoded) return null;
    this.touchDecoded(id);
    return {
      bitmap: entry.decoded,
      naturalWidth: entry.naturalWidth || entry.decoded.width,
      naturalHeight: entry.naturalHeight || entry.decoded.height,
    };
  }

  syncVisible(demands: readonly VisibleImageDemand[]): void {
    this.visibleIds.clear();
    const merged = mergeVisibleDemands(demands);
    for (const demand of merged.values()) {
      if (demand.visible) this.visibleIds.add(demand.imageId);
    }
    if (this.demandDriven) this.decodeQueue.retainOnly(new Set(merged.keys()));
    for (const demand of merged.values()) {
      const entry = this.images.get(demand.imageId);
      if (!entry || entry.failed || !entry.source) continue;
      const target = normalizeTarget(
        entry.naturalWidth,
        entry.naturalHeight,
        demand.targetWidth,
        demand.targetHeight,
      );
      if (bitmapSatisfiesTarget(entry, target)) {
        this.touchDecoded(demand.imageId);
        continue;
      }
      if (entry.decodingTarget && targetCovers(entry.decodingTarget, target)) continue;
      this.decodeQueue.enqueue(demand.imageId, demand.visible ? 2 : 1, target);
    }
    this.decodeQueue.pump((jobId, job) => this.startDecodeJob(jobId, job.target));
    this.evictDecoded();
  }

  async decodeFullRes(id: number): Promise<T | null> {
    const entry = this.images.get(id);
    if (!entry?.source || entry.failed) return null;
    const fullTarget = { maxWidth: MAX_LIGHTBOX_EDGE_PX, maxHeight: MAX_LIGHTBOX_EDGE_PX };
    if (bitmapSatisfiesTarget(entry, fullTarget)) return null;
    try {
      return await this.decode(entry.source.bytes, entry.source.format, fullTarget);
    } catch {
      // Fall back to the already-displayed terminal bitmap if full-res decode fails.
      return null;
    }
  }

  pin(bitmap: T): void {
    this.pins.pin(bitmap);
  }

  unpin(bitmap: T): void {
    this.pins.unpin(bitmap);
  }

  clearPlacements(): void {
    if (!this.placementStore.clear()) return;
    this.visibleIds.clear();
    this.onChange();
  }

  reset(): void {
    this.generation += 1;
    this.decodeQueue.clear();
    this.visibleIds.clear();
    for (const entry of this.images.values()) this.pins.release(entry.decoded);
    this.images.clear();
    this.decodedOrder.clear();
    this.decodedBytesTotal = 0;
    this.sourceBytesTotal = 0;
    this.placementStore.clear();
    this.pending = null;
    this.onChange();
  }

  dispose(): void {
    this.reset();
    this.pins.disposeAll();
  }

  private runString(keys: KittyKeys, payload: string, cursor: Cursor): void {
    const action = keys.get('a') ?? 't';
    if (action === 't' || action === 'T') {
      let bytes: Uint8Array;
      try {
        bytes = decodeBase64String(payload);
      } catch {
        // A corrupt payload is one lost image, not a broken terminal.
        return;
      }
      this.applyAction(action, keys, bytes, cursor);
      return;
    }
    this.applyAction(action, keys, null, cursor);
  }

  private applyAction(
    action: string,
    keys: KittyKeys,
    bytes: Uint8Array | null,
    cursor: Cursor,
  ): void {
    if (action === 't' || action === 'T') {
      if (!bytes) return;
      const id = this.transmitBytes(keys, bytes);
      if (action === 'T' && id !== null) this.place(id, keys, cursor);
    } else if (action === 'p') {
      const id = kittyNum(keys, 'i');
      if (this.images.has(id)) this.place(id, keys, cursor);
    } else if (action === 'd') {
      this.delete(keys, cursor);
    }
  }

  private transmitBytes(keys: KittyKeys, bytes: Uint8Array): number | null {
    const medium = keys.get('t') ?? 'd';
    const format = kittyNum(keys, 'f') || 32;
    if (medium !== 'd' || !SUPPORTED_FORMATS.has(format)) return null;
    const id = kittyNum(keys, 'i') || this.nextAnonymous--;
    const compressed = keys.get('o') === 'z';
    let naturalWidth = kittyNum(keys, 's');
    let naturalHeight = kittyNum(keys, 'v');
    if (format === 100 && !compressed && (!naturalWidth || !naturalHeight)) {
      const dims = readPngDimensions(bytes);
      if (dims) {
        naturalWidth = dims.width;
        naturalHeight = dims.height;
      }
    }

    this.removeImage(id);
    const entry: StoredImage<T> = {
      id,
      decoded: null,
      decodedBytes: 0,
      decodedTarget: null,
      naturalWidth,
      naturalHeight,
      source: {
        bytes,
        format: { format, width: naturalWidth, height: naturalHeight, compressed },
      },
      sourceBytes: bytes.byteLength,
      decodingTarget: null,
      version: 0,
      failed: false,
    };
    this.images.set(id, entry);
    this.sourceBytesTotal += entry.sourceBytes;
    this.evictSources(id);

    if (!this.demandDriven) this.requestDecode(id, 1, undefined);
    else if (this.placementStore.isPlaced(id)) this.onChange();
    return id;
  }

  private place(imageId: number, keys: KittyKeys, cursor: Cursor): void {
    if (this.placementStore.place(imageId, keys, cursor)) this.onChange();
  }

  private delete(keys: KittyKeys, cursor: Cursor): void {
    const what = keys.get('d') ?? 'a';
    const selector = what.toLowerCase();
    const free = what === what.toUpperCase();
    const result = this.placementStore.deleteMatching(selector, keys, cursor);
    let changed = result.changed;
    const { touched } = result;

    if (free) {
      if (what === 'I' && !kittyNum(keys, 'p')) touched.add(kittyNum(keys, 'i'));
      if (what === 'A') for (const id of this.images.keys()) touched.add(id);
      if (what === 'R') {
        const minId = kittyNum(keys, 'x');
        const maxId = kittyNum(keys, 'y');
        for (const id of this.images.keys()) {
          if (id >= minId && id <= maxId) touched.add(id);
        }
      }
      for (const id of touched) {
        if (!this.placementStore.isPlaced(id) && this.removeImage(id)) changed = true;
      }
    }
    if (changed) this.onChange();
  }

  private requestDecode(id: number, priority: number, target?: DecodeTargetSize): void {
    const entry = this.images.get(id);
    if (!entry || entry.failed || !entry.source) return;
    if (entry.decodingTarget && targetCovers(entry.decodingTarget, target)) return;
    this.decodeQueue.enqueue(id, priority, target);
    this.decodeQueue.pump((jobId, job) => this.startDecodeJob(jobId, job.target));
  }

  private startDecodeJob(id: number, target?: DecodeTargetSize): Promise<void> | null {
    const entry = this.images.get(id);
    if (!entry || entry.failed || !entry.source) return null;
    if (bitmapSatisfiesTarget(entry, target)) return null;

    entry.version += 1;
    const requestedTarget = target ?? { maxWidth: Infinity, maxHeight: Infinity };
    entry.decodingTarget = requestedTarget;
    const version = entry.version;
    const generation = this.generation;
    const { bytes, format } = entry.source;

    return this.decode(bytes, format, target).then(
      (decoded) => {
        if (
          this.generation !== generation ||
          this.images.get(id) !== entry ||
          entry.version !== version
        ) {
          this.pins.release(decoded);
          return;
        }
        entry.decodingTarget = null;
        this.clearDecodedBitmap(entry);
        entry.decoded = decoded;
        entry.decodedTarget = requestedTarget;
        entry.decodedBytes = decoded.width * decoded.height * 4;
        if (!entry.naturalWidth || !entry.naturalHeight) {
          entry.naturalWidth = decoded.width;
          entry.naturalHeight = decoded.height;
        }
        this.decodedBytesTotal += entry.decodedBytes;
        this.touchDecoded(id);
        if (
          entry.source &&
          entry.source.format.format !== 100 &&
          !entry.source.format.compressed &&
          decoded.width >= entry.naturalWidth &&
          decoded.height >= entry.naturalHeight
        ) {
          this.clearSource(entry);
        }
        this.evictDecoded(id);
        this.onChange();
      },
      (error: unknown) => {
        if (
          this.generation === generation &&
          this.images.get(id) === entry &&
          entry.version === version
        ) {
          entry.decodingTarget = null;
          entry.failed = true;
          console.debug('Kitty graphics: image could not be decoded:', error);
          if (!entry.decoded) this.removeImage(id);
        }
      },
    );
  }

  private removeImage(id: number): boolean {
    const entry = this.images.get(id);
    if (!entry) return false;
    entry.version += 1;
    this.decodeQueue.delete(id);
    this.clearDecodedBitmap(entry);
    this.clearSource(entry);
    this.images.delete(id);
    return true;
  }

  private clearDecodedBitmap(entry: StoredImage<T>): void {
    if (!entry.decoded) return;
    this.pins.release(entry.decoded);
    this.decodedBytesTotal = Math.max(0, this.decodedBytesTotal - entry.decodedBytes);
    entry.decoded = null;
    entry.decodedBytes = 0;
    entry.decodedTarget = null;
    this.decodedOrder.delete(entry.id);
  }

  private clearSource(entry: StoredImage<T>): void {
    if (!entry.source) return;
    this.sourceBytesTotal = Math.max(0, this.sourceBytesTotal - entry.sourceBytes);
    entry.source = null;
    entry.sourceBytes = 0;
  }

  private touchDecoded(id: number): void {
    if (this.decodedOrder.has(id)) this.decodedOrder.delete(id);
    this.decodedOrder.add(id);
  }

  private evictDecoded(protectedId?: number): void {
    if (this.decodedBytesTotal <= this.maxDecodedBytes) return;
    const placedIds = this.placementStore.placedImageIds();
    for (const pass of [0, 1, 2]) {
      for (const id of [...this.decodedOrder]) {
        if (this.decodedBytesTotal <= this.maxDecodedBytes) return;
        if (id === protectedId) continue;
        if (pass === 0 && placedIds.has(id)) continue;
        if (pass === 1 && this.visibleIds.has(id)) continue;
        const entry = this.images.get(id);
        if (!entry) {
          this.decodedOrder.delete(id);
          continue;
        }
        this.clearDecodedBitmap(entry);
        if (!entry.source && !placedIds.has(id)) this.images.delete(id);
      }
    }
  }

  private evictSources(protectedId?: number): void {
    if (this.sourceBytesTotal <= this.maxSourceBytes) return;
    const placedIds = this.placementStore.placedImageIds();
    for (const pass of [0, 1, 2, 3]) {
      for (const [id, entry] of [...this.images]) {
        if (this.sourceBytesTotal <= this.maxSourceBytes) return;
        if (id === protectedId || !entry.source) continue;
        if (pass === 0 && placedIds.has(id)) continue;
        if (pass === 1 && this.visibleIds.has(id)) continue;
        if (pass === 2 && !entry.decoded) continue;
        this.clearSource(entry);
        if (!entry.decoded && !placedIds.has(id)) this.images.delete(id);
      }
    }
  }
}

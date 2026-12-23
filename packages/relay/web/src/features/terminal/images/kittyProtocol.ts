/** Shared types and pure helpers for Kitty graphics decoding, placement, and deletion. */

export type KittyKeys = Map<string, string>;

/** Pixels ready to draw; `ImageBitmap` in the browser. */
export interface DecodedImage {
  readonly width: number;
  readonly height: number;
  close?: () => void;
}

export interface DecodeTargetSize {
  maxWidth?: number;
  maxHeight?: number;
}

export interface ImageFormat {
  /** 24 (RGB), 32 (RGBA) or 100 (PNG). */
  format: number;
  /** Pixel size the sender declared; PNG carries its own. */
  width: number;
  height: number;
  compressed: boolean;
}

export type ImageDecoder<T extends DecodedImage> = (
  bytes: Uint8Array,
  format: ImageFormat,
  target?: DecodeTargetSize,
) => Promise<T>;

export interface Placement {
  imageId: number;
  /** Column and absolute buffer line of the top-left cell. */
  col: number;
  line: number;
  /** Cells to fill; 0 means follow the image's own size. */
  cols: number;
  rows: number;
  /** Source rectangle in natural image pixels; a width or height of 0 runs to the edge. */
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  /** Offset into the top-left cell, in pixels. */
  offsetX: number;
  offsetY: number;
  z: number;
}

export interface Cursor {
  col: number;
  line: number;
  /** Top absolute line currently shown in the viewport, for viewport-relative deletions. */
  viewportY?: number;
}

export interface ImageEntry<T extends DecodedImage> {
  readonly bitmap: T;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
}

export interface VisibleImageDemand {
  imageId: number;
  targetWidth: number;
  targetHeight: number;
  visible: boolean;
}

const MAX_DISPLAY_EDGE_PX = 2_048;
export const MAX_LIGHTBOX_EDGE_PX = 4_096;

export interface StoredImage<T extends DecodedImage> {
  id: number;
  decoded: T | null;
  decodedBytes: number;
  decodedTarget: DecodeTargetSize | null;
  naturalWidth: number;
  naturalHeight: number;
  source: { bytes: Uint8Array; format: ImageFormat } | null;
  sourceBytes: number;
  decodingTarget: DecodeTargetSize | null;
  version: number;
  failed: boolean;
}

export function parseKittyControl(control: string): KittyKeys {
  const keys: KittyKeys = new Map();
  if (!control) return keys;
  for (const pair of control.split(',')) {
    const eq = pair.indexOf('=');
    if (eq > 0) keys.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  return keys;
}

export function kittyNum(keys: KittyKeys, key: string): number {
  const value = Number(keys.get(key));
  return Number.isFinite(value) ? value : 0;
}

export function isConstrainedDevice(): boolean {
  if (typeof navigator !== 'undefined') {
    const mem = (navigator as { deviceMemory?: number }).deviceMemory;
    if (typeof mem === 'number' && mem <= 4) return true;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia('(pointer: coarse)').matches;
    } catch {
      // MatchMedia unavailable in minimal test environments.
    }
  }
  return false;
}

function bucketEdge(px: number): number {
  if (px <= 256) return 256;
  if (px <= 512) return 512;
  if (px <= 768) return 768;
  if (px <= 1_024) return 1_024;
  if (px <= 1_536) return 1_536;
  return MAX_DISPLAY_EDGE_PX;
}

export function normalizeTarget(
  naturalWidth: number,
  naturalHeight: number,
  targetWidth: number,
  targetHeight: number,
): DecodeTargetSize | undefined {
  const maxW = bucketEdge(Math.max(1, Math.ceil(targetWidth)));
  const maxH = bucketEdge(Math.max(1, Math.ceil(targetHeight)));
  if (naturalWidth > 0 && naturalHeight > 0 && naturalWidth <= maxW && naturalHeight <= maxH) {
    return undefined;
  }
  return { maxWidth: maxW, maxHeight: maxH };
}

function expectedDecodedSize(
  natW: number,
  natH: number,
  target?: DecodeTargetSize,
): { width: number; height: number } {
  if (!target || natW <= 0 || natH <= 0) return { width: natW, height: natH };
  const maxW = target.maxWidth && target.maxWidth > 0 ? target.maxWidth : natW;
  const maxH = target.maxHeight && target.maxHeight > 0 ? target.maxHeight : natH;
  if (natW <= maxW && natH <= maxH) return { width: natW, height: natH };
  const scale = Math.min(maxW / natW, maxH / natH);
  return {
    width: Math.max(1, Math.round(natW * scale)),
    height: Math.max(1, Math.round(natH * scale)),
  };
}

export function targetCovers(existing: DecodeTargetSize, requested?: DecodeTargetSize): boolean {
  const reqW = requested?.maxWidth ?? Infinity;
  const reqH = requested?.maxHeight ?? Infinity;
  return (existing.maxWidth ?? Infinity) >= reqW && (existing.maxHeight ?? Infinity) >= reqH;
}

export function bitmapSatisfiesTarget(
  entry: StoredImage<DecodedImage>,
  target?: DecodeTargetSize,
): boolean {
  if (!entry.decoded) return false;
  if (entry.decodedTarget && targetCovers(entry.decodedTarget, target)) return true;
  const natW = entry.naturalWidth || entry.decoded.width;
  const natH = entry.naturalHeight || entry.decoded.height;
  const expected = expectedDecodedSize(natW, natH, target);
  return entry.decoded.width >= expected.width - 1 && entry.decoded.height >= expected.height - 1;
}

export function mergeVisibleDemands(
  demands: readonly VisibleImageDemand[],
): Map<number, VisibleImageDemand> {
  const merged = new Map<number, VisibleImageDemand>();
  for (const demand of demands) {
    const prev = merged.get(demand.imageId);
    if (!prev) {
      merged.set(demand.imageId, { ...demand });
    } else {
      prev.targetWidth = Math.max(prev.targetWidth, demand.targetWidth);
      prev.targetHeight = Math.max(prev.targetHeight, demand.targetHeight);
      prev.visible = prev.visible || demand.visible;
    }
  }
  return merged;
}

export function mergeTargets(
  a?: DecodeTargetSize,
  b?: DecodeTargetSize,
): DecodeTargetSize | undefined {
  if (!a || !b) return undefined;
  return {
    maxWidth: a.maxWidth && b.maxWidth ? Math.max(a.maxWidth, b.maxWidth) : undefined,
    maxHeight: a.maxHeight && b.maxHeight ? Math.max(a.maxHeight, b.maxHeight) : undefined,
  };
}

function samePlacement(a: Placement, b: Placement): boolean {
  return (
    a.imageId === b.imageId &&
    a.col === b.col &&
    a.line === b.line &&
    a.cols === b.cols &&
    a.rows === b.rows &&
    a.sx === b.sx &&
    a.sy === b.sy &&
    a.sw === b.sw &&
    a.sh === b.sh &&
    a.offsetX === b.offsetX &&
    a.offsetY === b.offsetY &&
    a.z === b.z
  );
}

function matchesDelete(
  selector: string,
  key: string,
  placement: Placement,
  keys: KittyKeys,
  cursor: Cursor,
): boolean {
  if (selector === 'a') return true;
  if (selector === 'i') {
    const imageId = kittyNum(keys, 'i');
    const placementId = kittyNum(keys, 'p');
    return placement.imageId === imageId && (!placementId || key === `${imageId}:${placementId}`);
  }
  const x = kittyNum(keys, 'x');
  const y = kittyNum(keys, 'y');
  if (selector === 'r') return placement.imageId >= x && placement.imageId <= y;
  if (selector === 'z') return placement.z === kittyNum(keys, 'z');
  const cols = Math.max(1, placement.cols);
  const rows = Math.max(1, placement.rows);
  const viewportY = cursor.viewportY ?? 0;
  if (selector === 'c') {
    return (
      cursor.col >= placement.col &&
      cursor.col < placement.col + cols &&
      cursor.line >= placement.line &&
      cursor.line < placement.line + rows
    );
  }
  if (selector === 'p') {
    const col = x - 1;
    const line = viewportY + y - 1;
    return (
      col >= placement.col &&
      col < placement.col + cols &&
      line >= placement.line &&
      line < placement.line + rows
    );
  }
  if (selector === 'x') return x - 1 >= placement.col && x - 1 < placement.col + cols;
  if (selector === 'y') {
    const line = viewportY + y - 1;
    return line >= placement.line && line < placement.line + rows;
  }
  return false;
}

const MAX_PLACEMENTS = 2_000;

/** Ordered placement table with cached z-sorted snapshot and Kitty deletion selectors. */
export class KittyPlacementStore {
  private readonly byKey = new Map<string, Placement>();
  private sortedCache: Placement[] | null = null;
  private nextAnonymous = -1;

  hasAny(): boolean {
    return this.byKey.size > 0;
  }

  sorted(): Placement[] {
    if (!this.sortedCache) {
      this.sortedCache = [...this.byKey.values()].sort((a, b) => a.z - b.z);
    }
    return this.sortedCache;
  }

  isPlaced(imageId: number): boolean {
    for (const placement of this.byKey.values()) {
      if (placement.imageId === imageId) return true;
    }
    return false;
  }

  placedImageIds(): Set<number> {
    const ids = new Set<number>();
    for (const placement of this.byKey.values()) ids.add(placement.imageId);
    return ids;
  }

  place(imageId: number, keys: KittyKeys, cursor: Cursor): boolean {
    const placementId = kittyNum(keys, 'p');
    const key = placementId ? `${imageId}:${placementId}` : `${imageId}:${this.nextAnonymous--}`;
    const next: Placement = {
      imageId,
      col: cursor.col,
      line: cursor.line,
      cols: kittyNum(keys, 'c'),
      rows: kittyNum(keys, 'r'),
      sx: kittyNum(keys, 'x'),
      sy: kittyNum(keys, 'y'),
      sw: kittyNum(keys, 'w'),
      sh: kittyNum(keys, 'h'),
      offsetX: kittyNum(keys, 'X'),
      offsetY: kittyNum(keys, 'Y'),
      z: kittyNum(keys, 'z'),
    };
    const existing = this.byKey.get(key);
    if (existing && samePlacement(existing, next)) return false;
    if (existing) this.byKey.delete(key);
    this.byKey.set(key, next);
    while (this.byKey.size > MAX_PLACEMENTS) {
      const oldestKey = this.byKey.keys().next().value;
      if (oldestKey === undefined) break;
      this.byKey.delete(oldestKey);
    }
    this.sortedCache = null;
    return true;
  }

  deleteMatching(
    selector: string,
    keys: KittyKeys,
    cursor: Cursor,
  ): { changed: boolean; touched: Set<number> } {
    const touched = new Set<number>();
    let changed = false;
    for (const [key, placement] of this.byKey) {
      if (!matchesDelete(selector, key, placement, keys, cursor)) continue;
      this.byKey.delete(key);
      touched.add(placement.imageId);
      changed = true;
    }
    if (changed) this.sortedCache = null;
    return { changed, touched };
  }

  clear(): boolean {
    if (!this.byKey.size) return false;
    this.byKey.clear();
    this.sortedCache = null;
    return true;
  }
}

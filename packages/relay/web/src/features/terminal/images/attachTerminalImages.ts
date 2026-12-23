import type { Terminal } from '@xterm/xterm';
import { decodeImage } from './decodeImage';
import { type HitImageResult, ImageLayer } from './imageLayer';
import { createKittyApcExtractor, KITTY_GRAPHICS_OSC } from './kittyApc';
import { KittyGraphics } from './kittyGraphics';
import type { Cursor, ImageDecoder, Placement } from './kittyProtocol';

export type TerminalImageHit = HitImageResult<ImageBitmap>;

export interface AttachTerminalImagesOptions {
  /** True while Herdr is between `?2026h` and `?2026l`. */
  isSynchronizing?: () => boolean;
}

export interface TerminalImages {
  /** Pass every output chunk through this before `term.write`. */
  rewrite(chunk: Uint8Array): Uint8Array;
  /** What is placed on screen now, bottom layer first. */
  placements(): Placement[];
  /** The image a click at these client coordinates would land on. */
  imageAt(clientX: number, clientY: number): ImageBitmap | null;
  /** The image and Kitty id under these client coordinates, for lightbox pinning & full-res zoom. */
  imageEntryAt(clientX: number, clientY: number): TerminalImageHit | null;
  /** Pin a bitmap so eviction/deletion defers `.close()` while ImageLightbox uses it. */
  pinImage(image: ImageBitmap): void;
  /** Release a lightbox pin. */
  unpinImage(image: ImageBitmap): void;
  /** Decode a higher-resolution copy for ImageLightbox if the display bitmap was downscaled. */
  decodeFullRes(imageId: number): Promise<ImageBitmap | null>;
  /** Herdr finished a `?2026` synchronized frame: paint any held image updates. */
  flushHeld(): void;
  /** A new session: forget every image. */
  reset(): void;
  dispose(): void;
}

interface Disposable {
  dispose(): void;
}

const MAX_SAVED_CURSORS = 64;

/**
 * Draws the images Herdr sends as Kitty graphics. Without a parser to hook
 * (the test double), output passes through untouched and images stay
 * undrawn, as xterm alone leaves them.
 */
export function attachTerminalImages(
  term: Terminal,
  decode: ImageDecoder<ImageBitmap> = decodeImage,
  options: AttachTerminalImagesOptions = {},
): TerminalImages {
  if (typeof term.parser?.registerOscHandler !== 'function') {
    return {
      rewrite: (chunk) => chunk,
      placements: () => [],
      imageAt: () => null,
      imageEntryAt: () => null,
      pinImage: () => {},
      unpinImage: () => {},
      decodeFullRes: async () => null,
      flushHeld: () => {},
      reset: () => {},
      dispose: () => {},
    };
  }
  let layer: ImageLayer | null = null;
  const graphics = new KittyGraphics(decode, () => {
    layer?.markDirty();
    layer?.schedule();
  });
  layer = ImageLayer.create(term, graphics, {
    isSynchronizing: options.isSynchronizing,
  });
  // Only defer decoding to viewport visibility when a live ImageLayer drives it.
  if (layer) graphics.setDemandDriven(true);

  const extractor = createKittyApcExtractor();
  const savedCursors = new Map<number, Cursor>();

  const currentCursor = (): Cursor => {
    const active = term.buffer.active;
    return {
      col: active.cursorX,
      line: active.baseY + active.cursorY,
      viewportY: active.viewportY,
    };
  };

  const disposables: Disposable[] = [
    term.parser.registerOscHandler(KITTY_GRAPHICS_OSC, (data) => {
      // Runs mid-parse on the tiny marker, so the cursor is exactly where Herdr put it.
      if (data.startsWith('c')) {
        const slot = Number(data.slice(1));
        if (Number.isInteger(slot) && slot > 0) {
          if (savedCursors.size >= MAX_SAVED_CURSORS) savedCursors.clear();
          savedCursors.set(slot, currentCursor());
        }
        return true;
      }
      const id = Number(data);
      if (Number.isInteger(id) && id > 0) {
        const command = extractor.take(id);
        if (!command) return true;
        let cursor = currentCursor();
        if (command.cursorSlot !== undefined) {
          const captured = savedCursors.get(command.cursorSlot);
          savedCursors.delete(command.cursorSlot);
          if (captured) cursor = captured;
        }
        graphics.handleCommand(command, cursor);
        return true;
      }
      // Fallback for any direct string OSC payloads.
      graphics.handle(data, currentCursor());
      return true;
    }),
    term.buffer.onBufferChange(() => graphics.clearPlacements()),
  ];

  // Full terminal reset (RIS, `ESC c`) clears graphics state per Kitty spec.
  if (typeof term.parser.registerEscHandler === 'function') {
    disposables.push(
      term.parser.registerEscHandler({ final: 'c' }, () => {
        extractor.reset();
        savedCursors.clear();
        graphics.reset();
        return false;
      }),
    );
  }
  // Scrolling, resizing and a new font all repaint rows; images follow them.
  if (layer && typeof term.onRender === 'function') {
    disposables.push(term.onRender(() => layer?.schedule()));
  }

  return {
    rewrite: (chunk) => extractor.extract(chunk),
    placements: () => graphics.placements(),
    imageAt: (clientX, clientY) => layer?.hitAt(clientX, clientY)?.image ?? null,
    imageEntryAt: (clientX, clientY) => layer?.hitAt(clientX, clientY) ?? null,
    pinImage: (image) => graphics.pin(image),
    unpinImage: (image) => graphics.unpin(image),
    decodeFullRes: (imageId) => graphics.decodeFullRes(imageId),
    flushHeld: () => layer?.flushHeld(),
    reset: () => {
      extractor.reset();
      savedCursors.clear();
      graphics.reset();
    },
    dispose: () => {
      for (const disposable of disposables) disposable.dispose();
      extractor.reset();
      savedCursors.clear();
      graphics.dispose();
      layer?.dispose();
      layer = null;
    },
  };
}

/**
 * Streaming out-of-band Kitty graphics APC extractor.
 *
 * Strips `ESC _ G <control>;<payload> ESC \` sequences BEFORE `term.write`,
 * decodes base64 incrementally into binary `Uint8Array` payloads, coalesces
 * chunked (`m=1`..`m=0`) transfers, discards unsupported media (`t=f`/`t=t`/`t=s`)
 * on the fly, and emits only a tiny private OSC marker (`ESC ] 5522771;<id> ESC \`)
 * into xterm's stream so in-band ordering and exact cursor placement stay intact
 * without feeding megabytes of base64 through xterm's UTF-32/string OSC parser.
 */

import { StreamingBase64Decoder } from './base64Stream';
import { type KittyKeys, parseKittyControl } from './kittyProtocol';

/** An OSC number nothing else uses; the bytes never leave this browser. */
export const KITTY_GRAPHICS_OSC = 5_522_771;

const ESC = 0x1b;
const APC = 0x5f; // `_`
const GRAPHICS = 0x47; // `G`
const SEMICOLON = 0x3b; // `;`
const BACKSLASH = 0x5c; // `\`
const CAN = 0x18;
const SUB = 0x1a;

const MAX_CONTROL_BYTES = 4_096;
/** Safety ceiling per single Kitty image transfer to prevent OOM on corrupt streams. */
const MAX_KITTY_PAYLOAD_BYTES = 64 * 1024 * 1024;
const SUPPORTED_FORMATS = new Set([24, 32, 100]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const ESC_BYTE = new Uint8Array([ESC]);
const ESC_APC_BYTES = new Uint8Array([ESC, APC]);

export interface ExtractedKittyCommand {
  keys: KittyKeys;
  /** Decoded binary bytes for `a=t`/`a=T`, or null for control-only / failed transfers. */
  payload: Uint8Array | null;
  /** True when the base64 payload was malformed or exceeded the transfer ceiling. */
  invalidPayload: boolean;
  /** Saved cursor slot captured when a chunked `a=T,m=1` transfer began. */
  cursorSlot?: number;
}

export interface KittyApcExtractor {
  /** Strip Kitty APC payloads from `chunk`, emitting tiny OSC markers in-band. */
  extract(chunk: Uint8Array): Uint8Array;
  /** Consume the extracted command for an OSC token emitted by `extract`. */
  take(id: number): ExtractedKittyCommand | null;
  /** Discard all buffered state and queued commands (session reset / dispose). */
  reset(): void;
}

function isContinuationKeys(keys: KittyKeys): boolean {
  for (const key of keys.keys()) {
    if (key !== 'm' && key !== 'q') return false;
  }
  return true;
}

function wantsPayloadFor(keys: KittyKeys): boolean {
  const action = keys.get('a') ?? 't';
  if (action !== 't' && action !== 'T') return false;
  const medium = keys.get('t') ?? 'd';
  const format = Number(keys.get('f')) || 32;
  return medium === 'd' && SUPPORTED_FORMATS.has(format);
}

function encodeMarker(body: string): Uint8Array {
  return textEncoder.encode(`\x1b]${KITTY_GRAPHICS_OSC};${body}\x1b\\`);
}

enum State {
  Normal = 0,
  AfterEsc = 1,
  AfterApc = 2,
  InControl = 3,
  InPayload = 4,
  InControlEsc = 5,
  InPayloadEsc = 6,
}

interface PendingTransfer {
  keys: KittyKeys;
  decoder: StreamingBase64Decoder | null;
  discard: boolean;
  cursorSlot?: number;
}

export function createKittyApcExtractor(
  maxPayloadBytes = MAX_KITTY_PAYLOAD_BYTES,
): KittyApcExtractor {
  let state = State.Normal;
  const commands = new Map<number, ExtractedKittyCommand>();
  let nextId = 1;
  let nextCursorSlot = 1;

  let controlParts: Uint8Array[] = [];
  let controlLen = 0;
  let currentKeys: KittyKeys | null = null;
  let currentIsContinuation = false;
  let activeDecoder: StreamingBase64Decoder | null = null;
  let discardPayload = false;
  let pendingTransfer: PendingTransfer | null = null;

  const resetCurrentApc = () => {
    controlParts = [];
    controlLen = 0;
    currentKeys = null;
    currentIsContinuation = false;
    activeDecoder = null;
    discardPayload = false;
  };

  const reset = () => {
    state = State.Normal;
    commands.clear();
    pendingTransfer = null;
    resetCurrentApc();
  };

  const parseCollectedControl = (): KittyKeys => {
    if (controlLen === 0) return new Map();
    if (controlParts.length === 1) return parseKittyControl(textDecoder.decode(controlParts[0]));
    return parseKittyControl(textDecoder.decode(concat(controlParts)));
  };

  const beginPayload = (outParts: Uint8Array[]) => {
    const keys = parseCollectedControl();
    controlParts = [];
    controlLen = 0;
    currentKeys = keys;

    if (pendingTransfer) {
      if (isContinuationKeys(keys)) {
        currentIsContinuation = true;
        discardPayload = pendingTransfer.discard;
        activeDecoder = pendingTransfer.decoder;
        return;
      }
      // A foreign command interrupts any open chunked transfer cleanly.
      pendingTransfer = null;
    }

    currentIsContinuation = false;
    const isChunked = keys.get('m') === '1';
    const wants = wantsPayloadFor(keys);
    if (isChunked) {
      if (wants) {
        const decoder = new StreamingBase64Decoder(maxPayloadBytes);
        let cursorSlot: number | undefined;
        if ((keys.get('a') ?? 't') === 'T') {
          cursorSlot = nextCursorSlot;
          nextCursorSlot += 1;
          outParts.push(encodeMarker(`c${cursorSlot}`));
        }
        pendingTransfer = { keys, decoder, discard: false, cursorSlot };
        activeDecoder = decoder;
        discardPayload = false;
      } else {
        pendingTransfer = { keys, decoder: null, discard: true };
        activeDecoder = null;
        discardPayload = true;
      }
      return;
    }

    activeDecoder = wants ? new StreamingBase64Decoder(maxPayloadBytes) : null;
    discardPayload = !wants;
  };

  const emitCommand = (outParts: Uint8Array[], command: ExtractedKittyCommand) => {
    const id = nextId;
    nextId += 1;
    commands.set(id, command);
    outParts.push(encodeMarker(String(id)));
  };

  const finishCurrentApc = (outParts: Uint8Array[]) => {
    if (!currentKeys) beginPayload(outParts);
    const keys = currentKeys!;

    if (currentIsContinuation) {
      const transfer = pendingTransfer;
      resetCurrentApc();
      if (!transfer || keys.get('m') === '1') return;
      pendingTransfer = null;
      if (transfer.discard || !transfer.decoder) return;
      const decoded = transfer.decoder.finish();
      emitCommand(outParts, {
        keys: transfer.keys,
        payload: decoded.invalid ? null : decoded.bytes,
        invalidPayload: decoded.invalid,
        cursorSlot: transfer.cursorSlot,
      });
      return;
    }

    if (keys.get('m') === '1') {
      resetCurrentApc();
      return;
    }

    const decoder = activeDecoder;
    resetCurrentApc();
    const action = keys.get('a') ?? 't';
    if (decoder) {
      const decoded = decoder.finish();
      emitCommand(outParts, {
        keys,
        payload: decoded.invalid ? null : decoded.bytes,
        invalidPayload: decoded.invalid,
      });
      return;
    }
    if (action === 'p' || action === 'd') {
      emitCommand(outParts, { keys, payload: null, invalidPayload: false });
    }
  };

  const extract = (chunk: Uint8Array): Uint8Array => {
    if (chunk.byteLength === 0) return chunk;
    if (state === State.Normal && chunk.indexOf(ESC) === -1) return chunk;

    const outParts: Uint8Array[] = [];
    let copyFrom = state === State.Normal ? 0 : -1;
    let i = 0;
    const len = chunk.byteLength;

    while (i < len) {
      if (state === State.Normal) {
        const esc = chunk.indexOf(ESC, i);
        if (esc === -1) {
          if (copyFrom >= 0 && outParts.length > 0 && copyFrom < len) {
            outParts.push(chunk.subarray(copyFrom, len));
          }
          return outParts.length === 0 ? chunk : concat(outParts);
        }
        if (esc + 2 < len) {
          if (chunk[esc + 1] === APC && chunk[esc + 2] === GRAPHICS) {
            if (copyFrom >= 0 && esc > copyFrom) outParts.push(chunk.subarray(copyFrom, esc));
            copyFrom = -1;
            resetCurrentApc();
            state = State.InControl;
            i = esc + 3;
            continue;
          }
          i = esc + 1;
          continue;
        }
        if (esc + 1 === len) {
          if (copyFrom >= 0 && esc > copyFrom) outParts.push(chunk.subarray(copyFrom, esc));
          state = State.AfterEsc;
          return outParts.length === 0 ? new Uint8Array(0) : concat(outParts);
        }
        if (chunk[esc + 1] === APC) {
          if (copyFrom >= 0 && esc > copyFrom) outParts.push(chunk.subarray(copyFrom, esc));
          state = State.AfterApc;
          return outParts.length === 0 ? new Uint8Array(0) : concat(outParts);
        }
        if (copyFrom >= 0 && outParts.length > 0 && copyFrom < len) {
          outParts.push(chunk.subarray(copyFrom, len));
        }
        return outParts.length === 0 ? chunk : concat(outParts);
      }

      if (state === State.AfterEsc) {
        if (chunk[i] === APC) {
          state = State.AfterApc;
          i += 1;
        } else {
          outParts.push(ESC_BYTE);
          state = State.Normal;
          copyFrom = i;
        }
        continue;
      }

      if (state === State.AfterApc) {
        if (chunk[i] === GRAPHICS) {
          resetCurrentApc();
          state = State.InControl;
          i += 1;
        } else {
          outParts.push(ESC_APC_BYTES);
          state = State.Normal;
          copyFrom = i;
        }
        continue;
      }

      if (state === State.InControl) {
        const start = i;
        while (i < len) {
          const byte = chunk[i];
          if (byte === SEMICOLON || byte === ESC || byte === CAN || byte === SUB) break;
          i += 1;
        }
        if (i > start && controlLen < MAX_CONTROL_BYTES) {
          const takeEnd = Math.min(i, start + (MAX_CONTROL_BYTES - controlLen));
          controlParts.push(chunk.subarray(start, takeEnd).slice());
          controlLen += takeEnd - start;
        }
        if (i >= len) break;
        const stop = chunk[i];
        if (stop === SEMICOLON) {
          beginPayload(outParts);
          state = State.InPayload;
          i += 1;
        } else if (stop === ESC) {
          state = State.InControlEsc;
          i += 1;
        } else {
          if (pendingTransfer && (currentIsContinuation || currentKeys?.get('m') === '1')) {
            pendingTransfer = null;
          }
          resetCurrentApc();
          state = State.Normal;
          i += 1;
          copyFrom = i;
        }
        continue;
      }

      if (state === State.InPayload) {
        const esc = chunk.indexOf(ESC, i);
        let end = esc === -1 ? len : esc;
        let abortedAt = -1;
        for (let k = i; k < end; k += 1) {
          const b = chunk[k];
          if (b === CAN || b === SUB) {
            abortedAt = k;
            end = k;
            break;
          }
        }
        if (!discardPayload && activeDecoder && end > i) {
          activeDecoder.push(chunk, i, end);
        }
        if (abortedAt !== -1) {
          if (pendingTransfer && (currentIsContinuation || currentKeys?.get('m') === '1')) {
            pendingTransfer = null;
          }
          resetCurrentApc();
          state = State.Normal;
          i = abortedAt + 1;
          copyFrom = i;
          continue;
        }
        if (esc !== -1) {
          state = State.InPayloadEsc;
          i = esc + 1;
        } else {
          i = len;
        }
        continue;
      }

      if (chunk[i] === BACKSLASH) {
        finishCurrentApc(outParts);
        state = State.Normal;
        i += 1;
        copyFrom = i;
      } else {
        if (pendingTransfer && (currentIsContinuation || currentKeys?.get('m') === '1')) {
          pendingTransfer = null;
        }
        resetCurrentApc();
        state = State.AfterEsc;
      }
    }

    if (state === State.Normal && copyFrom >= 0 && copyFrom < len) {
      outParts.push(chunk.subarray(copyFrom, len));
    }
    if (outParts.length === 0) return new Uint8Array(0);
    if (outParts.length === 1) return outParts[0];
    return concat(outParts);
  };

  return {
    extract,
    take: (id) => {
      const cmd = commands.get(id) ?? null;
      if (cmd) commands.delete(id);
      return cmd;
    },
    reset,
  };
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

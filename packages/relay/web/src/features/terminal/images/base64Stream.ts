/**
 * Streaming ASCII-byte base64 decoder for Kitty graphics payloads.
 * Decodes directly from `Uint8Array` slices into binary bytes with zero
 * intermediate UTF-16 strings or `atob` overhead.
 */

// 0..63 = value, -2 = '=', -3 = ASCII whitespace, -1 = invalid.
const B64_TABLE = new Int8Array(256).fill(-1);
for (let c = 65; c <= 90; c += 1) B64_TABLE[c] = c - 65; // A-Z
for (let c = 97; c <= 122; c += 1) B64_TABLE[c] = c - 71; // a-z
for (let c = 48; c <= 57; c += 1) B64_TABLE[c] = c + 4; // 0-9
B64_TABLE[43] = 62; // +
B64_TABLE[47] = 63; // /
B64_TABLE[61] = -2; // =
B64_TABLE[32] = -3; // space
B64_TABLE[9] = -3; // tab
B64_TABLE[10] = -3; // LF
B64_TABLE[13] = -3; // CR

export class StreamingBase64Decoder {
  private chunks: Uint8Array[] = [];
  private totalBytes = 0;
  private readonly carry = new Uint8Array(4);
  private carryLen = 0;
  private padCount = 0;
  private ended = false;
  private failed = false;

  constructor(private readonly maxBytes: number) {}

  push(data: Uint8Array, start: number, end: number): void {
    if (this.failed || start >= end) return;
    const maxOut = Math.ceil((end - start + this.carryLen) / 4) * 3;
    const out = new Uint8Array(maxOut);
    let outPos = 0;
    let i = start;

    while (i < end) {
      // Fast path: aligned 4-byte quartets with no carry, whitespace, or padding.
      if (this.carryLen === 0 && !this.ended) {
        while (i + 3 < end) {
          const a = B64_TABLE[data[i]];
          const b = B64_TABLE[data[i + 1]];
          const c = B64_TABLE[data[i + 2]];
          const d = B64_TABLE[data[i + 3]];
          if ((a | b | c | d) < 0) break;
          out[outPos] = (a << 2) | (b >> 4);
          out[outPos + 1] = ((b & 15) << 4) | (c >> 2);
          out[outPos + 2] = ((c & 3) << 6) | d;
          outPos += 3;
          i += 4;
        }
        if (i >= end) break;
      }

      const code = B64_TABLE[data[i]];
      i += 1;
      if (code === -3) continue;
      if (code === -1) {
        this.fail();
        return;
      }
      if (code === -2) {
        if (this.ended || this.carryLen < 2 || this.padCount >= 2) {
          this.fail();
          return;
        }
        this.padCount += 1;
        if (this.carryLen + this.padCount === 4) {
          out[outPos] = (this.carry[0] << 2) | (this.carry[1] >> 4);
          outPos += 1;
          if (this.carryLen === 3) {
            out[outPos] = ((this.carry[1] & 15) << 4) | (this.carry[2] >> 2);
            outPos += 1;
          }
          this.carryLen = 0;
          this.padCount = 0;
          this.ended = true;
        }
        continue;
      }
      if (this.ended || this.padCount > 0) {
        this.fail();
        return;
      }
      this.carry[this.carryLen] = code;
      this.carryLen += 1;
      if (this.carryLen === 4) {
        out[outPos] = (this.carry[0] << 2) | (this.carry[1] >> 4);
        out[outPos + 1] = ((this.carry[1] & 15) << 4) | (this.carry[2] >> 2);
        out[outPos + 2] = ((this.carry[2] & 3) << 6) | this.carry[3];
        outPos += 3;
        this.carryLen = 0;
      }
    }

    if (this.totalBytes + outPos > this.maxBytes) {
      this.fail();
      return;
    }
    if (outPos > 0) {
      this.chunks.push(outPos === out.length ? out : out.subarray(0, outPos));
      this.totalBytes += outPos;
    }
  }

  finish(): { bytes: Uint8Array; invalid: boolean } {
    if (this.failed || this.padCount > 0 || this.carryLen === 1) {
      this.chunks = [];
      return { bytes: new Uint8Array(0), invalid: true };
    }
    let tailBytes: Uint8Array | null = null;
    if (this.carryLen === 2) {
      tailBytes = new Uint8Array([(this.carry[0] << 2) | (this.carry[1] >> 4)]);
    } else if (this.carryLen === 3) {
      tailBytes = new Uint8Array([
        (this.carry[0] << 2) | (this.carry[1] >> 4),
        ((this.carry[1] & 15) << 4) | (this.carry[2] >> 2),
      ]);
    }
    if (tailBytes) {
      if (this.totalBytes + tailBytes.length > this.maxBytes) {
        this.fail();
        return { bytes: new Uint8Array(0), invalid: true };
      }
      this.chunks.push(tailBytes);
      this.totalBytes += tailBytes.length;
      this.carryLen = 0;
    }
    if (this.chunks.length === 0) return { bytes: new Uint8Array(0), invalid: false };
    if (this.chunks.length === 1) {
      const only = this.chunks[0];
      this.chunks = [];
      return { bytes: only, invalid: false };
    }
    const merged = new Uint8Array(this.totalBytes);
    let offset = 0;
    for (const part of this.chunks) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    this.chunks = [];
    return { bytes: merged, invalid: false };
  }

  private fail(): void {
    this.failed = true;
    this.chunks = [];
    this.totalBytes = 0;
  }
}

const nativeFromBase64 = (Uint8Array as { fromBase64?: (text: string) => Uint8Array }).fromBase64;

/** Decode a base64 string (used by KittyGraphics's legacy string `handle` API). */
export function decodeBase64String(text: string): Uint8Array {
  if (nativeFromBase64) return nativeFromBase64(text);
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

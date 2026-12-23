import { describe, expect, it } from 'vitest';
import {
  createKittyApcExtractor,
  type ExtractedKittyCommand,
  KITTY_GRAPHICS_OSC,
} from './kittyApc';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const OSC = `\x1b]${KITTY_GRAPHICS_OSC};`;

function runChunks(
  chunks: string[],
  maxPayloadBytes?: number,
): { text: string; commands: ExtractedKittyCommand[]; markers: string[] } {
  const extractor = createKittyApcExtractor(maxPayloadBytes);
  const parts: string[] = [];
  for (const chunk of chunks) {
    parts.push(decoder.decode(extractor.extract(encoder.encode(chunk))));
  }
  const text = parts.join('');
  const commands: ExtractedKittyCommand[] = [];
  const markers: string[] = [];
  const regex = new RegExp(`\\x1b\\]${KITTY_GRAPHICS_OSC};([^\\x1b]+)\\x1b\\\\`, 'g');
  for (const match of text.matchAll(regex)) {
    const marker = match[1];
    markers.push(marker);
    if (!marker.startsWith('c')) {
      const cmd = extractor.take(Number(marker));
      if (cmd) commands.push(cmd);
    }
  }
  return { text, commands, markers };
}

describe('createKittyApcExtractor', () => {
  it('strips graphics payloads out-of-band into tiny OSC markers while preserving text', () => {
    const { text, commands } = runChunks(['ab\x1b_Ga=p,i=1;\x1b\\cd']);
    expect(text).toBe(`ab${OSC}1\x1b\\cd`);
    expect(commands).toHaveLength(1);
    expect(commands[0].keys.get('a')).toBe('p');
    expect(commands[0].keys.get('i')).toBe('1');
    expect(commands[0].payload).toBeNull();
  });

  it('hands back output without graphics unchanged (zero copy)', () => {
    const extractor = createKittyApcExtractor();
    const chunk = encoder.encode('\x1b[31mred\x1b[0m\x1b_Xother\x1b\\');
    expect(extractor.extract(chunk)).toBe(chunk);
  });

  it('extracts multi-megabyte base64 transfers into < 64 bytes of terminal output', () => {
    // 3 MiB of raw bytes -> 4 MiB of base64 text.
    const raw = new Uint8Array(3 * 1024 * 1024);
    for (let i = 0; i < raw.length; i += 1024) raw[i] = (i >> 10) & 0xff;
    // Build valid base64 using repeating 4-char blocks matching raw length.
    const b64 = 'AAAA'.repeat(raw.length / 3);
    const extractor = createKittyApcExtractor();
    const out = extractor.extract(encoder.encode(`\x1b_Ga=t,t=d,f=100,i=42;${b64}\x1b\\`));
    expect(out.byteLength).toBeLessThan(64);
    const markerText = decoder.decode(out);
    const id = Number(markerText.slice(OSC.length, -2));
    const cmd = extractor.take(id);
    expect(cmd).not.toBeNull();
    expect(cmd?.invalidPayload).toBe(false);
    expect(cmd?.payload?.byteLength).toBe(raw.length);
  });

  it('finds introducers, terminators, and payloads split arbitrarily down to 1-byte chunks', () => {
    const seq = 'ab\x1b_Ga=t,t=d,f=100,i=3;aGVsbG8=\x1b\\cd';
    const oneByteChunks = [...seq];
    const { text, commands } = runChunks(oneByteChunks);
    expect(text).toBe(`ab${OSC}1\x1b\\cd`);
    expect(commands).toHaveLength(1);
    expect(decoder.decode(commands[0].payload ?? new Uint8Array())).toBe('hello');
  });

  it('releases a held escape that turns out to start something else', () => {
    expect(runChunks(['a\x1b', '[1m']).text).toBe('a\x1b[1m');
    expect(runChunks(['a\x1b_', 'Xb']).text).toBe('a\x1b_Xb');
  });

  it('coalesces m=1..m=0 chunked transfers and captures cursor slot for a=T', () => {
    const { text, commands, markers } = runChunks([
      '\x1b_Ga=T,t=d,f=100,i=7,m=1;aGVs\x1b\\',
      'mid',
      '\x1b_Gm=1;bG8v\x1b\\',
      '\x1b_Gm=0;bGQ=\x1b\\',
    ]);
    // Cursor slot emitted on first chunk (`c1`), final command marker (`1`) on m=0.
    expect(markers).toEqual(['c1', '1']);
    expect(text).toBe(`${OSC}c1\x1b\\mid${OSC}1\x1b\\`);
    expect(commands).toHaveLength(1);
    expect(commands[0].cursorSlot).toBe(1);
    expect(decoder.decode(commands[0].payload ?? new Uint8Array())).toBe('hello/ld');
  });

  it('drops an interrupted m=1 transfer when a foreign command arrives', () => {
    const { commands } = runChunks([
      '\x1b_Ga=t,t=d,f=100,i=7,m=1;aGVs\x1b\\',
      '\x1b_Ga=p,i=9,p=1;\x1b\\',
      '\x1b_Ga=t,t=d,f=100,i=9;aGVsbG8=\x1b\\',
    ]);
    expect(commands).toHaveLength(2);
    expect(commands[0].keys.get('a')).toBe('p');
    expect(commands[1].keys.get('i')).toBe('9');
    expect(decoder.decode(commands[1].payload ?? new Uint8Array())).toBe('hello');
  });

  it('discards unsupported media (e.g. t=f) without emitting OSC markers', () => {
    const { text, commands } = runChunks(['hi\x1b_Ga=t,t=f,f=100,i=1;L3RtcC9hLnBuZw==\x1b\\bye']);
    expect(text).toBe('hibye');
    expect(commands).toHaveLength(0);
  });

  it('aborts cleanly on CAN/SUB or ESC + non-backslash and preserves the following escape', () => {
    const { text, commands } = runChunks([
      'A\x1b_Ga=t,f=100,i=1;AAAA\x18B',
      '\x1b_Ga=t,f=100,i=2;AAAA\x1b[32mC',
      '\x1b_Ga=p,i=3;\x1b\\D',
    ]);
    expect(text).toBe(`AB\x1b[32mC${OSC}1\x1b\\D`);
    expect(commands).toHaveLength(1);
    expect(commands[0].keys.get('i')).toBe('3');
  });

  it('flags invalid base64 or oversized payloads without throwing or corrupting the stream', () => {
    const invalid = runChunks(['X\x1b_Ga=t,t=d,f=100,i=1;!!!not-b64!!!\x1b\\Y']);
    expect(invalid.text).toBe(`X${OSC}1\x1b\\Y`);
    expect(invalid.commands[0].invalidPayload).toBe(true);
    expect(invalid.commands[0].payload).toBeNull();

    const oversized = runChunks(['X\x1b_Ga=t,t=d,f=100,i=2;aGVsbG8=\x1b\\Y'], 3);
    expect(oversized.text).toBe(`X${OSC}1\x1b\\Y`);
    expect(oversized.commands[0].invalidPayload).toBe(true);
    expect(oversized.commands[0].payload).toBeNull();
  });
});

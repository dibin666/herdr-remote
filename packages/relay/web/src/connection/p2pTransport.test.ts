import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  P2pStreamDecoder,
  type P2pTransportDetails,
  type TransportMode,
  encodeP2pStreamBinary,
  encodeP2pStreamJson,
} from '@protocol/p2p';
import type { MockWebSocket } from '@/test/setup';
import { HerdrClientAdapter } from './clientAdapter';

const TEST_CERT_HASH = btoa('0123456789abcdef0123456789abcdef'); // 32 bytes

class FakeWebTransport {
  public static instances: FakeWebTransport[] = [];
  public readonly url: string;
  public readonly options: unknown;
  public readonly ready: Promise<void>;
  public readonly closed: Promise<void>;
  public closedFlag = false;
  public writtenChunks: Uint8Array[] = [];
  private resolveReady!: () => void;
  private rejectReady!: (err: Error) => void;
  private resolveClosed!: () => void;
  private readableController: ReadableStreamDefaultController<Uint8Array> | null = null;
  private streamCreated = false;

  constructor(url: string, options?: unknown) {
    this.url = url;
    this.options = options;
    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.closed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });
    FakeWebTransport.instances.push(this);
  }

  public succeed(): void {
    this.resolveReady();
  }

  public fail(message = 'dial_failed'): void {
    this.rejectReady(new Error(message));
  }

  public async createBidirectionalStream(): Promise<{
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
  }> {
    this.streamCreated = true;
    const readable = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.readableController = controller;
      },
    });
    const writable = new WritableStream<Uint8Array>({
      write: (chunk) => {
        this.writtenChunks.push(new Uint8Array(chunk));
      },
    });
    return { readable, writable };
  }

  public pushFromHost(packet: Uint8Array): void {
    this.readableController?.enqueue(packet);
  }

  public close(): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    try {
      this.readableController?.close();
    } catch {
      // Controller already closed.
    }
    this.resolveClosed();
  }

  public hasStream(): boolean {
    return this.streamCreated;
  }

  public decodedSent(): ReturnType<P2pStreamDecoder['push']> {
    const decoder = new P2pStreamDecoder();
    const out: ReturnType<P2pStreamDecoder['push']> = [];
    for (const chunk of this.writtenChunks) out.push(...decoder.push(chunk));
    return out;
  }
}

function latestSocket(): MockWebSocket {
  const list = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
    .__webSocketInstances;
  return list[list.length - 1];
}

function sentRelayJson(ws: MockWebSocket): Array<Record<string, unknown>> {
  return ws.sent
    .filter((entry): entry is string => typeof entry === 'string')
    .map((raw) => JSON.parse(raw) as Record<string, unknown>);
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

function baseConfig(clientId: string, token: string) {
  return {
    wsUrl: 'wss://relay.example.com/ws/client',
    clientId,
    token,
    autoReconnect: false,
    reconnectIntervalMs: 1000,
    maxReconnectAttempts: 0,
    pingIntervalMs: 10_000,
  };
}

describe('Direct WebTransport in HerdrClientAdapter', () => {
  let originalWt: unknown;

  beforeEach(() => {
    const list = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
      .__webSocketInstances;
    list.length = 0;
    FakeWebTransport.instances = [];
    originalWt = (globalThis as { WebTransport?: unknown }).WebTransport;
    (globalThis as { WebTransport?: unknown }).WebTransport = FakeWebTransport;
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalWt === undefined) {
      delete (globalThis as { WebTransport?: unknown }).WebTransport;
    } else {
      (globalThis as { WebTransport?: unknown }).WebTransport = originalWt;
    }
  });

  it('races endpoints by scope priority, cancels losers, authenticates, and routes data directly', async () => {
    vi.useFakeTimers();
    const adapter = new HerdrClientAdapter(baseConfig('dev-1', 'tok-1'));
    const transitions: Array<{ mode: TransportMode; details: P2pTransportDetails }> = [];
    const receivedBinary: Uint8Array[] = [];
    adapter.on('transportChange', (mode, details) => transitions.push({ mode, details }));
    adapter.on('binaryData', (bytes) => receivedBinary.push(bytes));

    adapter.connect();
    const ws = latestSocket();
    ws.simulateOpen();

    const hello = sentRelayJson(ws).find((m) => m.type === 'hello');
    expect(hello?.capabilities).toContain('p2p_webtransport');

    ws.simulateMessage(
      JSON.stringify({
        type: 'ready',
        role: 'controller',
        hostId: 'host-1',
        clientId: 'client-1',
        relayMode: 'remote',
        p2p: {
          enabled: true,
          sessionId: 'p2p_session_1234',
          token: 'secret_token_0123456789abcdef',
          certHash: TEST_CERT_HASH,
          endpoints: [
            { url: 'https://203.0.113.10:48787/herdr', scope: 'stun', ipVersion: 'ipv4' },
            { url: 'https://[2001:db8::5]:48787/herdr', scope: 'ipv6', ipVersion: 'ipv6' },
            { url: 'https://192.168.1.10:48787/herdr', scope: 'lan', ipVersion: 'ipv4' },
          ],
          connectTimeoutMs: 2500,
        },
      }),
    );

    expect(adapter.getTransportMode()).toBe('connecting');
    // Tier 0 (LAN) starts immediately; IPv6 starts at +60ms; STUN starts at +120ms.
    expect(FakeWebTransport.instances.map((x) => x.url)).toEqual([
      'https://192.168.1.10:48787/herdr',
    ]);

    vi.advanceTimersByTime(60);
    expect(FakeWebTransport.instances.map((x) => x.url)).toEqual([
      'https://192.168.1.10:48787/herdr',
      'https://[2001:db8::5]:48787/herdr',
    ]);

    // IPv6 wins the race -> LAN loser is closed and STUN is never even launched.
    const lanWt = FakeWebTransport.instances[0];
    const ipv6Wt = FakeWebTransport.instances[1];
    ipv6Wt.succeed();
    await flushMicrotasks();

    expect(lanWt.closedFlag).toBe(true);
    expect(ipv6Wt.hasStream()).toBe(true);

    const helloFrame = ipv6Wt.decodedSent().find((f) => f.kind === 'json');
    expect(helloFrame?.kind === 'json' && JSON.parse(helloFrame.text)).toEqual({
      type: 'p2p_hello',
      sessionId: 'p2p_session_1234',
      token: 'secret_token_0123456789abcdef',
    });

    // Host sends p2p_ready + binary PTY data on the QUIC stream.
    ipv6Wt.pushFromHost(encodeP2pStreamJson({ type: 'p2p_ready', sessionId: 'p2p_session_1234' }));
    ipv6Wt.pushFromHost(encodeP2pStreamBinary(new Uint8Array([65, 66, 67])));
    await flushMicrotasks();

    expect(adapter.getTransportMode()).toBe('direct');
    expect(adapter.getTransportDetails()).toEqual({
      protocol: 'quic',
      endpointScope: 'ipv6',
      ipVersion: 'ipv6',
    });
    expect(receivedBinary.map((b) => Array.from(b))).toEqual([[65, 66, 67]]);

    // Keystrokes travel over direct QUIC instead of the relay WebSocket.
    const wsSentBefore = ws.sent.length;
    adapter.sendInput(new TextEncoder().encode('echo hi\r'));
    vi.advanceTimersByTime(20);
    await flushMicrotasks();
    expect(ws.sent.length).toBe(wsSentBefore);
    const binSent = ipv6Wt.decodedSent().filter((f) => f.kind === 'binary');
    expect(binSent.length).toBeGreaterThan(0);

    // Relay receives direct transport report.
    const directReport = sentRelayJson(ws).find(
      (m) => m.type === 'p2p_transport' && m.mode === 'direct',
    );
    expect(directReport).toMatchObject({
      mode: 'direct',
      protocol: 'quic',
      endpointScope: 'ipv6',
      ipVersion: 'ipv6',
    });
    expect(transitions.some((t) => t.mode === 'direct')).toBe(true);

    adapter.disconnect();
  });

  it('falls back to relay after priority timeout and supports lossless cutover on retry', async () => {
    vi.useFakeTimers();
    const adapter = new HerdrClientAdapter(baseConfig('dev-2', 'tok-2'));
    adapter.connect();
    const ws = latestSocket();
    ws.simulateOpen();

    ws.simulateMessage(
      JSON.stringify({
        type: 'ready',
        role: 'controller',
        hostId: 'host-2',
        clientId: 'client-2',
        relayMode: 'remote',
        p2p: {
          enabled: true,
          sessionId: 'p2p_slow_1234',
          token: 'secret_token_slow_0123456789',
          certHash: TEST_CERT_HASH,
          endpoints: [
            { url: 'https://198.51.100.1:48787/herdr', scope: 'stun', ipVersion: 'ipv4' },
          ],
          connectTimeoutMs: 2500,
        },
      }),
    );

    expect(adapter.getTransportMode()).toBe('connecting');
    // Priority window expires -> relay takes over immediately with priority_timeout.
    vi.advanceTimersByTime(2500);
    expect(adapter.getTransportMode()).toBe('relay');
    expect(
      sentRelayJson(ws).some(
        (m) => m.type === 'p2p_transport' && m.mode === 'relay' && m.reason === 'priority_timeout',
      ),
    ).toBe(true);

    // Late grace expires -> notifies relay with timeout and cancels in-flight dial.
    vi.advanceTimersByTime(4000);
    expect(FakeWebTransport.instances[0].closedFlag).toBe(true);
    expect(
      sentRelayJson(ws).some(
        (m) => m.type === 'p2p_transport' && m.mode === 'relay' && m.reason === 'timeout',
      ),
    ).toBe(true);

    // Manual retry requests fresh credentials via p2p_retry.
    adapter.retryP2p();
    expect(sentRelayJson(ws).some((m) => m.type === 'p2p_retry')).toBe(true);

    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_retry_ready',
        p2p: {
          enabled: true,
          sessionId: 'p2p_retry_5678',
          token: 'secret_token_retry_012345678',
          certHash: TEST_CERT_HASH,
          endpoints: [{ url: 'https://100.122.0.1:48787/herdr', scope: 'vpn', ipVersion: 'ipv4' }],
          connectTimeoutMs: 2500,
        },
      }),
    );

    const retryWt = FakeWebTransport.instances[1];
    retryWt.succeed();
    await flushMicrotasks();

    // Host sends ordered p2p_cutover on relay WS -> browser acks on QUIC and enters direct!
    ws.simulateMessage(JSON.stringify({ type: 'p2p_cutover', sessionId: 'p2p_retry_5678' }));
    await flushMicrotasks();

    expect(adapter.getTransportMode()).toBe('direct');
    expect(adapter.getTransportDetails().endpointScope).toBe('vpn');
    expect(
      retryWt
        .decodedSent()
        .some(
          (f) =>
            f.kind === 'json' &&
            JSON.parse(f.text).type === 'p2p_cutover_ack' &&
            JSON.parse(f.text).sessionId === 'p2p_retry_5678',
        ),
    ).toBe(true);

    // Transport drops -> falls back cleanly to relay.
    retryWt.close();
    await flushMicrotasks();
    expect(adapter.getTransportMode()).toBe('relay');

    adapter.disconnect();
  });

  it('reports webtransport_unsupported when browser lacks WebTransport', () => {
    delete (globalThis as { WebTransport?: unknown }).WebTransport;
    const adapter = new HerdrClientAdapter(baseConfig('dev-3', 'tok-3'));
    adapter.connect();
    const ws = latestSocket();
    ws.simulateOpen();

    const hello = sentRelayJson(ws).find((m) => m.type === 'hello');
    expect(hello?.capabilities).not.toContain('p2p_webtransport');

    ws.simulateMessage(
      JSON.stringify({
        type: 'ready',
        role: 'controller',
        hostId: 'host-3',
        clientId: 'client-3',
        relayMode: 'remote',
      }),
    );
    expect(adapter.getTransportMode()).toBe('relay');
    expect(adapter.getTransportDetails().fallbackReason).toBe('webtransport_unsupported');
    adapter.disconnect();
  });
});

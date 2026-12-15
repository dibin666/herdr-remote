import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  P2P_CHANNEL_LABEL,
  P2pFrameAssembler,
  encodeP2pBinary,
  encodeP2pJson,
} from '@protocol/p2p';
import { HerdrClientAdapter } from './clientAdapter';
import type { ConnectionConfig } from './types';

class FakeDataChannel {
  public readyState: RTCDataChannelState = 'connecting';
  public binaryType: BinaryType = 'arraybuffer';
  public bufferedAmount = 0;
  public sent: Uint8Array[] = [];
  public onopen: (() => void) | null = null;
  public onmessage: ((ev: { data: unknown }) => void) | null = null;
  public onclose: (() => void) | null = null;
  public onerror: (() => void) | null = null;

  constructor(public readonly label: string) {}

  send(data: Uint8Array | ArrayBuffer): void {
    this.sent.push(data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data));
  }

  close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.();
  }

  simulateOpen(): void {
    this.readyState = 'open';
    this.onopen?.();
  }

  simulateReceive(packets: Uint8Array[]): void {
    for (const packet of packets) {
      const copy = new Uint8Array(packet).buffer;
      this.onmessage?.({ data: copy });
    }
  }
}

class FakePeerConnection {
  public static instances: FakePeerConnection[] = [];
  public iceConnectionState: RTCIceConnectionState = 'new';
  public connectionState: RTCPeerConnectionState = 'new';
  public onicecandidate: ((ev: { candidate: RTCIceCandidate | null }) => void) | null = null;
  public oniceconnectionstatechange: (() => void) | null = null;
  public onconnectionstatechange: (() => void) | null = null;
  public channels: FakeDataChannel[] = [];
  public remoteDescription: RTCSessionDescriptionInit | null = null;
  public addedCandidates: RTCIceCandidateInit[] = [];
  public statsEntries: Array<Record<string, unknown>> = [
    { id: 't1', type: 'transport', selectedCandidatePairId: 'pair1' },
    {
      id: 'pair1',
      type: 'candidate-pair',
      nominated: true,
      state: 'succeeded',
      localCandidateId: 'loc1',
      remoteCandidateId: 'rem1',
    },
    {
      id: 'loc1',
      type: 'local-candidate',
      candidateType: 'srflx',
      protocol: 'udp',
      address: '2001:db8::10',
    },
    {
      id: 'rem1',
      type: 'remote-candidate',
      candidateType: 'prflx',
      protocol: 'udp',
      address: '2001:db8::20',
    },
  ];
  public closed = false;

  constructor(public readonly config: RTCConfiguration) {
    FakePeerConnection.instances.push(this);
  }

  createDataChannel(label: string): RTCDataChannel {
    const dc = new FakeDataChannel(label);
    this.channels.push(dc);
    return dc as unknown as RTCDataChannel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: 'v=0\r\no=fake-browser' };
  }

  async setLocalDescription(_desc: RTCSessionDescriptionInit): Promise<void> {}

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = desc;
  }

  async addIceCandidate(cand: RTCIceCandidateInit): Promise<void> {
    this.addedCandidates.push(cand);
  }

  async getStats(): Promise<Map<string, Record<string, unknown>>> {
    return new Map(this.statsEntries.map((item) => [String(item.id), item]));
  }

  close(): void {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

class FakeWs {
  public static readonly CONNECTING = 0;
  public static readonly OPEN = 1;
  public static readonly CLOSING = 2;
  public static readonly CLOSED = 3;
  public static instances: FakeWs[] = [];

  public readyState = FakeWs.OPEN;
  public binaryType = 'arraybuffer';
  public bufferedAmount = 0;
  public sent: Array<string | Uint8Array | ArrayBuffer> = [];
  public onopen: ((ev: Event) => void) | null = null;
  public onmessage: ((ev: MessageEvent) => void) | null = null;
  public onerror: ((ev: Event) => void) | null = null;
  public onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(public url: string) {
    FakeWs.instances.push(this);
    queueMicrotask(() => this.onopen?.(new Event('open')));
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeWs.CLOSED;
  }

  receiveJson(payload: Record<string, unknown>): void {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(payload) }));
  }

  sentJson(): Array<Record<string, unknown>> {
    return this.sent
      .filter((item): item is string => typeof item === 'string')
      .map((item) => JSON.parse(item));
  }
}

const config: ConnectionConfig = {
  wsUrl: 'wss://relay.example.test/ws/client',
  token: 'dev-token',
  clientId: 'browser-test',
  autoReconnect: false,
  reconnectIntervalMs: 1000,
  maxReconnectAttempts: 1,
  pingIntervalMs: 10_000,
};

function decodeDcMessages(
  sent: Uint8Array[],
): Array<{ kind: 'binary'; data: Uint8Array } | { kind: 'json'; json: Record<string, unknown> }> {
  const assembler = new P2pFrameAssembler();
  const out: Array<
    { kind: 'binary'; data: Uint8Array } | { kind: 'json'; json: Record<string, unknown> }
  > = [];
  for (const packet of sent) {
    const frame = assembler.push(packet);
    if (!frame) continue;
    if (frame.kind === 'binary') out.push({ kind: 'binary', data: frame.data });
    else out.push({ kind: 'json', json: JSON.parse(frame.text) });
  }
  return out;
}

describe('WebRTC P2P transport in HerdrClientAdapter', () => {
  let origWs: typeof WebSocket;
  let origRtc: typeof RTCPeerConnection | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWs.instances = [];
    FakePeerConnection.instances = [];
    origWs = global.WebSocket;
    origRtc = globalThis.RTCPeerConnection;
    global.WebSocket = FakeWs as unknown as typeof WebSocket;
    globalThis.RTCPeerConnection = FakePeerConnection as unknown as typeof RTCPeerConnection;
  });

  afterEach(() => {
    vi.useRealTimers();
    global.WebSocket = origWs;
    if (origRtc === undefined) {
      delete (globalThis as { RTCPeerConnection?: typeof RTCPeerConnection }).RTCPeerConnection;
    } else {
      globalThis.RTCPeerConnection = origRtc;
    }
  });

  it('prefers direct WebRTC DataChannel, reports stats, and routes data peer-to-peer', async () => {
    const adapter = new HerdrClientAdapter(config);
    const transportEvents: Array<{ mode: string; details: Record<string, unknown> }> = [];
    const binaryReceived: Uint8Array[] = [];
    adapter.on('transportChange', (mode, details) =>
      transportEvents.push({ mode, details: { ...details } }),
    );
    adapter.on('binaryData', (data) => binaryReceived.push(data));

    adapter.connect();
    await vi.advanceTimersByTimeAsync(10);

    const ws = FakeWs.instances[0];
    const hello = ws.sentJson()[0];
    expect(hello.capabilities).toContain('p2p_webrtc');

    ws.receiveJson({
      type: 'ready',
      role: 'controller',
      hostId: 'host-1',
      clientId: 'client-1',
      relayMode: 'remote',
      p2p: {
        enabled: true,
        sessionId: 'p2p_session_1234',
        iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
        connectTimeoutMs: 2500,
      },
    });
    await vi.advanceTimersByTimeAsync(10);

    expect(adapter.getTransportMode()).toBe('connecting');
    const pc = FakePeerConnection.instances[0];
    expect(pc).toBeDefined();
    expect(pc.channels[0].label).toBe(P2P_CHANNEL_LABEL);
    expect(
      ws
        .sentJson()
        .some((m) => m.type === 'p2p_signal' && (m.signal as { kind: string }).kind === 'offer'),
    ).toBe(true);

    // Host answers and DataChannel opens
    ws.receiveJson({
      type: 'p2p_signal',
      sessionId: 'p2p_session_1234',
      signal: { kind: 'answer', sdp: 'v=0\r\no=host' },
    });
    await vi.advanceTimersByTimeAsync(10);

    const dc = pc.channels[0];
    dc.simulateOpen();
    const sentAfterOpen = decodeDcMessages(dc.sent);
    expect(sentAfterOpen[0]).toEqual({
      kind: 'json',
      json: { type: 'p2p_hello', sessionId: 'p2p_session_1234' },
    });

    dc.simulateReceive(encodeP2pJson({ type: 'p2p_ready', sessionId: 'p2p_session_1234' }));
    await vi.advanceTimersByTimeAsync(10);

    expect(adapter.getTransportMode()).toBe('direct');
    expect(adapter.getTransportDetails()).toEqual({
      candidateType: 'prflx',
      protocol: 'udp',
      ipVersion: 'ipv6',
    });

    // Terminal I/O and resize go strictly over DataChannel, NOT Relay WS.
    const wsCountBefore = ws.sent.length;
    adapter.sendBinary(new Uint8Array([104, 105]));
    adapter.sendResize(120, 40);
    expect(ws.sent.length).toBe(wsCountBefore);

    const dcDecoded = decodeDcMessages(dc.sent);
    expect(
      dcDecoded.some((f) => f.kind === 'binary' && f.data[0] === 104 && f.data[1] === 105),
    ).toBe(true);
    expect(
      dcDecoded.some((f) => f.kind === 'json' && f.json.type === 'resize' && f.json.cols === 120),
    ).toBe(true);

    dc.simulateReceive(encodeP2pBinary(new Uint8Array([65, 66, 67])));
    await vi.advanceTimersByTimeAsync(10);
    expect(Array.from(binaryReceived[0])).toEqual([65, 66, 67]);
    expect(transportEvents.some((e) => e.mode === 'direct' && e.details.ipVersion === 'ipv6')).toBe(
      true,
    );
    adapter.disconnect();
  });

  it('falls back to relay after priority timeout and upgrades cleanly on late cutover', async () => {
    const adapter = new HerdrClientAdapter(config);
    adapter.connect();
    await vi.advanceTimersByTimeAsync(10);

    const ws = FakeWs.instances[0];
    ws.receiveJson({
      type: 'ready',
      role: 'controller',
      hostId: 'host-1',
      clientId: 'client-1',
      relayMode: 'remote',
      p2p: {
        enabled: true,
        sessionId: 'p2p_timeout_9999',
        iceServers: [],
        connectTimeoutMs: 2500,
      },
    });
    await vi.advanceTimersByTimeAsync(2600);

    expect(adapter.getTransportMode()).toBe('relay');
    expect(
      ws
        .sentJson()
        .some((m) => m.type === 'p2p_transport' && m.mode === 'relay' && m.reason === 'timeout'),
    ).toBe(true);

    // Late DataChannel opens during grace period -> ordered cutover upgrades to direct
    const pc = FakePeerConnection.instances[0];
    const dc = pc.channels[0];
    dc.simulateOpen();
    ws.receiveJson({ type: 'p2p_cutover', sessionId: 'p2p_timeout_9999' });
    await vi.advanceTimersByTimeAsync(10);

    expect(adapter.getTransportMode()).toBe('direct');
    const dcDecoded = decodeDcMessages(dc.sent);
    expect(
      dcDecoded.some(
        (f) =>
          f.kind === 'json' &&
          f.json.type === 'p2p_cutover_ack' &&
          f.json.sessionId === 'p2p_timeout_9999',
      ),
    ).toBe(true);

    // Mid-session DataChannel drop immediately returns to relay without closing WS
    dc.close();
    expect(adapter.getTransportMode()).toBe('relay');
    expect(adapter.getState()).toBe('connected');
    expect(ws.readyState).toBe(FakeWs.OPEN);
    adapter.disconnect();
  });
});

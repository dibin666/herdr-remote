import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CAPABILITY } from '@protocol/messages';
import {
  P2P_COMPRESS_THRESHOLD_BYTES,
  P2P_DC_BUFFERED_HIGH_BYTES,
  P2P_DC_BUFFERED_LOW_BYTES,
  P2P_DC_CHUNK_BYTES,
  P2P_DC_LABEL,
  P2P_ICE_TIMEOUT_MS,
  P2P_MAX_MESSAGE_BYTES,
  P2P_RETRY_INITIAL_MS,
  type P2pBootstrapConfig,
  P2pFrameDecoder,
  type P2pTransportDetails,
  type TransportMode,
  chunkP2pFrame,
  encodeP2pBinary,
  encodeP2pBinaryChunk,
  encodeP2pCompressedBinary,
  encodeP2pCompressedJson,
  encodeP2pJson,
  extractWebRtcStats,
} from '@protocol/p2p';
import { type MockRTCDataChannel, MockRTCPeerConnection, type MockWebSocket } from '@/test/setup';
import { HerdrClientAdapter } from './clientAdapter';
import { localP2pCapabilities } from './p2pCodec';

function latestSocket(): MockWebSocket {
  const list = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
    .__webSocketInstances;
  return list[list.length - 1];
}

function rtcInstances(): MockRTCPeerConnection[] {
  return (globalThis as unknown as { __rtcPeerConnectionInstances: MockRTCPeerConnection[] })
    .__rtcPeerConnectionInstances;
}

function latestRtc(): MockRTCPeerConnection {
  const list = rtcInstances();
  return list[list.length - 1];
}

function sentRelayJson(ws: MockWebSocket): Array<Record<string, unknown>> {
  return ws.sent
    .filter((entry): entry is string => typeof entry === 'string')
    .map((raw) => JSON.parse(raw) as Record<string, unknown>);
}

function decodeChannelSent(dc: MockRTCDataChannel): ReturnType<P2pFrameDecoder['push']> {
  const decoder = new P2pFrameDecoder();
  const out: ReturnType<P2pFrameDecoder['push']> = [];
  for (const chunk of dc.sentChunks) out.push(...decoder.push(chunk));
  return out;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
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

function makeBootstrap(overrides: Partial<P2pBootstrapConfig> = {}): P2pBootstrapConfig {
  return {
    enabled: true,
    sessionId: 'p2p_sess_12345678',
    attemptId: 'att_1',
    token: 'secret_token_0123456789abcdef',
    iceServers: [{ urls: 'stun:stun.example.com:3478' }],
    strategy: 'standard',
    hostNatType: 'port_restricted',
    relayFirst: true,
    ...overrides,
  };
}

function openAndReady(
  adapter: HerdrClientAdapter,
  p2p?: P2pBootstrapConfig,
  relayMode: 'remote' | 'local' = 'remote',
): MockWebSocket {
  adapter.connect();
  const ws = latestSocket();
  ws.simulateOpen();
  ws.simulateMessage(
    JSON.stringify({
      type: 'ready',
      role: 'controller',
      hostId: 'host-1',
      clientId: 'client-1',
      relayMode,
      ...(p2p ? { p2p } : {}),
    }),
  );
  return ws;
}

describe('Enhanced WebRTC P2P in HerdrClientAdapter', () => {
  let originalRtc: unknown;

  beforeEach(() => {
    const list = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
      .__webSocketInstances;
    list.length = 0;
    rtcInstances().length = 0;
    MockRTCPeerConnection.throwOnConstruct = null;
    originalRtc = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = MockRTCPeerConnection;
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalRtc === undefined) {
      delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
    } else {
      (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = originalRtc;
    }
  });

  it('runs WSS-first instant startup, Trickle ICE offer/answer, candidate filtering, and lossless cutover', async () => {
    vi.useFakeTimers();
    const adapter = new HerdrClientAdapter(baseConfig('dev-1', 'tok-1'));
    const transitions: Array<{ mode: TransportMode; details: P2pTransportDetails }> = [];
    const receivedBinary: Uint8Array[] = [];
    adapter.on('transportChange', (mode, details) => transitions.push({ mode, details }));
    adapter.on('binaryData', (bytes) => receivedBinary.push(bytes));

    const bootstrap = makeBootstrap();
    const ws = openAndReady(adapter, bootstrap);
    await flushMicrotasks();

    // 1. Advertises p2p_webrtc capability.
    const hello = sentRelayJson(ws).find((m) => m.type === 'hello');
    expect(hello?.capabilities).toContain('p2p_webrtc');

    // 2. WSS-first instant startup: negotiating in background while terminal traffic works immediately over WSS.
    expect(adapter.getTransportMode()).toBe('negotiating');
    ws.simulateMessage(new Uint8Array([72, 105]).buffer);
    expect(receivedBinary.map((b) => Array.from(b))).toEqual([[72, 105]]);

    const pc = latestRtc();
    expect(pc.config.iceServers).toEqual([{ urls: 'stun:stun.example.com:3478' }]);
    const dc = pc.dataChannel!;
    expect(dc.label).toBe(P2P_DC_LABEL);
    expect(dc.ordered).toBe(true);
    expect(dc.binaryType).toBe('arraybuffer');
    expect(dc.bufferedAmountLowThreshold).toBe(P2P_DC_BUFFERED_LOW_BYTES);

    // 3. Browser sends offer via p2p_signal.
    const offerMsg = sentRelayJson(ws).find(
      (m) => m.type === 'p2p_signal' && (m.signal as { kind?: string }).kind === 'offer',
    );
    expect(offerMsg).toMatchObject({
      type: 'p2p_signal',
      sessionId: bootstrap.sessionId,
      attemptId: bootstrap.attemptId,
    });

    // 4. Local ICE candidate filtering: Fake-IP, loopback, link-local dropped; LAN, IPv6, and .local mDNS allowed.
    pc.simulateIceCandidate({
      candidate: 'candidate:1 1 udp 2122260223 198.18.0.1 50000 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });
    pc.simulateIceCandidate({
      candidate: 'candidate:2 1 udp 2122260223 fdfe:dcba:9876::1 50001 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });
    pc.simulateIceCandidate({
      candidate: 'candidate:3 1 udp 2122260223 127.0.0.1 50002 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });
    pc.simulateIceCandidate({
      candidate: 'candidate:4 1 udp 2122260223 169.254.1.5 50003 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });
    pc.simulateIceCandidate({
      candidate: 'candidate:5 1 udp 2122260223 192.168.1.20 50004 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });
    pc.simulateIceCandidate({
      candidate: 'candidate:6 1 udp 2122260223 a1b2c3d4.local 50005 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });
    pc.simulateIceCandidate({
      candidate: 'candidate:7 1 udp 2122260223 2001:db8::42 50006 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });
    pc.simulateIceCandidate(null);
    pc.simulateIceGatheringComplete(); // Duplicate gathering completion must not send a second end_of_candidates.

    const sentSignals = sentRelayJson(ws)
      .filter((m) => m.type === 'p2p_signal')
      .map((m) => m.signal as Record<string, unknown>);
    const trickledCandidates = sentSignals
      .filter((s) => s.kind === 'candidate')
      .map((s) => s.candidate as string);
    expect(trickledCandidates).toHaveLength(3);
    expect(trickledCandidates[0]).toContain('192.168.1.20');
    expect(trickledCandidates[1]).toContain('a1b2c3d4.local');
    expect(trickledCandidates[2]).toContain('2001:db8::42');
    expect(sentSignals.filter((s) => s.kind === 'end_of_candidates')).toHaveLength(1);

    // 5. Remote signaling: mismatched attemptId ignored; candidates before answer queued until remoteDescription set.
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_signal',
        sessionId: bootstrap.sessionId,
        attemptId: 'stale_attempt',
        signal: {
          kind: 'candidate',
          candidate: 'candidate:99 1 udp 100 203.0.113.99 9999 typ srflx',
        },
      }),
    );
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_signal',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
        signal: {
          kind: 'candidate',
          candidate: 'candidate:10 1 udp 100 203.0.113.10 41000 typ srflx',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      }),
    );
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_signal',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
        signal: { kind: 'end_of_candidates' },
      }),
    );
    expect(pc.addedIceCandidates).toHaveLength(0);

    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_signal',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
        signal: {
          kind: 'answer',
          sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n',
        },
      }),
    );
    await flushMicrotasks();
    expect(pc.remoteDescription?.type).toBe('answer');
    expect(pc.addedIceCandidates).toEqual([
      {
        candidate: 'candidate:10 1 udp 100 203.0.113.10 41000 typ srflx',
        sdpMid: '0',
        sdpMLineIndex: 0,
      },
      null,
    ]);

    // 6. DataChannel opens -> sends p2p_hello; p2p_ready alone does NOT cut over before WSS p2p_cutover.
    pc.setStats([
      { id: 't1', type: 'transport', selectedCandidatePairId: 'cp1' },
      {
        id: 'cp1',
        type: 'candidate-pair',
        state: 'succeeded',
        nominated: true,
        localCandidateId: 'lc1',
        remoteCandidateId: 'rc1',
        currentRoundTripTime: 0.014,
      },
      {
        id: 'lc1',
        type: 'local-candidate',
        protocol: 'udp',
        candidateType: 'host',
        address: '2001:db8::42',
      },
      {
        id: 'rc1',
        type: 'remote-candidate',
        protocol: 'udp',
        candidateType: 'host',
        address: '2001:db8::99',
      },
    ]);

    dc.simulateOpen();
    const sentFramesAfterOpen = decodeChannelSent(dc);
    expect(
      sentFramesAfterOpen[0]?.kind === 'json' && JSON.parse(sentFramesAfterOpen[0].text),
    ).toEqual({
      type: 'p2p_hello',
      sessionId: bootstrap.sessionId,
      attemptId: bootstrap.attemptId,
      token: bootstrap.token,
      capabilities: localP2pCapabilities(),
    });

    dc.simulateMessage(
      encodeP2pJson({
        type: 'p2p_ready',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
      }),
    );
    expect(adapter.getTransportMode()).toBe('negotiating');

    // Queue a keystroke right before cutover so onBeforeCutover flushes it onto WSS before switching to DC.
    adapter.sendInput(new TextEncoder().encode('pre'));
    const wsBinaryBeforeCutover = ws.sent.filter((item) => item instanceof Uint8Array).length;

    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_cutover',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
      }),
    );
    expect(ws.sent.filter((item) => item instanceof Uint8Array).length).toBe(
      wsBinaryBeforeCutover + 1,
    );
    expect(adapter.getTransportMode()).toBe('direct');

    await flushMicrotasks();
    expect(
      decodeChannelSent(dc).some(
        (f) =>
          f.kind === 'json' &&
          JSON.parse(f.text).type === 'p2p_cutover_ack' &&
          JSON.parse(f.text).sessionId === bootstrap.sessionId &&
          JSON.parse(f.text).attemptId === bootstrap.attemptId,
      ),
    ).toBe(true);

    // 7. Stats extracted and p2p_report sent to relay.
    expect(adapter.getTransportDetails()).toMatchObject({
      protocol: 'udp',
      ipFamily: 'ipv6',
      candidateType: 'host',
      scope: 'ipv6',
      rttMs: 14,
      hostNatType: 'port_restricted',
      strategy: 'standard',
    });
    const directReport = sentRelayJson(ws).find(
      (m) => m.type === 'p2p_report' && m.mode === 'direct',
    );
    expect(directReport).toMatchObject({
      type: 'p2p_report',
      mode: 'direct',
      sessionId: bootstrap.sessionId,
      attemptId: bootstrap.attemptId,
      protocol: 'udp',
      ipFamily: 'ipv6',
      candidateType: 'host',
      scope: 'ipv6',
      rttMs: 14,
    });

    // 8. Subsequent traffic routes over DataChannel, not WSS.
    const wsCountBeforeDirectSend = ws.sent.length;
    adapter.sendInput(new TextEncoder().encode('ls\r'));
    await flushMicrotasks();
    expect(ws.sent.length).toBe(wsCountBeforeDirectSend);
    expect(decodeChannelSent(dc).filter((f) => f.kind === 'binary').length).toBeGreaterThan(0);

    // Incoming multi-chunk frame on DataChannel reassembles cleanly.
    const hostChunked = chunkP2pFrame(encodeP2pBinary(new Uint8Array([65, 66, 67, 68])), 3);
    for (const part of hostChunked) dc.simulateMessage(part);
    expect(Array.from(receivedBinary[receivedBinary.length - 1])).toEqual([65, 66, 67, 68]);
    expect(transitions.some((t) => t.mode === 'direct')).toBe(true);

    adapter.disconnect();
  });

  it('chunks large frames to <= 16 KiB and pauses/drains on DataChannel backpressure', async () => {
    const adapter = new HerdrClientAdapter(baseConfig('dev-2', 'tok-2'));
    const bootstrap = makeBootstrap({ sessionId: 'p2p_chunk_1234', attemptId: 'att_chunk' });
    const ws = openAndReady(adapter, bootstrap);
    await flushMicrotasks();

    const dc = latestRtc().dataChannel!;
    dc.simulateOpen();
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_cutover',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
      }),
    );
    await flushMicrotasks();
    dc.sentChunks = [];

    // 60 KiB binary payload -> 4 chunks (<= 16_384 bytes each).
    const payload = new Uint8Array(60_000);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;

    // Pause after the first chunk crosses high watermark.
    dc.bufferedAmount = P2P_DC_BUFFERED_HIGH_BYTES - P2P_DC_CHUNK_BYTES;
    dc.autoIncrementBufferedAmount = true;

    adapter.sendBinary(payload);
    expect(dc.sentChunks.length).toBe(1);
    expect(dc.sentChunks[0].byteLength).toBe(P2P_DC_CHUNK_BYTES);

    // Drain remaining chunks when bufferedAmount drops below threshold.
    dc.autoIncrementBufferedAmount = false;
    dc.simulateBufferedAmountLow(0);
    expect(dc.sentChunks.length).toBe(4);
    expect(dc.sentChunks.every((chunk) => chunk.byteLength <= P2P_DC_CHUNK_BYTES)).toBe(true);

    const decoded = decodeChannelSent(dc);
    expect(decoded).toHaveLength(1);
    expect(decoded[0].kind).toBe('binary');
    if (decoded[0].kind === 'binary') {
      expect(decoded[0].data).toEqual(payload);
    }

    adapter.disconnect();
  });

  it('respects startDelayMs before creating RTCPeerConnection', async () => {
    vi.useFakeTimers();
    const adapter = new HerdrClientAdapter(baseConfig('dev-3', 'tok-3'));
    openAndReady(adapter, makeBootstrap({ startDelayMs: 120 }));

    expect(adapter.getTransportMode()).toBe('negotiating');
    expect(rtcInstances()).toHaveLength(0);

    vi.advanceTimersByTime(119);
    expect(rtcInstances()).toHaveLength(0);

    vi.advanceTimersByTime(1);
    await flushMicrotasks();
    expect(rtcInstances()).toHaveLength(1);

    adapter.disconnect();
  });

  it('skips WebRTC on strategy=skip_hopeless, reports fatal dual_random_symmetric, and halts periodic retry', async () => {
    vi.useFakeTimers();
    const adapter = new HerdrClientAdapter({
      ...baseConfig('dev-4', 'tok-4'),
      pingIntervalMs: 600_000,
    });
    const bootstrap = makeBootstrap({
      strategy: 'skip_hopeless',
      hostNatType: 'symmetric_random',
    });
    const ws = openAndReady(adapter, bootstrap);
    await flushMicrotasks();

    expect(rtcInstances()).toHaveLength(0);
    expect(adapter.getTransportMode()).toBe('relay');
    expect(adapter.getTransportDetails()).toMatchObject({
      fallbackReason: 'dual_random_symmetric',
      fatal: true,
      strategy: 'skip_hopeless',
      hostNatType: 'symmetric_random',
    });
    expect(
      sentRelayJson(ws).some(
        (m) =>
          m.type === 'p2p_report' &&
          m.mode === 'relay' &&
          m.fallbackReason === 'dual_random_symmetric' &&
          m.fatal === true,
      ),
    ).toBe(true);

    // Must NOT keep retrying periodically every 60s when fatal === true.
    vi.advanceTimersByTime(300_000);
    expect(sentRelayJson(ws).filter((m) => m.type === 'p2p_retry')).toHaveLength(0);

    // Network `online` event DOES re-trigger retry!
    window.dispatchEvent(new Event('online'));
    expect(sentRelayJson(ws).filter((m) => m.type === 'p2p_retry')).toHaveLength(1);

    // Relay `p2p_retry_ready` resumes negotiation even after a previous fatal error.
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_retry_ready',
        p2p: makeBootstrap({ attemptId: 'att_after_online', strategy: 'standard' }),
      }),
    );
    await flushMicrotasks();
    expect(adapter.getTransportMode()).toBe('negotiating');
    expect(rtcInstances()).toHaveLength(1);

    adapter.disconnect();
  });

  it('detects privacy-extension WebRTC blocking (constructor throw and 0-candidate completion) and allows manual retry', async () => {
    vi.useFakeTimers();

    // Case A: constructor throws -> webrtc_blocked (fatal: true), no periodic retry.
    MockRTCPeerConnection.throwOnConstruct = new DOMException('Blocked', 'SecurityError');
    const adapterA = new HerdrClientAdapter({
      ...baseConfig('dev-5a', 'tok-5a'),
      pingIntervalMs: 600_000,
    });
    const wsA = openAndReady(adapterA, makeBootstrap({ attemptId: 'att_throw' }));
    await flushMicrotasks();

    expect(adapterA.getTransportMode()).toBe('relay');
    expect(adapterA.getTransportDetails()).toMatchObject({
      fallbackReason: 'webrtc_blocked',
      fatal: true,
    });
    expect(
      sentRelayJson(wsA).some(
        (m) => m.type === 'p2p_report' && m.fallbackReason === 'webrtc_blocked' && m.fatal === true,
      ),
    ).toBe(true);

    vi.advanceTimersByTime(300_000);
    expect(sentRelayJson(wsA).filter((m) => m.type === 'p2p_retry')).toHaveLength(0);

    // Manual retry click still works.
    adapterA.retryP2p();
    expect(sentRelayJson(wsA).filter((m) => m.type === 'p2p_retry')).toHaveLength(1);
    adapterA.disconnect();

    // Case B: ICE gathering finishes with 0 local candidates AND remote finishes
    // with 0 tcp-passive candidates -> fast-fails webrtc_blocked (fatal: true).
    const adapterB = new HerdrClientAdapter(baseConfig('dev-5b', 'tok-5b'));
    const wsB = openAndReady(adapterB, makeBootstrap({ attemptId: 'att_zero_cand' }));
    await flushMicrotasks();

    latestRtc().simulateIceCandidate(null);
    // Must stay negotiating while waiting for remote answer + possible tcp-passive candidates.
    expect(adapterB.getTransportMode()).toBe('negotiating');
    expect(
      sentRelayJson(wsB).some(
        (m) =>
          m.type === 'p2p_signal' && (m.signal as { kind?: string }).kind === 'end_of_candidates',
      ),
    ).toBe(true);

    wsB.simulateMessage(
      JSON.stringify({
        type: 'p2p_signal',
        sessionId: 'p2p_sess_12345678',
        attemptId: 'att_zero_cand',
        signal: {
          kind: 'answer',
          sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n',
        },
      }),
    );
    wsB.simulateMessage(
      JSON.stringify({
        type: 'p2p_signal',
        sessionId: 'p2p_sess_12345678',
        attemptId: 'att_zero_cand',
        signal: {
          kind: 'candidate',
          candidate: 'candidate:1 1 udp 2122260223 192.168.1.10 50000 typ host',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      }),
    );
    wsB.simulateMessage(
      JSON.stringify({
        type: 'p2p_signal',
        sessionId: 'p2p_sess_12345678',
        attemptId: 'att_zero_cand',
        signal: { kind: 'end_of_candidates' },
      }),
    );
    await flushMicrotasks();

    expect(adapterB.getTransportMode()).toBe('relay');
    expect(adapterB.getTransportDetails()).toMatchObject({
      fallbackReason: 'webrtc_blocked',
      fatal: true,
    });
    expect(
      sentRelayJson(wsB).some(
        (m) => m.type === 'p2p_report' && m.fallbackReason === 'webrtc_blocked' && m.fatal === true,
      ),
    ).toBe(true);
    adapterB.disconnect();
  });

  it('connects direct via ICE-TCP passive when browser emits 0 local candidates before remote answer arrives', async () => {
    const adapter = new HerdrClientAdapter(baseConfig('dev-5c', 'tok-5c'));
    const bootstrap = makeBootstrap({ attemptId: 'att_ice_tcp' });
    const ws = openAndReady(adapter, bootstrap);
    await flushMicrotasks();

    const pc = latestRtc();
    // Under disable_non_proxied_udp, Chromium emits 0 JS candidates and fires null early.
    pc.simulateIceCandidate(null);
    expect(adapter.getTransportMode()).toBe('negotiating');
    expect(pc.closed).toBe(false);

    // Remote answer + host ICE-TCP passive candidate + remote end_of_candidates arrive later.
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_signal',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
        signal: {
          kind: 'answer',
          sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n',
        },
      }),
    );
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_signal',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
        signal: {
          kind: 'candidate',
          candidate:
            'candidate:tcp1 1 tcp 1772093439 192.168.1.10 42049 typ host tcptype passive generation 0',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      }),
    );
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_signal',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
        signal: { kind: 'end_of_candidates' },
      }),
    );
    await flushMicrotasks();

    // Must remain negotiating so Chrome's internal 0.0.0.0:9 / :::9 TCP active port can dial.
    expect(adapter.getTransportMode()).toBe('negotiating');
    expect(pc.closed).toBe(false);

    pc.setStats([
      {
        id: 'pair-tcp',
        type: 'candidate-pair',
        state: 'succeeded',
        nominated: true,
        localCandidateId: 'loc-tcp',
        remoteCandidateId: 'rem-tcp',
        currentRoundTripTime: 0.016,
      },
      {
        id: 'loc-tcp',
        type: 'local-candidate',
        protocol: 'tcp',
        candidateType: 'prflx',
        address: '192.168.1.7',
      },
      {
        id: 'rem-tcp',
        type: 'remote-candidate',
        protocol: 'tcp',
        candidateType: 'host',
        address: '192.168.1.10',
      },
    ]);
    pc.simulateIceConnectionState('connected');
    pc.dataChannel?.simulateOpen();
    pc.dataChannel?.simulateMessage(
      encodeP2pJson({
        type: 'p2p_ready',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
      }),
    );
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_cutover',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
      }),
    );
    await flushMicrotasks();

    expect(adapter.getTransportMode()).toBe('direct');
    expect(adapter.getTransportDetails()).toMatchObject({
      protocol: 'tcp',
      scope: 'tcp',
      ipFamily: 'ipv4',
      candidateType: 'prflx',
      rttMs: 16,
    });
    adapter.disconnect();
  });

  it('schedules exponential backoff retry on non-fatal ice_failed / timeout and handles p2p_state updates', async () => {
    vi.useFakeTimers();
    const adapter = new HerdrClientAdapter(baseConfig('dev-6', 'tok-6'));
    const bootstrap = makeBootstrap({ attemptId: 'att_ice_fail' });
    const ws = openAndReady(adapter, bootstrap);
    await flushMicrotasks();

    const pc1 = latestRtc();
    pc1.simulateIceCandidate({
      candidate: 'candidate:1 1 udp 2122260223 192.168.1.5 55555 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });
    pc1.simulateIceConnectionState('failed');

    expect(adapter.getTransportMode()).toBe('relay');
    expect(adapter.getTransportDetails()).toMatchObject({
      fallbackReason: 'ice_failed',
      fatal: false,
    });

    // Non-fatal failure schedules backoff retry after P2P_RETRY_INITIAL_MS (5s).
    vi.advanceTimersByTime(P2P_RETRY_INITIAL_MS - 1);
    expect(sentRelayJson(ws).filter((m) => m.type === 'p2p_retry')).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(sentRelayJson(ws).filter((m) => m.type === 'p2p_retry')).toHaveLength(1);

    // Retry timeout -> falls back with timeout (non-fatal).
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_retry_ready',
        p2p: makeBootstrap({ attemptId: 'att_timeout' }),
      }),
    );
    await flushMicrotasks();
    vi.advanceTimersByTime(P2P_ICE_TIMEOUT_MS);
    expect(adapter.getTransportDetails().fallbackReason).toBe('timeout');
    expect(adapter.getTransportDetails().fatal).toBe(false);

    // Server p2p_state enriches direct state with authoritative host scope (upnp).
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_retry_ready',
        p2p: makeBootstrap({ attemptId: 'att_upnp' }),
      }),
    );
    await flushMicrotasks();
    const pc3 = latestRtc();
    pc3.setStats([
      {
        id: 'p1',
        type: 'candidate-pair',
        state: 'succeeded',
        nominated: true,
        localCandidateId: 'l1',
        remoteCandidateId: 'r1',
        currentRoundTripTime: 0.022,
      },
      {
        id: 'l1',
        type: 'local-candidate',
        protocol: 'udp',
        candidateType: 'srflx',
        address: '198.51.100.2',
      },
      {
        id: 'r1',
        type: 'remote-candidate',
        protocol: 'udp',
        candidateType: 'host',
        address: '203.0.113.8',
      },
    ]);
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_state',
        sessionId: bootstrap.sessionId,
        attemptId: 'att_upnp',
        mode: 'negotiating',
        scope: 'upnp',
      }),
    );
    pc3.dataChannel!.simulateOpen();
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_cutover',
        sessionId: bootstrap.sessionId,
        attemptId: 'att_upnp',
      }),
    );
    await flushMicrotasks();
    expect(adapter.getTransportMode()).toBe('direct');
    expect(adapter.getTransportDetails()).toMatchObject({
      scope: 'upnp',
      protocol: 'udp',
      ipFamily: 'ipv4',
      rttMs: 22,
    });

    adapter.disconnect();
  });

  it('reports webrtc_unsupported when browser lacks RTCPeerConnection', () => {
    delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
    const adapter = new HerdrClientAdapter(baseConfig('dev-7', 'tok-7'));
    const ws = openAndReady(adapter, undefined, 'remote');

    const hello = sentRelayJson(ws).find((m) => m.type === 'hello');
    expect(hello?.capabilities).not.toContain('p2p_webrtc');
    expect(adapter.getTransportMode()).toBe('relay');
    expect(adapter.getTransportDetails()).toMatchObject({
      fallbackReason: 'webrtc_unsupported',
      fatal: true,
    });
    expect(
      sentRelayJson(ws).some(
        (m) =>
          m.type === 'p2p_report' &&
          m.mode === 'relay' &&
          m.fallbackReason === 'webrtc_unsupported' &&
          m.fatal === true,
      ),
    ).toBe(true);
    adapter.disconnect();
  });

  it('reports webrtc_blocked when a privacy extension overwrites RTCPeerConnection with undefined', () => {
    Object.defineProperty(globalThis, 'RTCPeerConnection', {
      value: undefined,
      writable: true,
      configurable: true,
    });
    const adapter = new HerdrClientAdapter(baseConfig('dev-7b', 'tok-7b'));
    const ws = openAndReady(adapter, undefined, 'remote');

    const hello = sentRelayJson(ws).find((m) => m.type === 'hello');
    expect(hello?.capabilities).not.toContain('p2p_webrtc');
    expect(adapter.getTransportMode()).toBe('relay');
    expect(adapter.getTransportDetails()).toMatchObject({
      fallbackReason: 'webrtc_blocked',
      fatal: true,
    });
    expect(
      sentRelayJson(ws).some(
        (m) =>
          m.type === 'p2p_report' &&
          m.mode === 'relay' &&
          m.fallbackReason === 'webrtc_blocked' &&
          m.fatal === true,
      ),
    ).toBe(true);
    adapter.disconnect();

    // Also covers webkitRTCPeerConnection overwritten when RTCPeerConnection is absent.
    delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
    Object.defineProperty(globalThis, 'webkitRTCPeerConnection', {
      value: undefined,
      writable: true,
      configurable: true,
    });
    try {
      const adapterWebkit = new HerdrClientAdapter(baseConfig('dev-7c', 'tok-7c'));
      const wsWebkit = openAndReady(adapterWebkit, makeBootstrap({ attemptId: 'att_wk' }));
      expect(adapterWebkit.getTransportDetails()).toMatchObject({
        fallbackReason: 'webrtc_blocked',
        fatal: true,
      });
      expect(
        sentRelayJson(wsWebkit).some(
          (m) =>
            m.type === 'p2p_report' &&
            m.mode === 'relay' &&
            m.fallbackReason === 'webrtc_blocked' &&
            m.fatal === true,
        ),
      ).toBe(true);
      adapterWebkit.disconnect();
    } finally {
      delete (globalThis as { webkitRTCPeerConnection?: unknown }).webkitRTCPeerConnection;
    }
  });

  it('resets P2P state on host_reconnecting so session_restarted re-emits identical relay details', () => {
    const adapter = new HerdrClientAdapter(baseConfig('dev-8', 'tok-8'));
    const transitions: Array<{ mode: TransportMode; details: P2pTransportDetails }> = [];
    adapter.on('transportChange', (mode, details) => transitions.push({ mode, details }));

    const hopeless = makeBootstrap({
      strategy: 'skip_hopeless',
      hostNatType: 'symmetric_random',
    });
    const ws = openAndReady(adapter, hopeless);
    expect(adapter.getTransportDetails()).toMatchObject({
      fallbackReason: 'dual_random_symmetric',
      fatal: true,
    });

    transitions.length = 0;
    ws.simulateMessage(JSON.stringify({ type: 'host_reconnecting', code: 'host_reconnecting' }));
    expect(adapter.getTransportMode()).toBe('relay');
    expect(adapter.getTransportDetails()).toEqual({});
    expect(transitions).toEqual([{ mode: 'relay', details: {} }]);

    transitions.length = 0;
    ws.simulateMessage(
      JSON.stringify({
        type: 'session_restarted',
        relayMode: 'remote',
        p2p: makeBootstrap({
          sessionId: 'p2p_sess_restarted',
          attemptId: 'att_restarted',
          strategy: 'skip_hopeless',
          hostNatType: 'symmetric_random',
        }),
      }),
    );
    expect(transitions).toEqual([
      {
        mode: 'relay',
        details: {
          fallbackReason: 'dual_random_symmetric',
          fatal: true,
          strategy: 'skip_hopeless',
          hostNatType: 'symmetric_random',
        },
      },
    ]);
    adapter.disconnect();
  });

  it('ignores duplicate p2p_cutover frames once direct mode is already active', async () => {
    const adapter = new HerdrClientAdapter(baseConfig('dev-9', 'tok-9'));
    const bootstrap = makeBootstrap({ sessionId: 'p2p_dup_cutover', attemptId: 'att_dup' });
    const ws = openAndReady(adapter, bootstrap);
    await flushMicrotasks();

    const dc = latestRtc().dataChannel!;
    dc.simulateOpen();

    const cutoverMsg = JSON.stringify({
      type: 'p2p_cutover',
      sessionId: bootstrap.sessionId,
      attemptId: bootstrap.attemptId,
    });
    ws.simulateMessage(cutoverMsg);
    await flushMicrotasks();
    expect(adapter.getTransportMode()).toBe('direct');

    const ackCountBefore = decodeChannelSent(dc).filter(
      (f) => f.kind === 'json' && JSON.parse(f.text).type === 'p2p_cutover_ack',
    ).length;
    const directReportsBefore = sentRelayJson(ws).filter(
      (m) => m.type === 'p2p_report' && m.mode === 'direct',
    ).length;
    expect(ackCountBefore).toBe(1);
    expect(directReportsBefore).toBe(1);

    // Duplicate cutover frame must be a strict no-op.
    ws.simulateMessage(cutoverMsg);
    await flushMicrotasks();

    const ackCountAfter = decodeChannelSent(dc).filter(
      (f) => f.kind === 'json' && JSON.parse(f.text).type === 'p2p_cutover_ack',
    ).length;
    const directReportsAfter = sentRelayJson(ws).filter(
      (m) => m.type === 'p2p_report' && m.mode === 'direct',
    ).length;
    expect(ackCountAfter).toBe(1);
    expect(directReportsAfter).toBe(1);
    adapter.disconnect();
  });

  it('negotiates p2p_compress + p2p_binary_chunks, compresses >= 1024B frames, and transfers 0x04 binary chunks', async () => {
    const adapter = new HerdrClientAdapter(baseConfig('dev-comp', 'tok-comp'));
    const receivedBinary: Uint8Array[] = [];
    const receivedLists: unknown[] = [];
    const receivedDownloadChunks: Array<{
      requestId: string;
      index: number;
      data?: Uint8Array;
      dataBase64?: string;
    }> = [];
    adapter.on('binaryData', (bytes) => receivedBinary.push(bytes));
    adapter.on('fsListResponse', (msg) => receivedLists.push(msg));
    adapter.on('fsDownloadChunk', (msg) => receivedDownloadChunks.push(msg));

    const bootstrap = makeBootstrap({ sessionId: 'p2p_comp_1234', attemptId: 'att_comp' });
    const ws = openAndReady(adapter, bootstrap);
    await flushMicrotasks();

    const dc = latestRtc().dataChannel!;
    dc.simulateOpen();
    const helloFrame = decodeChannelSent(dc)[0];
    expect(helloFrame?.kind).toBe('json');
    const hello = JSON.parse((helloFrame as { text: string }).text);
    expect(hello.capabilities).toContain(CAPABILITY.p2pCompress);
    expect(hello.capabilities).toContain(CAPABILITY.p2pBinaryChunks);

    dc.simulateMessage(
      encodeP2pJson({
        type: 'p2p_ready',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
        capabilities: [CAPABILITY.p2pCompress, CAPABILITY.p2pBinaryChunks],
      }),
    );
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_cutover',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
      }),
    );
    await flushMicrotasks();
    dc.sentChunks = [];

    // 1. Outbound: small (< 1024B) stays raw 0x00; compressible >= 1024B uses 0x02; incompressible uses 0x00.
    const smallKey = new Uint8Array(new TextEncoder().encode('a'));
    const bigText = new Uint8Array(
      new TextEncoder().encode('repeat-outbound-ansi-cell '.repeat(200)),
    );
    const randomBytes = new Uint8Array(crypto.randomBytes(2_048));
    const bigJson = {
      type: 'paste_file',
      mime: 'application/octet-stream',
      name: 'note.txt',
      dataBase64: 'AAAA'.repeat(600),
    } as const;

    adapter.sendBinary(smallKey);
    adapter.sendBinary(bigText);
    adapter.sendBinary(randomBytes);
    adapter.sendJson(bigJson);

    await vi.waitFor(() => expect(decodeChannelSent(dc)).toHaveLength(4));
    const outbound = decodeChannelSent(dc);
    expect(outbound[0]).toEqual({ kind: 'binary', data: smallKey });
    expect(outbound[1].kind).toBe('binary_deflate');
    if (outbound[1].kind === 'binary_deflate') {
      expect(outbound[1].data.byteLength * 5).toBeLessThan(bigText.byteLength);
      expect(new Uint8Array(zlib.inflateRawSync(outbound[1].data))).toEqual(bigText);
    }
    expect(outbound[2]).toEqual({ kind: 'binary', data: randomBytes });
    expect(outbound[3].kind).toBe('json_deflate');
    if (outbound[3].kind === 'json_deflate') {
      const inflated = zlib.inflateRawSync(outbound[3].data).toString('utf8');
      expect(JSON.parse(inflated)).toEqual(bigJson);
    }

    // 2. Outbound 0x04 binary paste chunk skips Base64.
    dc.sentChunks = [];
    const uploadSlice = new Uint8Array(crypto.randomBytes(4_096));
    expect(adapter.sendPasteFileChunkBinary('up_bin_1', 2, uploadSlice)).toBe(true);
    const sentChunkFrames = decodeChannelSent(dc);
    expect(sentChunkFrames).toHaveLength(1);
    expect(sentChunkFrames[0]).toEqual({
      kind: 'binary_chunk',
      meta: { type: 'paste_file_chunk', requestId: 'up_bin_1', index: 2 },
      data: uploadSlice,
    });

    // 3. Inbound host-compressed 0x02 binary, 0x03 JSON, and 0x04 binary download chunk.
    const hostAnsi = new Uint8Array(
      new TextEncoder().encode('\x1b[36mhost-redraw-row\x1b[0m\r\n'.repeat(200)),
    );
    const hostList = {
      type: 'fs_list_response',
      requestId: 'ls_1',
      cwd: '/work',
      entries: Array.from({ length: 60 }, (_, i) => ({
        name: `file-${i}.txt`,
        kind: 'file',
        size: 128,
        mtimeMs: 1_700_000_000_000,
      })),
    };
    const downloadSlice = new Uint8Array(crypto.randomBytes(8_192));

    dc.simulateMessage(encodeP2pCompressedBinary(zlib.deflateRawSync(hostAnsi, { level: 3 })));
    dc.simulateMessage(
      encodeP2pCompressedJson(
        zlib.deflateRawSync(Buffer.from(JSON.stringify(hostList), 'utf8'), { level: 3 }),
      ),
    );
    dc.simulateMessage(
      encodeP2pBinaryChunk(
        { type: 'fs_download_chunk', requestId: 'dl_bin_1', index: 0 },
        downloadSlice,
      ),
    );

    await vi.waitFor(() => expect(receivedDownloadChunks).toHaveLength(1));
    expect(receivedBinary[receivedBinary.length - 1]).toEqual(hostAnsi);
    expect(receivedLists[0]).toEqual(hostList);
    expect(receivedDownloadChunks[0]).toEqual({
      type: 'fs_download_chunk',
      requestId: 'dl_bin_1',
      index: 0,
      data: downloadSlice,
    });

    // 4. Inbound decompression bomb (> P2P_MAX_MESSAGE_BYTES) cleanly drops direct P2P to relay.
    const bombWire = zlib.deflateRawSync(
      Buffer.alloc(P2P_MAX_MESSAGE_BYTES + 2 * 1024 * 1024, 0x41),
      { level: 9 },
    );
    dc.simulateMessage(encodeP2pCompressedBinary(bombWire));
    await vi.waitFor(() => expect(adapter.getTransportMode()).toBe('relay'));
    expect(adapter.getTransportDetails().fallbackReason).toBe('disconnected');

    adapter.disconnect();
  });

  it('falls back gracefully when CompressionStream is absent or host is legacy without capabilities', async () => {
    // Case A: browser lacks CompressionStream -> omits p2p_compress from p2p_hello.
    const origCs = (globalThis as { CompressionStream?: unknown }).CompressionStream;
    (globalThis as { CompressionStream?: unknown }).CompressionStream = undefined;
    try {
      const adapter = new HerdrClientAdapter(baseConfig('dev-nocs', 'tok-nocs'));
      const bootstrap = makeBootstrap({ sessionId: 'p2p_nocs_1234', attemptId: 'att_nocs' });
      openAndReady(adapter, bootstrap);
      await flushMicrotasks();

      const dc = latestRtc().dataChannel!;
      dc.simulateOpen();
      const hello = JSON.parse((decodeChannelSent(dc)[0] as { text: string }).text);
      expect(hello.capabilities).toEqual([CAPABILITY.p2pBinaryChunks]);
      adapter.disconnect();
    } finally {
      (globalThis as { CompressionStream?: unknown }).CompressionStream = origCs;
    }

    // Case B: CompressionStream exists but throws on 'deflate-raw' -> omits p2p_compress.
    (globalThis as { CompressionStream?: unknown }).CompressionStream = class {
      constructor(format: string) {
        if (format === 'deflate-raw') throw new TypeError('unsupported format');
      }
    };
    try {
      const adapter = new HerdrClientAdapter(baseConfig('dev-badfmt', 'tok-badfmt'));
      const bootstrap = makeBootstrap({ sessionId: 'p2p_badf_1234', attemptId: 'att_badf' });
      openAndReady(adapter, bootstrap);
      await flushMicrotasks();

      const dc = latestRtc().dataChannel!;
      dc.simulateOpen();
      const hello = JSON.parse((decodeChannelSent(dc)[0] as { text: string }).text);
      expect(hello.capabilities).toEqual([CAPABILITY.p2pBinaryChunks]);
      adapter.disconnect();
    } finally {
      (globalThis as { CompressionStream?: unknown }).CompressionStream = origCs;
    }

    // Case C: legacy host replies p2p_ready without capabilities -> no compression and no 0x04 chunks.
    const adapter = new HerdrClientAdapter(baseConfig('dev-leg', 'tok-leg'));
    const bootstrap = makeBootstrap({ sessionId: 'p2p_leg_1234', attemptId: 'att_leg' });
    const ws = openAndReady(adapter, bootstrap);
    await flushMicrotasks();

    const dc = latestRtc().dataChannel!;
    dc.simulateOpen();
    dc.simulateMessage(
      encodeP2pJson({
        type: 'p2p_ready',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
      }),
    );
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_cutover',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
      }),
    );
    await flushMicrotasks();
    dc.sentChunks = [];

    const bigRepetitive = new Uint8Array(P2P_COMPRESS_THRESHOLD_BYTES * 4).fill(0x41);
    adapter.sendBinary(bigRepetitive);
    const sent = decodeChannelSent(dc);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({ kind: 'binary', data: bigRepetitive });
    expect(adapter.sendPasteFileChunkBinary('up_leg', 0, new Uint8Array([1, 2, 3]))).toBe(false);
    expect(adapter.getTransportMode()).toBe('direct');
    adapter.disconnect();
  });
});

describe('extractWebRtcStats', () => {
  it('classifies LAN, VPN, ICE-TCP, TURN relay, and survives getStats errors', async () => {
    const cases: Array<{
      name: string;
      local: Record<string, unknown>;
      remote: Record<string, unknown>;
      rttSec?: number;
      expected: Partial<P2pTransportDetails>;
    }> = [
      {
        name: 'LAN host IPv4',
        local: {
          id: 'l',
          type: 'local-candidate',
          protocol: 'udp',
          candidateType: 'host',
          address: '192.168.1.5',
        },
        remote: {
          id: 'r',
          type: 'remote-candidate',
          protocol: 'udp',
          candidateType: 'host',
          address: '192.168.1.10',
        },
        rttSec: 0.002,
        expected: {
          protocol: 'udp',
          ipFamily: 'ipv4',
          candidateType: 'host',
          scope: 'lan',
          rttMs: 2,
        },
      },
      {
        name: 'Tailscale VPN CGNAT IPv4',
        local: {
          id: 'l',
          type: 'local-candidate',
          protocol: 'udp',
          candidateType: 'host',
          address: '100.100.1.2',
        },
        remote: {
          id: 'r',
          type: 'remote-candidate',
          protocol: 'udp',
          candidateType: 'host',
          address: '100.100.1.9',
        },
        rttSec: 0.018,
        expected: {
          protocol: 'udp',
          ipFamily: 'ipv4',
          candidateType: 'host',
          scope: 'vpn',
          rttMs: 18,
        },
      },
      {
        name: 'ICE-TCP direct',
        local: {
          id: 'l',
          type: 'local-candidate',
          protocol: 'tcp',
          candidateType: 'host',
          ip: '203.0.113.5',
        },
        remote: {
          id: 'r',
          type: 'remote-candidate',
          protocol: 'tcp',
          candidateType: 'host',
          ip: '203.0.113.9',
        },
        rttSec: 0.031,
        expected: {
          protocol: 'tcp',
          ipFamily: 'ipv4',
          candidateType: 'host',
          scope: 'tcp',
          rttMs: 31,
        },
      },
      {
        name: 'TURN relay over TCP',
        local: {
          id: 'l',
          type: 'local-candidate',
          protocol: 'tcp',
          candidateType: 'relay',
          address: '198.51.100.9',
        },
        remote: {
          id: 'r',
          type: 'remote-candidate',
          protocol: 'udp',
          candidateType: 'srflx',
          address: '203.0.113.9',
        },
        rttSec: 0.045,
        expected: {
          protocol: 'tcp',
          ipFamily: 'ipv4',
          candidateType: 'relay',
          scope: 'turn',
          rttMs: 45,
        },
      },
    ];

    for (const tc of cases) {
      const pc = new MockRTCPeerConnection();
      pc.setStats([
        {
          id: 'pair',
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          localCandidateId: 'l',
          remoteCandidateId: 'r',
          currentRoundTripTime: tc.rttSec,
        },
        tc.local,
        tc.remote,
      ]);
      const stats = await extractWebRtcStats(pc as unknown as RTCPeerConnection);
      expect(stats, tc.name).toEqual(tc.expected);
    }

    const broken = new MockRTCPeerConnection();
    broken.statsError = new Error('Safari getStats failure');
    expect(await extractWebRtcStats(broken as unknown as RTCPeerConnection)).toEqual({});
  });

  it('runs birthday_punch probe pool, closes losing probes on birthday_winner, and cuts over to direct', async () => {
    vi.useFakeTimers();
    const fp = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0'))
      .join(':')
      .toUpperCase();
    let offerSeq = 0;

    class BirthdayMockPc extends MockRTCPeerConnection {
      public static async generateCertificate() {
        return {} as RTCCertificate;
      }
      public override async createOffer(): Promise<RTCSessionDescriptionInit> {
        offerSeq += 1;
        const ufrag = `bduf${String(offerSeq).padStart(4, '0')}`;
        const pwd = `birthdaybrowserpwd${String(offerSeq).padStart(8, '0')}`;
        return {
          type: 'offer',
          sdp: [
            'v=0',
            'o=- 1 2 IN IP4 127.0.0.1',
            's=-',
            't=0 0',
            'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
            `a=ice-ufrag:${ufrag}`,
            `a=ice-pwd:${pwd}`,
            `a=fingerprint:sha-256 ${fp}`,
            'a=setup:actpass',
            'a=mid:0',
            'a=sctp-port:5000',
            'a=max-message-size:262144',
            '',
          ].join('\r\n'),
        };
      }
    }

    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = BirthdayMockPc;
    const adapter = new HerdrClientAdapter(baseConfig('client-bday', 'tok'));
    const ws = openAndReady(adapter, makeBootstrap({ strategy: 'birthday_punch' }));
    await flushMicrotasks();

    // First PC is the STUN discovery probe: feed 2 srflx IPv4 candidates from China Telecom IP.
    const probePc = rtcInstances()[0];
    probePc.simulateIceCandidate({
      candidate: 'candidate:1 1 udp 1677729535 198.51.100.7 41000 typ srflx raddr 0.0.0.0 rport 0',
    });
    probePc.simulateIceCandidate({
      candidate: 'candidate:2 1 udp 1677729535 198.51.100.7 59321 typ srflx raddr 0.0.0.0 rport 0',
    });
    probePc.simulateIceCandidate(null);
    await vi.advanceTimersByTimeAsync(250);
    await flushMicrotasks();

    const offerMsg = sentRelayJson(ws).find(
      (m) =>
        m.type === 'p2p_signal' &&
        (m.signal as Record<string, unknown> | undefined)?.kind === 'birthday_offers',
    );
    expect(offerMsg).toBeDefined();
    const offersSig = offerMsg?.signal as {
      clientIp: string;
      observedPorts: number[];
      peers: Array<{ ufrag: string; pwd: string }>;
    };
    expect(offersSig.clientIp).toBe('198.51.100.7');
    expect(offersSig.observedPorts).toEqual([41000, 59321]);
    expect(offersSig.peers.length).toBeGreaterThanOrEqual(32);

    // Host sends birthday_host_ready -> browser applies synthetic answer to probes.
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_signal',
        sessionId: 'p2p_sess_12345678',
        attemptId: 'att_1',
        signal: {
          kind: 'birthday_host_ready',
          hostIp: '203.0.113.10',
          hostPort: 55492,
          ufrag: 'hbd1abcd',
          pwd: 'hostbirthdaypassword123456',
          fingerprint: fp,
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(200);
    await flushMicrotasks();

    const winningUfrag = offersSig.peers[3].ufrag;
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_signal',
        sessionId: 'p2p_sess_12345678',
        attemptId: 'att_1',
        signal: { kind: 'birthday_winner', ufrag: winningUfrag },
      }),
    );
    await flushMicrotasks();

    // Probe PC + all losing pool PCs are closed; only the single winning PC stays open!
    const allPcs = rtcInstances();
    const openPcs = allPcs.filter((pc) => !pc.closed);
    expect(openPcs.length).toBe(1);
    const winningDc = openPcs[0].dataChannel!;
    expect(winningDc).toBeTruthy();

    // Complete p2p_hello -> p2p_ready -> p2p_cutover -> direct
    winningDc.simulateOpen();
    const sent = decodeChannelSent(winningDc);
    expect(sent.length).toBe(1);
    expect(JSON.parse((sent[0] as { text: string }).text).type).toBe('p2p_hello');

    winningDc.simulateMessage(
      encodeP2pJson({ type: 'p2p_ready', sessionId: 'p2p_sess_12345678', attemptId: 'att_1' }),
    );
    ws.simulateMessage(
      JSON.stringify({
        type: 'p2p_cutover',
        sessionId: 'p2p_sess_12345678',
        attemptId: 'att_1',
      }),
    );
    await flushMicrotasks();

    expect(adapter.getTransportMode()).toBe('direct');
    adapter.disconnect();
    expect(openPcs[0].closed).toBe(true);
  });
});

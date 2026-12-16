import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import zlib from 'node:zlib';
import { test } from 'vitest';
import {
  CAPABILITY,
  P2P_COMPRESS_THRESHOLD_BYTES,
  P2P_DC_BUFFERED_HIGH_BYTES,
  P2P_DC_BUFFERED_LOW_BYTES,
  P2P_DC_CHUNK_BYTES,
  P2P_FRAME_KIND_BINARY,
  P2P_FRAME_KIND_BINARY_DEFLATE,
  P2P_FRAME_KIND_JSON,
  P2P_FRAME_KIND_JSON_DEFLATE,
  P2P_MAX_MESSAGE_BYTES,
  P2pDataChannelBridge,
  P2pFrameDecoder,
  encodeP2pBinary,
  encodeP2pCompressedBinary,
  encodeP2pCompressedJson,
} from 'herdr-remote-relay/protocol';
import { AutoNatProbeManager } from '../src/connector/p2p-autonat.js';
import {
  decodeHostP2pFrame,
  encodeHostP2pBinary,
  encodeHostP2pJson,
} from '../src/connector/p2p-codec.js';
import { DirectEndpointHost } from '../src/connector/p2p-endpoint-host.js';
import { mergeHostIceServers } from '../src/connector/p2p-ice-helpers.js';
import {
  consumeP2pHelloAuth,
  createP2pAttemptState,
  resolveDirectPortRange,
} from '../src/connector/p2p-loader.js';
import { P2pPeers } from '../src/connector/p2p-peers.js';
import {
  P2pPinholeWarmer,
  isAllowedCandidatePair,
  isBlockedLocalCandidateLine,
} from '../src/connector/p2p-punch.js';
import { WebRtcHostSession } from '../src/connector/p2p-webrtc.js';

function createFakeWerift() {
  const instances = [];
  class FakePeerConnection {
    constructor(config) {
      this.config = config;
      this.addedRemoteCandidates = [];
      this.iceGatheringState = 'new';
      this.iceConnectionState = 'new';
      this.connectionState = 'new';
      this.localDescription = null;
      this.closed = false;
      instances.push(this);
    }

    async setRemoteDescription(desc) {
      this.remoteDescription = desc;
    }

    async createAnswer() {
      return { type: 'answer', sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' };
    }

    async setLocalDescription(desc) {
      this.localDescription = desc;
    }

    async addIceCandidate(candidate) {
      this.addedRemoteCandidates.push(candidate);
    }

    async getStats() {
      return new Map();
    }

    async close() {
      this.closed = true;
    }
  }
  return { werift: { RTCPeerConnection: FakePeerConnection }, instances };
}

function makeHostContext(overrides = {}) {
  return {
    natType: 'port_restricted',
    ipv6Status: 'none',
    upnpMapped: { udp: false, tcp: false },
    upnpAvailable: undefined,
    iceTcpEnabled: true,
    probedStunUrls: [],
    blockedInterfaceIps: new Set(['172.17.0.1']),
    portMapper: null,
    allowLoopbackForTest: false,
    ...overrides,
  };
}

test('symmetric NAT browser port prediction withholds remote end_of_candidates until predicted candidates are added', async () => {
  const { werift, instances } = createFakeWerift();
  const localSignals = [];
  const detectedNats = [];

  const session = new WebRtcHostSession(
    werift,
    {
      sessionId: 'p2p_sym_browser_1',
      attemptId: 'att_1',
      token: 'tok_0123456789abcdef',
      iceServers: [{ urls: 'stun:relay.example.com:3478' }],
      strategy: 'predict_browser_ports',
    },
    makeHostContext(),
    {
      onLocalSignal: (sig) => localSignals.push(sig),
      onChannelOpen: () => {},
      onFrame: () => {},
      onFailure: () => {},
      onBrowserNatDetected: (natType, stride) => detectedNats.push({ natType, stride }),
    },
  );
  session.start();
  assert.equal(instances.length, 1);
  const pc = instances[0];

  // Verify werift config disables default Google STUN, enables Trickle + ICE-TCP, and blocks Clash/Docker pairs.
  assert.equal(pc.config.iceUseDefaultStunServer, false);
  assert.equal(pc.config.iceGatheringCompletion, 'standard');
  assert.equal(pc.config.iceUseTcp, true);
  assert.equal(pc.config.iceTcpPassive, true);
  assert.equal(pc.config.iceAdditionalHostAddresses, undefined);
  assert.equal(
    pc.config.iceFilterCandidatePair({
      localCandidate: { host: '198.18.0.1' },
      remoteCandidate: { host: '203.0.113.10' },
    }),
    false,
  );
  assert.equal(
    pc.config.iceFilterCandidatePair({
      localCandidate: { host: '172.17.0.1' },
      remoteCandidate: { host: '203.0.113.10' },
    }),
    false,
  );
  assert.equal(
    pc.config.iceFilterCandidatePair({
      localCandidate: { host: '192.168.1.10' },
      remoteCandidate: { host: '203.0.113.10' },
    }),
    true,
  );

  session.handleRemoteSignal({ kind: 'offer', sdp: 'v=0\r\n' });
  // Clash Fake-IP remote candidate must be dropped before reaching werift.
  session.handleRemoteSignal({
    kind: 'candidate',
    candidate: 'candidate:fake 1 udp 1686052607 198.18.0.5 41000 typ srflx raddr 0.0.0.0 rport 0',
    sdpMid: '0',
    sdpMLineIndex: 0,
  });
  // Two browser srflx candidates from distinct STUN servers with stride +2.
  session.handleRemoteSignal({
    kind: 'candidate',
    candidate: 'candidate:s1 1 udp 1686052607 203.0.113.10 40000 typ srflx raddr 0.0.0.0 rport 0',
    sdpMid: '0',
    sdpMLineIndex: 0,
  });
  session.handleRemoteSignal({
    kind: 'candidate',
    candidate: 'candidate:s2 1 udp 1686052607 203.0.113.10 40002 typ srflx raddr 0.0.0.0 rport 0',
    sdpMid: '0',
    sdpMLineIndex: 0,
  });
  session.handleRemoteSignal({ kind: 'end_of_candidates' });

  await new Promise((r) => setTimeout(r, 30));

  assert.deepEqual(detectedNats, [{ natType: 'symmetric_sequential', stride: 2 }]);
  const nullIndex = pc.addedRemoteCandidates.indexOf(null);
  assert.ok(nullIndex > 2, 'end_of_candidates null must arrive AFTER predicted candidates');
  assert.equal(
    pc.addedRemoteCandidates.length - 1,
    nullIndex,
    'no candidates may be added after end_of_candidates null',
  );

  const beforeNull = pc.addedRemoteCandidates.slice(0, nullIndex).map((c) => c.candidate);
  assert.equal(
    beforeNull.some((line) => line.includes('198.18.0.5')),
    false,
  );
  assert.ok(beforeNull.some((line) => line.includes('203.0.113.10 40004 typ srflx')));
  assert.ok(beforeNull.some((line) => line.includes('203.0.113.10 40006 typ srflx')));

  session.close();
});

test('host symmetric_sequential strategy trickles predicted local srflx ports to browser', async () => {
  const { werift, instances } = createFakeWerift();
  const localSignals = [];

  const session = new WebRtcHostSession(
    werift,
    {
      sessionId: 'p2p_sym_host_1',
      attemptId: 'att_2',
      token: 'tok_0123456789abcdef',
      iceServers: [],
      strategy: 'predict_host_ports',
    },
    makeHostContext({ natType: 'symmetric_sequential', portStride: 3 }),
    {
      onLocalSignal: (sig) => localSignals.push(sig),
      onChannelOpen: () => {},
      onFrame: () => {},
      onFailure: () => {},
    },
  );
  session.start();
  const pc = instances[0];

  // Blocked local candidates (Clash Fake-IP + Docker) are suppressed from outbound signaling.
  pc.onicecandidate({
    candidate: {
      candidate: 'candidate:blk 1 udp 2122260223 198.18.0.0 41234 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    },
  });
  pc.onicecandidate({
    candidate: {
      candidate: 'candidate:doc 1 udp 2122260223 172.17.0.1 41235 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    },
  });
  // Local srflx candidate triggers 20 predicted srflx candidates at stride +3.
  pc.onicecandidate({
    candidate: {
      candidate:
        'candidate:loc 1 udp 1686052607 198.51.100.5 50000 typ srflx raddr 192.168.1.10 rport 50000',
      sdpMid: '0',
      sdpMLineIndex: 0,
    },
  });

  const cands = localSignals.filter((s) => s.kind === 'candidate').map((s) => s.candidate);
  assert.equal(
    cands.some((c) => c.includes('198.18.0.0') || c.includes('172.17.0.1')),
    false,
  );
  assert.ok(cands.some((c) => c.includes('198.51.100.5 50000 typ srflx')));
  assert.ok(cands.some((c) => c.includes('198.51.100.5 50003 typ srflx')));
  assert.ok(cands.some((c) => c.includes('198.51.100.5 50060 typ srflx')));
  assert.equal(cands.length, 21);

  session.close();
});

test('UPnP mapped candidates are trickled for bound UDP and TCP passive ports without iceAdditionalHostAddresses', async () => {
  const { werift, instances } = createFakeWerift();
  const localSignals = [];
  const mappedCalls = [];
  const unmappedCalls = [];

  const fakeMapper = {
    async mapPort(req) {
      mappedCalls.push(req);
      return {
        protocol: req.protocol,
        externalIp: '203.0.113.55',
        externalPort: req.internalPort,
        internalPort: req.internalPort,
        leaseDurationSec: 3_600,
        method: 'upnp',
      };
    },
    async unmapPort(protocol, internalPort) {
      unmappedCalls.push({ protocol, internalPort });
    },
  };

  const session = new WebRtcHostSession(
    werift,
    {
      sessionId: 'p2p_upnp_1',
      attemptId: 'att_3',
      token: 'tok_0123456789abcdef',
      iceServers: [],
      strategy: 'standard',
    },
    makeHostContext({ portMapper: fakeMapper, upnpAvailable: true }),
    {
      onLocalSignal: (sig) => localSignals.push(sig),
      onChannelOpen: () => {},
      onFrame: () => {},
      onFailure: () => {},
    },
    { upnpMapTimeoutMs: 500 },
  );
  session.start();
  const pc = instances[0];
  assert.equal(pc.config.iceAdditionalHostAddresses, undefined);

  pc.onicecandidate({
    candidate: {
      candidate: 'candidate:h1 1 udp 2122260223 192.168.1.10 45001 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    },
  });
  pc.onicecandidate({
    candidate: {
      candidate: 'candidate:h2 1 tcp 1772093439 192.168.1.10 45002 typ host tcptype passive',
      sdpMid: '0',
      sdpMLineIndex: 0,
    },
  });
  // Active TCP host candidates (port 9) must NOT be mapped via UPnP.
  pc.onicecandidate({
    candidate: {
      candidate: 'candidate:h3 1 tcp 1776287743 192.168.1.10 9 typ host tcptype active',
      sdpMid: '0',
      sdpMLineIndex: 0,
    },
  });
  pc.onicecandidate({ candidate: null });

  await new Promise((r) => setTimeout(r, 40));

  assert.equal(mappedCalls.length, 2);
  const endIdx = localSignals.findIndex((s) => s.kind === 'end_of_candidates');
  assert.ok(endIdx >= 5, 'end_of_candidates must wait for UPnP candidates to trickle first');

  const beforeEnd = localSignals
    .slice(0, endIdx)
    .filter((s) => s.kind === 'candidate')
    .map((s) => s.candidate);
  assert.ok(
    beforeEnd.some(
      (c) =>
        c.includes('1 udp ') &&
        c.includes('203.0.113.55 45001 typ srflx raddr 192.168.1.10 rport 45001'),
    ),
  );
  assert.ok(
    beforeEnd.some(
      (c) =>
        c.includes('1 tcp ') &&
        c.includes('203.0.113.55 45002 typ srflx raddr 192.168.1.10 rport 45002 tcptype passive'),
    ),
  );

  session.close();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(unmappedCalls.length, 2);
});

test('DirectEndpointHost handles offline backoff retry, AutoNAT probe results, and interface-change rescans', async (t) => {
  const published = [];
  let stunCalls = 0;
  let ifaceSet = {
    lan: [{ address: '192.168.1.10', interfaceName: 'eth0', family: 'IPv4', scope: 'lan' }],
    vpn: [],
    ipv6: [{ address: '2001:db8::1', interfaceName: 'eth0', family: 'IPv6', scope: 'ipv6' }],
    publicIpv4: [],
  };

  const fakeMapper = {
    async mapPort(req) {
      return {
        protocol: req.protocol,
        externalIp: '198.51.100.77',
        externalPort: req.internalPort,
        internalPort: req.internalPort,
        leaseDurationSec: 3_600,
        method: 'upnp',
      };
    },
    async unmapPort() {},
    async close() {},
  };

  const fakeResponder = {
    handleUdpPacket: () => null,
    setNonce: () => {},
    udpAddress: () => ({ address: '0.0.0.0', port: 51001, family: 'IPv4' }),
    tcpAddress: () => ({ address: '0.0.0.0', port: 51002, family: 'IPv4' }),
    close: async () => {},
  };

  const host = new DirectEndpointHost({
    enabled: true,
    portMapper: fakeMapper,
    collectInterfaces: () => ifaceSet,
    getRawInterfaces: () => ({}),
    probeStun: async () => {
      stunCalls += 1;
      if (stunCalls === 1) return [];
      return [
        {
          url: 'stun:relay.example.com:3478',
          host: 'relay.example.com',
          ip: '203.0.113.1',
          port: 3478,
          rttMs: 12,
          mappedAddress: { ip: '198.51.100.77', port: 44000 },
        },
      ];
    },
    classifyNat: async () => ({
      natType: 'port_restricted',
      mappedIp: '198.51.100.77',
      mappedPort: 44000,
      samples: [],
      filtering: 'port_restricted',
      mapping: 'endpoint_independent',
    }),
    probeIpv6: async () => ({ status: 'firewalled' }),
    createResponder: async () => fakeResponder,
    backoffDelaysMs: [40],
    rescanIntervalMs: 50,
    onPublishStatus: (status) => published.push(status),
    log: () => {},
  });
  t.onTestFinished(() => host.stop());

  await host.onRelayReady({
    enabled: true,
    stunHost: 'relay.example.com',
    stunPort: 3478,
    stunAltPort: 3479,
    iceServers: [],
    companionStunServers: [],
    probeNonce: 'nonce-abc-123',
  });

  // First attempt was offline -> published udp_blocked with probeCandidates.
  assert.equal(published[0].natType, 'udp_blocked');
  assert.ok(published[0].probeCandidates?.length >= 2);

  // Wait for backoff retry to succeed -> publishes port_restricted.
  await new Promise((r) => setTimeout(r, 90));
  assert.ok(published.some((s) => s.natType === 'port_restricted'));

  // Relay returns AutoNAT v2 dial-back result: IPv6 reachable, UPnP UDP unreachable (double NAT).
  host.handleProbeResult([
    { ip: '2001:db8::1', port: 51001, proto: 'udp', reachable: true },
    { ip: '198.51.100.77', port: 51001, proto: 'udp', reachable: false },
    { ip: '198.51.100.77', port: 51002, proto: 'tcp', reachable: false },
  ]);
  const afterProbe = published[published.length - 1];
  assert.equal(afterProbe.ipv6Status, 'open');
  assert.deepEqual(afterProbe.upnpMapped, { udp: false, tcp: false });
  assert.equal(afterProbe.probeCandidates, undefined);

  // Interface change triggers automatic rescan.
  const callsBeforeChange = stunCalls;
  ifaceSet = {
    ...ifaceSet,
    lan: [{ address: '192.168.2.20', interfaceName: 'wlan0', family: 'IPv4', scope: 'lan' }],
  };
  await new Promise((r) => setTimeout(r, 90));
  assert.ok(stunCalls > callsBeforeChange, 'interface change should trigger NAT re-discovery');
});

test('resolveDirectPortRange enforces min !== max and P2pDataChannelBridge pauses & drains on bufferedAmountLow', () => {
  assert.equal(resolveDirectPortRange(undefined, {}), undefined);
  assert.deepEqual(resolveDirectPortRange(48_787, {}), [48_787, 48_850]);
  assert.deepEqual(resolveDirectPortRange(65_535, {}), [65_534, 65_535]);
  assert.deepEqual(
    resolveDirectPortRange(undefined, { HERDR_REMOTE_DIRECT_PORT: '50000' }),
    [50_000, 50_063],
  );

  const sentChunks = [];
  const fakeDc = {
    readyState: 'open',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    send(buf) {
      sentChunks.push(Buffer.from(buf));
      this.bufferedAmount += buf.byteLength;
    },
    close() {
      this.readyState = 'closed';
    },
  };

  const bridge = new P2pDataChannelBridge({
    onOpen: () => {},
    onFrame: () => {},
    onClose: () => {},
  });
  bridge.attach(fakeDc);
  assert.equal(fakeDc.bufferedAmountLowThreshold, P2P_DC_BUFFERED_LOW_BYTES);

  // Send 1 MiB binary payload (> P2P_DC_BUFFERED_HIGH_BYTES = 512 KiB) -> pauses cleanly and drains on low event.
  const payload = Buffer.alloc(1024 * 1024, 0x5a);
  assert.equal(bridge.sendFrame(encodeP2pBinary(payload)), true);
  assert.ok(fakeDc.bufferedAmount >= P2P_DC_BUFFERED_HIGH_BYTES);
  assert.ok(sentChunks.every((chunk) => chunk.byteLength <= P2P_DC_CHUNK_BYTES));
  const pausedChunkCount = sentChunks.length;
  assert.ok(bridge.getBufferedAmount() > fakeDc.bufferedAmount);

  // Simulate SCTP draining below low watermark twice until all chunks flush.
  while (bridge.getBufferedAmount() > 0) {
    fakeDc.bufferedAmount = 0;
    fakeDc.onbufferedamountlow?.();
  }
  assert.ok(sentChunks.length > pausedChunkCount);

  const decoder = new P2pFrameDecoder();
  const decoded = [];
  for (const chunk of sentChunks) decoded.push(...decoder.push(chunk));
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0].kind, 'binary');
  assert.deepEqual(Buffer.from(decoded[0].data), payload);
  bridge.close();
});

test('AutoNatProbeManager cleans up responders and UPnP leases when stale mid-prepare', async () => {
  const lanInterfaces = {
    lan: [{ address: '192.168.1.10', interfaceName: 'eth0', family: 'IPv4', scope: 'lan' }],
    vpn: [],
    ipv6: [{ address: '2001:db8::1', interfaceName: 'eth0', family: 'IPv6', scope: 'ipv6' }],
    publicIpv4: [],
  };

  // Case 1: becomes stale while awaiting PortMapper.mapPort for UDP & TCP.
  let staleAfterMap = false;
  let v4Closed1 = false;
  const unmapped1 = [];
  const manager1 = new AutoNatProbeManager({
    allowLoopback: false,
    createResponder: async () => ({
      handleUdpPacket: () => null,
      setNonce: () => {},
      udpAddress: () => ({ address: '0.0.0.0', port: 52001, family: 'IPv4' }),
      tcpAddress: () => ({ address: '0.0.0.0', port: 52002, family: 'IPv4' }),
      close: async () => {
        v4Closed1 = true;
      },
    }),
    log: () => {},
  });
  const mapper1 = {
    async mapPort(req) {
      staleAfterMap = true;
      return {
        protocol: req.protocol,
        externalIp: '198.51.100.88',
        externalPort: req.internalPort,
        internalPort: req.internalPort,
        leaseDurationSec: 3_600,
        method: 'upnp',
      };
    },
    async unmapPort(protocol, internalPort) {
      unmapped1.push({ protocol, internalPort });
    },
  };
  const res1 = await manager1.prepare({
    nonce: 'nonce-stale-map',
    interfaces: lanInterfaces,
    ipv6Status: 'open',
    portMapper: mapper1,
    isStale: () => staleAfterMap,
  });
  assert.deepEqual(res1, { candidates: [] });
  assert.equal(v4Closed1, true);
  assert.deepEqual(
    unmapped1.sort((a, b) => a.protocol.localeCompare(b.protocol)),
    [
      { protocol: 'tcp', internalPort: 52002 },
      { protocol: 'udp', internalPort: 52001 },
    ],
  );

  // Case 2: becomes stale while awaiting v6Responder bind -> closes v4 + v6 and unmaps UPnP.
  let staleAfterV6 = false;
  let v4Closed2 = false;
  let v6Closed2 = false;
  let responderCalls = 0;
  const unmapped2 = [];
  const manager2 = new AutoNatProbeManager({
    allowLoopback: false,
    createResponder: async () => {
      responderCalls += 1;
      if (responderCalls === 1) {
        return {
          handleUdpPacket: () => null,
          setNonce: () => {},
          udpAddress: () => ({ address: '0.0.0.0', port: 53001, family: 'IPv4' }),
          tcpAddress: () => ({ address: '0.0.0.0', port: 53002, family: 'IPv4' }),
          close: async () => {
            v4Closed2 = true;
          },
        };
      }
      staleAfterV6 = true;
      return {
        handleUdpPacket: () => null,
        setNonce: () => {},
        udpAddress: () => ({ address: '::', port: 53003, family: 'IPv6' }),
        tcpAddress: () => null,
        close: async () => {
          v6Closed2 = true;
        },
      };
    },
    log: () => {},
  });
  const mapper2 = {
    async mapPort(req) {
      return {
        protocol: req.protocol,
        externalIp: '198.51.100.89',
        externalPort: req.internalPort,
        internalPort: req.internalPort,
        leaseDurationSec: 3_600,
        method: 'upnp',
      };
    },
    async unmapPort(protocol, internalPort) {
      unmapped2.push({ protocol, internalPort });
    },
  };
  const res2 = await manager2.prepare({
    nonce: 'nonce-stale-v6',
    interfaces: lanInterfaces,
    ipv6Status: 'open',
    portMapper: mapper2,
    isStale: () => staleAfterV6,
  });
  assert.deepEqual(res2, { candidates: [] });
  assert.equal(v4Closed2, true);
  assert.equal(v6Closed2, true);
  assert.deepEqual(
    unmapped2.sort((a, b) => a.protocol.localeCompare(b.protocol)),
    [
      { protocol: 'tcp', internalPort: 53002 },
      { protocol: 'udp', internalPort: 53001 },
    ],
  );
});

test('DirectEndpointHost and P2pPeers handle discovery and weriftLoader rejections without unhandled rejections', async (t) => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.onTestFinished(() => process.off('unhandledRejection', onUnhandled));

  // 1. DirectEndpointHost catches bind/discovery rejections, publishes degraded status, and retries.
  const published = [];
  let classifyCalls = 0;
  const host = new DirectEndpointHost({
    enabled: true,
    portMapper: null,
    collectInterfaces: () => ({
      lan: [{ address: '192.168.1.10', interfaceName: 'eth0', family: 'IPv4', scope: 'lan' }],
      vpn: [],
      ipv6: [],
      publicIpv4: [],
    }),
    getRawInterfaces: () => ({}),
    probeStun: async () => [
      {
        url: 'stun:relay.example.com:3478',
        host: 'relay.example.com',
        ip: '203.0.113.1',
        port: 3478,
        rttMs: 10,
        mappedAddress: { ip: '198.51.100.77', port: 44000 },
      },
    ],
    classifyNat: async () => {
      classifyCalls += 1;
      if (classifyCalls === 1) throw new Error('EACCES: udp socket bind denied');
      return {
        natType: 'full_cone',
        mappedIp: '198.51.100.77',
        mappedPort: 44000,
        samples: [],
        filtering: 'open',
        mapping: 'endpoint_independent',
      };
    },
    backoffDelaysMs: [30],
    rescanIntervalMs: 5_000,
    onPublishStatus: (status) => published.push(status),
    log: () => {},
  });
  t.onTestFinished(() => host.stop());

  await host.onRelayReady({
    enabled: true,
    stunHost: 'relay.example.com',
    stunPort: 3478,
    iceServers: [],
    companionStunServers: [],
  });
  assert.ok(published.length >= 1);
  assert.equal(published[0].ready, true);
  assert.equal(published[0].natType, 'unknown');

  await new Promise((r) => setTimeout(r, 70));
  assert.ok(published.some((s) => s.natType === 'full_cone'));

  // 2. P2pPeers catches rejecting weriftLoader and emits host_unavailable fallback report.
  const sentJson = [];
  const peers = new P2pPeers(
    {
      sendRelayJson: (payload) => sentJson.push(payload),
      sendRelayFrame: () => {},
      onClientBinary: () => {},
      onClientJson: () => {},
    },
    {
      enabled: true,
      disableDiscovery: true,
      weriftLoader: async () => {
        throw new Error('werift import failed');
      },
    },
  );
  t.onTestFinished(() => peers.stopAll());

  peers.initSession('stream_err_1', {
    p2p: {
      sessionId: 'p2p_load_fail_1',
      attemptId: 'att_1',
      token: 'tok_0123456789abcdef',
      iceServers: [],
      strategy: 'standard',
    },
  });
  await new Promise((r) => setTimeout(r, 30));

  const report = sentJson.find((m) => m.type === 'p2p_report');
  assert.ok(report, 'expected host_unavailable p2p_report after weriftLoader rejection');
  assert.equal(report.mode, 'relay');
  assert.equal(report.fallbackReason, 'host_unavailable');
  assert.equal(unhandled.length, 0);
});

test('DirectEndpointHost skips IPv4 literal stunHost for IPv6 reachability and falls back across eligible STUN hosts', async (t) => {
  const ipv6Interfaces = {
    lan: [{ address: '192.168.1.10', interfaceName: 'eth0', family: 'IPv4', scope: 'lan' }],
    vpn: [],
    ipv6: [{ address: '2001:db8::1', interfaceName: 'eth0', family: 'IPv6', scope: 'ipv6' }],
    publicIpv4: [],
  };
  const natResult = {
    natType: 'address_restricted',
    mappedIp: '198.51.100.77',
    mappedPort: 44_000,
    samples: [],
    filtering: 'address_restricted',
    mapping: 'endpoint_independent',
  };

  // Case 1: IPv4 literal stunHost (e.g. behind Cloudflare proxy) is skipped;
  // IPv4-only companion returning 'none' falls through to the next eligible companion host.
  const v6Calls1 = [];
  const published1 = [];
  const host1 = new DirectEndpointHost({
    enabled: true,
    portMapper: null,
    collectInterfaces: () => ipv6Interfaces,
    getRawInterfaces: () => ({}),
    probeStun: async () => [
      {
        url: 'stun:161.118.255.179:3478',
        host: '161.118.255.179',
        ip: '161.118.255.179',
        port: 3478,
        rttMs: 15,
        mappedAddress: { ip: '198.51.100.77', port: 44_000 },
      },
      {
        url: 'stun:stun.miwifi.com:3478',
        host: 'stun.miwifi.com',
        ip: '120.92.1.1',
        port: 3478,
        rttMs: 25,
        mappedAddress: { ip: '198.51.100.77', port: 44_000 },
      },
    ],
    classifyNat: async () => natResult,
    probeIpv6: async (host, port) => {
      v6Calls1.push({ host, port });
      if (host === 'stun.cloudflare.com') return { status: 'open' };
      return { status: 'none' };
    },
    rescanIntervalMs: 60_000,
    onPublishStatus: (status) => published1.push(status),
    log: () => {},
  });
  t.onTestFinished(() => host1.stop());

  await host1.onRelayReady({
    enabled: true,
    stunHost: '161.118.255.179',
    stunPort: 3478,
    stunAltPort: 3479,
    iceServers: [{ urls: 'stun:161.118.255.179:3478' }],
    companionStunServers: [
      'stun:stun.miwifi.com:3478',
      'stun:stun.cloudflare.com:3478',
      'stun:stun.l.google.com:19302',
    ],
  });

  assert.deepEqual(v6Calls1, [
    { host: 'stun.miwifi.com', port: 3478 },
    { host: 'stun.cloudflare.com', port: 3478 },
  ]);
  assert.equal(published1[published1.length - 1]?.ipv6Status, 'open');

  // Case 2: Hostname stunHost is tried first; if it returns 'none', skip its alt port
  // and fall back to companion STUN.
  const v6Calls2 = [];
  const published2 = [];
  const host2 = new DirectEndpointHost({
    enabled: true,
    portMapper: null,
    collectInterfaces: () => ipv6Interfaces,
    getRawInterfaces: () => ({}),
    probeStun: async () => [
      {
        url: 'stun:relay.example.com:3478',
        host: 'relay.example.com',
        ip: '203.0.113.10',
        port: 3478,
        rttMs: 10,
        mappedAddress: { ip: '198.51.100.77', port: 44_000 },
      },
      {
        url: 'stun:relay.example.com:3479',
        host: 'relay.example.com',
        ip: '203.0.113.10',
        port: 3479,
        rttMs: 11,
        mappedAddress: { ip: '198.51.100.77', port: 44_000 },
      },
    ],
    classifyNat: async () => natResult,
    probeIpv6: async (host, port) => {
      v6Calls2.push({ host, port });
      if (host === 'stun.l.google.com') return { status: 'firewalled' };
      return { status: 'none' };
    },
    rescanIntervalMs: 60_000,
    onPublishStatus: (status) => published2.push(status),
    log: () => {},
  });
  t.onTestFinished(() => host2.stop());

  await host2.onRelayReady({
    enabled: true,
    stunHost: 'relay.example.com',
    stunPort: 3478,
    stunAltPort: 3479,
    iceServers: [],
    companionStunServers: ['stun:stun.l.google.com:19302'],
  });

  assert.deepEqual(v6Calls2, [
    { host: 'relay.example.com', port: 3478 },
    { host: 'stun.l.google.com', port: 19_302 },
  ]);
  assert.equal(published2[published2.length - 1]?.ipv6Status, 'firewalled');

  // Case 3: IPv6 literal stunHost (bracketed) is normalized and tried first.
  const v6Calls3 = [];
  const published3 = [];
  const host3 = new DirectEndpointHost({
    enabled: true,
    portMapper: null,
    collectInterfaces: () => ipv6Interfaces,
    getRawInterfaces: () => ({}),
    probeStun: async () => [],
    classifyNat: async () => natResult,
    probeIpv6: async (host, port) => {
      v6Calls3.push({ host, port });
      return { status: 'open' };
    },
    backoffDelaysMs: [60_000],
    rescanIntervalMs: 60_000,
    onPublishStatus: (status) => published3.push(status),
    log: () => {},
  });
  t.onTestFinished(() => host3.stop());

  await host3.onRelayReady({
    enabled: true,
    stunHost: '[2001:db8::9]',
    stunPort: 3478,
    iceServers: [],
    companionStunServers: ['stun:stun.cloudflare.com:3478'],
  });

  assert.deepEqual(v6Calls3, [{ host: '2001:db8::9', port: 3478 }]);
  assert.equal(published3[published3.length - 1]?.ipv6Status, 'open');

  // Case 4: IPv4 literal stunHost with no companion/ICE STUN servers falls back to default pool.
  const v6Calls4 = [];
  const published4 = [];
  const host4 = new DirectEndpointHost({
    enabled: true,
    portMapper: null,
    collectInterfaces: () => ipv6Interfaces,
    getRawInterfaces: () => ({}),
    probeStun: async () => [
      {
        url: 'stun:161.118.255.179:3478',
        host: '161.118.255.179',
        ip: '161.118.255.179',
        port: 3478,
        rttMs: 12,
        mappedAddress: { ip: '198.51.100.77', port: 44_000 },
      },
    ],
    classifyNat: async () => natResult,
    probeIpv6: async (host, port) => {
      v6Calls4.push({ host, port });
      if (host === 'stun.cloudflare.com') return { status: 'firewalled' };
      return { status: 'none' };
    },
    rescanIntervalMs: 60_000,
    onPublishStatus: (status) => published4.push(status),
    log: () => {},
  });
  t.onTestFinished(() => host4.stop());

  await host4.onRelayReady({
    enabled: true,
    stunHost: '161.118.255.179',
    stunPort: 3478,
    iceServers: [],
    companionStunServers: [],
  });

  assert.equal(
    v6Calls4.some((c) => c.host === '161.118.255.179'),
    false,
  );
  assert.ok(v6Calls4.some((c) => c.host === 'stun.cloudflare.com' && c.port === 3478));
  assert.equal(published4[published4.length - 1]?.ipv6Status, 'firewalled');
});

test('host filters dead raddr srflx candidates, VPN-to-public pairs, and dead/proxied STUN servers', async (t) => {
  const hostContext = {
    natType: 'port_restricted',
    ipv6Status: 'firewalled',
    upnpMapped: { udp: false, tcp: false },
    upnpAvailable: false,
    iceTcpEnabled: true,
    probedStunUrls: ['stun:stun.douyucdn.cn:18002', 'stun:stun.chat.bilibili.com:3478'],
    blockedInterfaceIps: new Set(['172.17.0.1', '198.18.0.0']),
    vpnInterfaceIps: new Set(['100.122.248.117', 'fd7a:115c:a1e0::7338:f876']),
    redundantIpv6Ips: new Set(['2409:8a55:6054:7e00:f6d6:d1a5:6bac:4f0b']),
    preferredIpv4: '192.168.1.10',
    portMapper: null,
    allowLoopbackForTest: false,
  };

  // Keep real LAN srflx and active IPv6 host; drop docker0, Clash utun, Tailscale, wildcard, and deprecated IPv6.
  assert.equal(
    isBlockedLocalCandidateLine(
      'candidate:a 1 udp 1679818751 120.235.200.139 55487 typ srflx raddr 192.168.1.10 rport 41297',
      hostContext,
      true,
    ),
    false,
  );
  assert.equal(
    isBlockedLocalCandidateLine(
      'candidate:b 1 udp 1679818751 120.235.200.139 55332 typ srflx raddr 172.17.0.1 rport 39720',
      hostContext,
      true,
    ),
    true,
  );
  assert.equal(
    isBlockedLocalCandidateLine(
      'candidate:c 1 udp 1679818751 120.235.200.139 55341 typ srflx raddr 198.18.0.0 rport 41626',
      hostContext,
      true,
    ),
    true,
  );
  assert.equal(
    isBlockedLocalCandidateLine(
      'candidate:d 1 udp 1679818751 120.235.200.139 55420 typ srflx raddr 100.122.248.117 rport 46942',
      hostContext,
      true,
    ),
    true,
  );
  assert.equal(
    isBlockedLocalCandidateLine(
      'candidate:e 1 udp 1679818751 120.235.200.139 55531 typ srflx raddr 0.0.0.0 rport 33558',
      hostContext,
      true,
    ),
    true,
  );
  assert.equal(
    isBlockedLocalCandidateLine(
      'candidate:f 1 udp 2122316799 2409:8a55:6054:7e00:f6d6:d1a5:6bac:4f0b 37925 typ host',
      hostContext,
      true,
    ),
    true,
  );

  // Pair filtering: Tailscale pairs with Tailscale, NOT public CGNAT; deprecated IPv6 rejected.
  assert.equal(
    isAllowedCandidatePair(
      {
        localCandidate: { host: '100.122.248.117' },
        remoteCandidate: { host: '203.0.113.50' },
      },
      hostContext,
    ),
    false,
  );
  assert.equal(
    isAllowedCandidatePair(
      {
        localCandidate: { host: '100.122.248.117' },
        remoteCandidate: { host: '100.64.10.20' },
      },
      hostContext,
    ),
    true,
  );
  assert.equal(
    isAllowedCandidatePair(
      {
        localCandidate: { host: '2409:8a55:6054:7e00:f6d6:d1a5:6bac:4f0b' },
        remoteCandidate: { host: '2409:8a00::1' },
      },
      hostContext,
    ),
    false,
  );

  // mergeHostIceServers replaces unreachable/proxied relay STUNs with verified direct STUNs while keeping TURN.
  const merged = mergeHostIceServers(
    [
      { urls: 'stun:dead-tunnel.example:3478' },
      { urls: 'stun:stun.cloudflare.com:3478' },
      { urls: 'turn:turn.example:3478?transport=udp', username: 'u', credential: 'p' },
    ],
    ['stun:stun.douyucdn.cn:18002', 'stun:stun.chat.bilibili.com:3478'],
  );
  assert.deepEqual(merged, [
    { urls: 'stun:stun.douyucdn.cn:18002' },
    { urls: 'stun:stun.chat.bilibili.com:3478' },
    { urls: 'turn:turn.example:3478?transport=udp', username: 'u', credential: 'p' },
  ]);

  // DirectEndpointHost reports relayStunReachable=false when relay STUN failed and prefers otherAddress server.
  const published = [];
  let classifiedPrimary = null;
  const host = new DirectEndpointHost({
    enabled: true,
    portMapper: null,
    collectInterfaces: () => ({
      lan: [{ address: '192.168.1.10', interfaceName: 'wlan0', family: 'IPv4', scope: 'lan' }],
      vpn: [],
      ipv6: [],
      publicIpv4: [],
    }),
    getRawInterfaces: () => ({}),
    probeStun: async () => [
      {
        url: 'stun:stun.chat.bilibili.com:3478',
        host: 'stun.chat.bilibili.com',
        ip: '106.12.251.52',
        port: 3478,
        rttMs: 50,
        mappedAddress: { ip: '120.235.200.139', port: 55000 },
      },
      {
        url: 'stun:stun.miwifi.com:3478',
        host: 'stun.miwifi.com',
        ip: '111.206.174.3',
        port: 3478,
        rttMs: 70,
        mappedAddress: { ip: '120.235.200.139', port: 55000 },
        otherAddress: { ip: '111.206.174.3', port: 3479 },
      },
      {
        url: 'stun:stun.cloudflare.com:3478',
        host: 'stun.cloudflare.com',
        ip: '162.159.207.0',
        port: 3478,
        rttMs: 250,
        mappedAddress: { ip: '14.137.237.60', port: 24000 },
      },
    ],
    classifyNat: async (opts) => {
      classifiedPrimary = opts.primaryStun.host;
      return {
        natType: 'port_restricted',
        samples: [],
        filtering: 'port_restricted',
        mapping: 'endpoint_independent',
      };
    },
    rescanIntervalMs: 60_000,
    onPublishStatus: (s) => published.push(s),
    log: () => {},
  });
  t.onTestFinished(() => host.stop());

  await host.onRelayReady({
    enabled: true,
    stunHost: 'tunnel.example.com',
    stunPort: 3478,
    iceServers: [{ urls: 'stun:tunnel.example.com:3478' }],
    companionStunServers: ['stun:stun.chat.bilibili.com:3478', 'stun:stun.miwifi.com:3478'],
  });

  assert.equal(published[published.length - 1]?.relayStunReachable, false);
  assert.equal(classifiedPrimary, 'stun.miwifi.com');
  assert.deepEqual(host.getContext().probedStunUrls, [
    'stun:stun.chat.bilibili.com:3478',
    'stun:stun.miwifi.com:3478',
  ]);
});

test('P2pPinholeWarmer sends paced authenticated ICE STUN requests on the primary IPv4 UDP socket and stops when connected', async () => {
  const sent = [];
  let connected = false;
  const fakeConn = {
    localUsername: 'locu',
    remoteUsername: 'remu',
    remotePassword: 'remote-ice-password-22ch',
    iceControlling: false,
    protocols: [
      {
        type: 'stun',
        localIp: '172.17.0.1',
        localCandidate: { transport: 'udp', host: '172.17.0.1', type: 'host' },
        async sendStun(_msg, addr) {
          sent.push({ from: 'docker0', addr });
        },
      },
      {
        type: 'stun',
        localIp: '100.122.248.117',
        localCandidate: { transport: 'udp', host: '100.122.248.117', type: 'host' },
        async sendStun(_msg, addr) {
          sent.push({ from: 'tailscale0', addr });
        },
      },
      {
        type: 'stun',
        localIp: '192.168.1.10',
        localCandidate: { transport: 'udp', host: '192.168.1.10', type: 'host' },
        async sendStun(msg, addr) {
          sent.push({ from: '192.168.1.10', addr, signed: msg.signed, fp: msg.fp });
          if (sent.length >= 6) connected = true;
        },
      },
    ],
    buildRequest() {
      const msg = {
        signed: false,
        fp: false,
        addIntegrity(key) {
          assert.equal(key.toString('utf8'), 'remote-ice-password-22ch');
          this.signed = true;
          return this;
        },
        addFingerprint() {
          this.fp = true;
          return this;
        },
      };
      return msg;
    },
  };

  const warmer = new P2pPinholeWarmer(
    {
      natType: 'port_restricted',
      ipv6Status: 'none',
      upnpMapped: { udp: false, tcp: false },
      upnpAvailable: false,
      iceTcpEnabled: true,
      probedStunUrls: [],
      blockedInterfaceIps: new Set(['172.17.0.1']),
      vpnInterfaceIps: new Set(['100.122.248.117']),
      preferredIpv4: '192.168.1.10',
      portMapper: null,
      allowLoopbackForTest: false,
    },
    {
      getPc: () => ({}),
      isDone: () => connected,
      getTarget: () => ({
        ip: '203.0.113.88',
        observedPorts: [41300],
        excludePorts: new Set([41301]),
      }),
    },
    {
      startDelayMs: 10,
      batchSize: 3,
      batchIntervalMs: 10,
      wave2aMaxPorts: 20,
      wave2bMaxPorts: 0,
      resolveIceConnection: () => fakeConn,
    },
  );

  warmer.arm();
  await new Promise((r) => setTimeout(r, 80));
  warmer.stop();

  assert.equal(sent.length, 6);
  assert.ok(sent.every((s) => s.from === '192.168.1.10' && s.signed && s.fp));
  assert.ok(sent.every((s) => s.addr[0] === '203.0.113.88' && s.addr[1] !== 41301));
});

test('P2pPinholeWarmer transmits real RFC 8445 ICE STUN Binding Requests from a live werift RTCPeerConnection socket', async (t) => {
  const { RTCPeerConnection } = await import('werift');
  const receiver = dgram.createSocket('udp4');
  await new Promise((resolve) => receiver.bind(0, '127.0.0.1', resolve));
  t.onTestFinished(() => {
    try {
      receiver.close();
    } catch {
      // Already closed.
    }
  });
  const receiverPort = receiver.address().port;

  const offerer = new RTCPeerConnection({
    iceServers: [],
    iceUseDefaultStunServer: false,
    iceUseTcp: false,
    iceInterfaceAddresses: { udp4: '127.0.0.1' },
  });
  const answerer = new RTCPeerConnection({
    iceServers: [],
    iceUseDefaultStunServer: false,
    iceUseTcp: false,
    iceInterfaceAddresses: { udp4: '127.0.0.1' },
  });
  t.onTestFinished(() => offerer.close().catch(() => {}));
  t.onTestFinished(() => answerer.close().catch(() => {}));

  offerer.createDataChannel('herdr-p2p');
  const offer = await offerer.createOffer();
  await offerer.setLocalDescription(offer);
  await answerer.setRemoteDescription(offer);
  const answer = await answerer.createAnswer();
  await answerer.setLocalDescription(answer);

  const receivedPacketP = new Promise((resolve) => {
    receiver.once('message', (msg) => resolve(msg));
  });

  const warmer = new P2pPinholeWarmer(
    {
      natType: 'port_restricted',
      ipv6Status: 'none',
      upnpMapped: { udp: false, tcp: false },
      upnpAvailable: false,
      iceTcpEnabled: false,
      probedStunUrls: [],
      blockedInterfaceIps: new Set(),
      preferredIpv4: '127.0.0.1',
      portMapper: null,
      allowLoopbackForTest: true,
    },
    {
      getPc: () => answerer,
      isDone: () => false,
      getTarget: () => ({
        ip: '127.0.0.1',
        observedPorts: [receiverPort - 1],
        excludePorts: new Set(),
      }),
    },
    {
      startDelayMs: 5,
      batchSize: 4,
      batchIntervalMs: 10,
      wave2aMaxPorts: 4,
      wave2bMaxPorts: 0,
    },
  );
  t.onTestFinished(() => warmer.stop());
  warmer.arm();

  const packet = await Promise.race([
    receivedPacketP,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('timed out waiting for STUN warming packet')), 2_000),
    ),
  ]);
  warmer.stop();

  // Valid RFC 5389/8445 STUN Binding Request: type 0x0001 + magic cookie 0x2112a442.
  assert.ok(Buffer.isBuffer(packet) && packet.length >= 20);
  assert.equal(packet.readUInt16BE(0), 0x0001);
  assert.equal(packet.readUInt32BE(4), 0x2112a442);
});

test('host P2P hello capability negotiation, level-3 deflate codec, and zip-bomb / corrupt guards', () => {
  const makeAttempt = () =>
    createP2pAttemptState(
      {
        sessionId: 'p2p_cap_sess_1',
        attemptId: 'att_1',
        token: 'tok_cap_0123456789abcdef',
        iceServers: [],
        strategy: 'standard',
      },
      30_000,
    );

  // Full capabilities + unknown entries ignored; legacy hello without capabilities negotiates none.
  assert.deepEqual(
    consumeP2pHelloAuth(
      makeAttempt(),
      JSON.stringify({
        type: 'p2p_hello',
        sessionId: 'p2p_cap_sess_1',
        attemptId: 'att_1',
        token: 'tok_cap_0123456789abcdef',
        capabilities: [CAPABILITY.p2pCompress, CAPABILITY.p2pBinaryChunks, 'unknown_cap', 42],
      }),
    ),
    {
      compress: true,
      binaryChunks: true,
      capabilities: [CAPABILITY.p2pCompress, CAPABILITY.p2pBinaryChunks],
    },
  );
  assert.deepEqual(
    consumeP2pHelloAuth(
      makeAttempt(),
      JSON.stringify({
        type: 'p2p_hello',
        sessionId: 'p2p_cap_sess_1',
        attemptId: 'att_1',
        token: 'tok_cap_0123456789abcdef',
      }),
    ),
    { compress: false, binaryChunks: false, capabilities: [] },
  );

  const decoder = new P2pFrameDecoder();
  // Small (< 1024B) and incompressible payloads stay raw; large ANSI/JSON compress to 0x02/0x03.
  assert.equal(
    encodeHostP2pBinary(Buffer.alloc(P2P_COMPRESS_THRESHOLD_BYTES - 1, 0x61), true)[0],
    P2P_FRAME_KIND_BINARY,
  );
  assert.equal(encodeHostP2pBinary(crypto.randomBytes(4_096), true)[0], P2P_FRAME_KIND_BINARY);
  assert.equal(encodeHostP2pJson({ type: 'pong' }, true)[0], P2P_FRAME_KIND_JSON);

  const ansi = Buffer.from('\x1b[32mstatus-line-cell-content\x1b[0m\r\n'.repeat(300));
  assert.equal(encodeHostP2pBinary(ansi, false)[0], P2P_FRAME_KIND_BINARY);
  const compBin = encodeHostP2pBinary(ansi, true);
  assert.equal(compBin[0], P2P_FRAME_KIND_BINARY_DEFLATE);
  assert.ok(compBin.byteLength * 5 < ansi.byteLength);
  const decodedBin = decodeHostP2pFrame(decoder.push(compBin)[0]);
  assert.equal(decodedBin.kind, 'binary');
  assert.deepEqual(Buffer.from(decodedBin.data), ansi);

  const bigJson = {
    type: 'fs_list_response',
    requestId: 'r1',
    cwd: '/tmp',
    entries: Array.from({ length: 80 }, (_, i) => ({ name: `f${i}.txt`, kind: 'file', size: i })),
  };
  const compJson = encodeHostP2pJson(bigJson, true);
  assert.equal(compJson[0], P2P_FRAME_KIND_JSON_DEFLATE);
  const decodedJson = decodeHostP2pFrame(decoder.push(compJson)[0]);
  assert.equal(decodedJson.kind, 'json');
  assert.deepEqual(JSON.parse(decodedJson.text), bigJson);

  // Zip bomb (> P2P_MAX_MESSAGE_BYTES decompressed) and corrupt deflate frames throw cleanly.
  const bomb = zlib.deflateRawSync(Buffer.alloc(P2P_MAX_MESSAGE_BYTES + 2 * 1024 * 1024, 0x42), {
    level: 9,
  });
  assert.throws(() => decodeHostP2pFrame(decoder.push(encodeP2pCompressedBinary(bomb))[0]));
  assert.throws(() => decodeHostP2pFrame(decoder.push(encodeP2pCompressedJson(bomb))[0]));
  assert.throws(() =>
    decodeHostP2pFrame(
      decoder.push(encodeP2pCompressedBinary(new Uint8Array([0xff, 0xff, 0xff, 0x00, 0x01])))[0],
    ),
  );
});

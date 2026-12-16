import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import {
  CAPABILITY,
  DEFAULT_COMPANION_STUN_SERVERS,
  DEFAULT_ICE_SERVERS,
  P2P_BIRTHDAY_MAX_PEERS,
  P2P_CANDIDATE_TYPES,
  P2P_DC_BUFFERED_HIGH_BYTES,
  P2P_DC_BUFFERED_LOW_BYTES,
  P2P_DC_CHUNK_BYTES,
  P2P_DC_LABEL,
  P2P_FALLBACK_REASONS,
  P2P_FRAME_HEADER_BYTES,
  P2P_MAX_CANDIDATE_BYTES,
  P2P_MAX_ICE_SERVERS,
  P2P_MAX_MESSAGE_BYTES,
  P2P_MAX_PROBE_CANDIDATES,
  P2P_MAX_SDP_BYTES,
  P2P_NAT_TYPES,
  P2P_SCOPES,
  P2P_STRATEGIES,
  P2pFatalFallbackReasons,
  P2pFrameDecoder,
  PROTOCOL_VERSION,
  buildBirthdayAnswerSdp,
  buildBirthdayOfferSdp,
  chunkP2pFrame,
  encodeP2pBinary,
  encodeP2pFrame,
  encodeP2pJson,
  extractCandidateIp,
  extractCandidateRaddr,
  getIpFamily,
  isBirthdaySignalIpAllowed,
  isBlockedCandidateIp,
  isP2pFatalFallbackReason,
  isValidIpLiteral,
  isValidP2pAttemptId,
  isValidP2pSessionId,
  isValidP2pToken,
  parseIceServers,
  sanitizeHostP2pStatus,
  sanitizeIceServers,
  sanitizeP2pCandidateType,
  sanitizeP2pFallbackReason,
  sanitizeP2pIpFamily,
  sanitizeP2pNatType,
  sanitizeP2pProbeCandidates,
  sanitizeP2pProbeResults,
  sanitizeP2pProtocol,
  sanitizeP2pScope,
  sanitizeP2pSignal,
  sanitizeP2pStatePayload,
  sanitizeP2pStrategy,
} from '../src/protocol/index.js';

test('WebRTC P2P capability, constants, and curated companion STUN defaults', () => {
  assert.equal(PROTOCOL_VERSION, 1);
  assert.equal(CAPABILITY.p2pWebrtc, 'p2p_webrtc');
  assert.equal('p2pWebtransport' in CAPABILITY, false);

  assert.equal(P2P_DC_LABEL, 'herdr-p2p');
  assert.equal(P2P_DC_CHUNK_BYTES, 16_384);
  assert.equal(P2P_DC_BUFFERED_LOW_BYTES, 65_536);
  assert.equal(P2P_DC_BUFFERED_HIGH_BYTES, 524_288);
  assert.equal(P2P_FRAME_HEADER_BYTES, 5);

  assert.deepEqual(DEFAULT_COMPANION_STUN_SERVERS, [
    'stun:stun.biliapi.net:3478',
    'stun:stun.pinduoduo.com:3478',
    'stun:stun.douyucdn.cn:18002',
    'stun:stun.cloudflare.com:3478',
    'stun:stun.nextcloud.com:443',
    'stun:stun.l.google.com:19302',
  ]);
  assert.deepEqual(
    DEFAULT_ICE_SERVERS.map((entry) => entry.urls),
    DEFAULT_COMPANION_STUN_SERVERS,
  );
});

test('NAT types, scopes, strategies, candidate types, and fatal fallback reasons validate strictly', () => {
  for (const nat of P2P_NAT_TYPES) {
    assert.equal(sanitizeP2pNatType(nat), nat);
  }
  assert.equal(sanitizeP2pNatType('symmetric'), undefined);
  assert.equal(sanitizeP2pNatType(123), undefined);

  for (const scope of P2P_SCOPES) {
    assert.equal(sanitizeP2pScope(scope), scope);
  }
  assert.equal(sanitizeP2pScope('quic'), undefined);
  assert.equal(sanitizeP2pScope('custom'), undefined);

  assert.equal(sanitizeP2pProtocol('udp'), 'udp');
  assert.equal(sanitizeP2pProtocol('tcp'), 'tcp');
  assert.equal(sanitizeP2pProtocol('quic'), undefined);

  assert.equal(sanitizeP2pIpFamily('ipv4'), 'ipv4');
  assert.equal(sanitizeP2pIpFamily('ipv6'), 'ipv6');
  assert.equal(sanitizeP2pIpFamily('v4'), undefined);

  for (const cand of P2P_CANDIDATE_TYPES) {
    assert.equal(sanitizeP2pCandidateType(cand), cand);
  }
  assert.equal(sanitizeP2pCandidateType('unknown'), undefined);

  for (const strategy of P2P_STRATEGIES) {
    assert.equal(sanitizeP2pStrategy(strategy), strategy);
  }
  assert.equal(sanitizeP2pStrategy('aggressive'), undefined);

  for (const reason of P2P_FALLBACK_REASONS) {
    assert.equal(sanitizeP2pFallbackReason(reason), reason);
  }
  assert.equal(sanitizeP2pFallbackReason('bogus_reason'), undefined);

  const expectedFatal = [
    'webrtc_unsupported',
    'webrtc_blocked',
    'dual_random_symmetric',
    'udp_blocked',
    'p2p_disabled',
  ];
  for (const reason of expectedFatal) {
    assert.equal(P2pFatalFallbackReasons.has(reason), true);
    assert.equal(isP2pFatalFallbackReason(reason), true);
  }
  for (const reason of [
    'stun_unreachable',
    'ice_failed',
    'timeout',
    'disconnected',
    'host_unavailable',
    'cutover_failed',
  ]) {
    assert.equal(P2pFatalFallbackReasons.has(reason), false);
    assert.equal(isP2pFatalFallbackReason(reason), false);
  }
  assert.equal(isP2pFatalFallbackReason('not_a_reason'), false);
});

test('session, attempt, and token ID validators enforce format and length bounds', () => {
  assert.equal(isValidP2pSessionId('sess_1234abcd'), true);
  assert.equal(isValidP2pSessionId('short'), false);
  assert.equal(isValidP2pSessionId('bad space id'), false);

  assert.equal(isValidP2pAttemptId('1'), true);
  assert.equal(isValidP2pAttemptId('att_2026-abc'), true);
  assert.equal(isValidP2pAttemptId(''), false);
  assert.equal(isValidP2pAttemptId('a'.repeat(65)), false);

  assert.equal(isValidP2pToken('0123456789abcdef'), true);
  assert.equal(isValidP2pToken('too-short'), false);
  assert.equal(isValidP2pToken('bad!token!chars!!'), false);
});

test('isBlockedCandidateIp filters Clash Fake-IP, loopback, link-local, multicast, and invalid inputs', () => {
  // Clash / Mihomo / Sing-box Fake-IPv4 198.18.0.0/15
  assert.equal(isBlockedCandidateIp('198.18.0.1'), true);
  assert.equal(isBlockedCandidateIp('198.19.255.254'), true);
  assert.equal(isBlockedCandidateIp('198.17.255.255'), false);
  assert.equal(isBlockedCandidateIp('198.20.0.1'), false);

  // Clash IPv6 Fake-IP fdfe:dcba:9876::/48
  assert.equal(isBlockedCandidateIp('fdfe:dcba:9876::1'), true);
  assert.equal(isBlockedCandidateIp('FDFE:DCBA:9876:0000:0000:0000:0000:0001'), true);
  assert.equal(isBlockedCandidateIp('fdfe:dcba:9876:1234::5'), true);
  assert.equal(isBlockedCandidateIp('[fdfe:dcba:9876::99]'), true);
  // Tailscale / regular ULA remain allowed
  assert.equal(isBlockedCandidateIp('fd7a:115c:a1e0::1'), false);
  assert.equal(isBlockedCandidateIp('fd00::1'), false);

  // IPv4-mapped IPv6 Fake-IP and loopback
  assert.equal(isBlockedCandidateIp('::ffff:198.18.0.1'), true);
  assert.equal(isBlockedCandidateIp('::ffff:c612:0001'), true);
  assert.equal(isBlockedCandidateIp('::ffff:127.0.0.1'), true);
  assert.equal(isBlockedCandidateIp('::ffff:127.0.0.1', { allowLoopback: true }), false);
  assert.equal(isBlockedCandidateIp('::ffff:198.18.0.1', { allowLoopback: true }), true);

  // Loopback, unspecified, link-local, multicast, broadcast
  assert.equal(isBlockedCandidateIp('127.0.0.1'), true);
  assert.equal(isBlockedCandidateIp('127.0.0.1', { allowLoopback: true }), false);
  assert.equal(isBlockedCandidateIp('::1'), true);
  assert.equal(isBlockedCandidateIp('0:0:0:0:0:0:0:1'), true);
  assert.equal(isBlockedCandidateIp('::1', { allowLoopback: true }), false);
  assert.equal(isBlockedCandidateIp('0.0.0.0'), true);
  assert.equal(isBlockedCandidateIp('::'), true);
  assert.equal(isBlockedCandidateIp('169.254.10.20'), true);
  assert.equal(isBlockedCandidateIp('fe80::1'), true);
  assert.equal(isBlockedCandidateIp('fe80::1%eth0'), true);
  assert.equal(isBlockedCandidateIp('224.0.0.251'), true);
  assert.equal(isBlockedCandidateIp('255.255.255.255'), true);
  assert.equal(isBlockedCandidateIp('ff02::1'), true);

  // Legitimate LAN, CGNAT/Tailscale, public IPv4, global IPv6, and mDNS `.local`
  assert.equal(isBlockedCandidateIp('192.168.1.42'), false);
  assert.equal(isBlockedCandidateIp('10.0.0.8'), false);
  assert.equal(isBlockedCandidateIp('172.16.5.4'), false);
  assert.equal(isBlockedCandidateIp('100.64.12.34'), false);
  assert.equal(isBlockedCandidateIp('203.0.113.5'), false);
  assert.equal(isBlockedCandidateIp('2409:8a55:1234::1'), false);
  assert.equal(isBlockedCandidateIp('[2001:db8::42]'), false);
  assert.equal(isBlockedCandidateIp('12345678-abcd-ef01-2345-6789abcdef01.local'), false);
  assert.equal(
    isBlockedCandidateIp('12345678-abcd-ef01-2345-6789abcdef01.local', { allowMdns: false }),
    true,
  );

  // Malformed strings
  for (const invalid of ['', 'not-an-ip', '999.1.1.1', '010.0.0.1', '2001::db8::1', '1.2.3']) {
    assert.equal(isBlockedCandidateIp(invalid), true);
    assert.equal(isValidIpLiteral(invalid), false);
    assert.equal(getIpFamily(invalid), null);
  }
  assert.equal(getIpFamily('203.0.113.5'), 'ipv4');
  assert.equal(getIpFamily('[2001:db8::1]'), 'ipv6');
  assert.equal(isValidIpLiteral('12345678.local'), false);
});

test('extractCandidateIp parses RFC 8839 UDP, TCP, IPv6, and mDNS candidate lines', () => {
  assert.equal(
    extractCandidateIp(
      'candidate:842163049 1 udp 1677729535 203.0.113.5 54321 typ srflx raddr 192.168.1.2 rport 54321',
    ),
    '203.0.113.5',
  );
  assert.equal(
    extractCandidateIp('a=candidate:1 1 tcp 1518280447 2001:db8::1 9 typ host tcptype active'),
    '2001:db8::1',
  );
  assert.equal(
    extractCandidateIp(
      'candidate:0 1 UDP 2122252543 12345678-abcd-ef01-2345-6789abcdef01.local 50000 typ host',
    ),
    '12345678-abcd-ef01-2345-6789abcdef01.local',
  );
  assert.equal(extractCandidateIp('not a candidate'), null);
  assert.equal(extractCandidateIp('candidate:1 1 udp 123 1.2.3.4 5000'), null);
  assert.equal(
    extractCandidateRaddr(
      'candidate:1 1 udp 1686052607 120.235.200.139 55487 typ srflx raddr 192.168.1.10 rport 41297',
    ),
    '192.168.1.10',
  );
  assert.equal(
    extractCandidateRaddr('candidate:1 1 udp 2122260223 192.168.1.10 41297 typ host'),
    null,
  );
});

test('ICE server parsing and sanitization accept STUN/TURN with credentials and enforce cap', () => {
  assert.deepEqual(
    parseIceServers('stun:a.example:3478, http://bad.example, turn:b.example:3478?transport=tcp'),
    [{ urls: 'stun:a.example:3478' }, { urls: 'turn:b.example:3478?transport=tcp' }],
  );
  assert.deepEqual(parseIceServers(''), []);
  assert.equal(parseIceServers('[bad json'), null);

  const jsonParsed = parseIceServers(
    JSON.stringify([
      {
        urls: ['turn:turn.example:3478?transport=udp', 'turns:turn.example:5349?transport=tcp'],
        username: '1700000000:sess',
        credential: 'hmac-secret-base64',
      },
    ]),
  );
  assert.deepEqual(jsonParsed, [
    {
      urls: ['turn:turn.example:3478?transport=udp', 'turns:turn.example:5349?transport=tcp'],
      username: '1700000000:sess',
      credential: 'hmac-secret-base64',
    },
  ]);

  const many = Array.from({ length: P2P_MAX_ICE_SERVERS + 5 }, (_, i) => `stun:s${i}.example:3478`);
  assert.equal(sanitizeIceServers(many).length, P2P_MAX_ICE_SERVERS);
});

test('sanitizeP2pSignal validates offer, answer, candidate, and end_of_candidates payloads', () => {
  assert.deepEqual(sanitizeP2pSignal({ kind: 'offer', sdp: 'v=0\r\no=- 1 2 IN IP4 0.0.0.0\r\n' }), {
    kind: 'offer',
    sdp: 'v=0\r\no=- 1 2 IN IP4 0.0.0.0\r\n',
  });
  assert.deepEqual(sanitizeP2pSignal({ kind: 'answer', sdp: 'v=0\r\n' }), {
    kind: 'answer',
    sdp: 'v=0\r\n',
  });
  assert.equal(sanitizeP2pSignal({ kind: 'offer', sdp: '' }), null);
  assert.equal(sanitizeP2pSignal({ kind: 'offer', sdp: 'a'.repeat(P2P_MAX_SDP_BYTES + 1) }), null);
  assert.equal(sanitizeP2pSignal({ kind: 'answer', sdp: 'v=0\0evil' }), null);

  assert.deepEqual(
    sanitizeP2pSignal({
      kind: 'candidate',
      candidate: 'candidate:1 1 udp 2122260223 203.0.113.5 54321 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    }),
    {
      kind: 'candidate',
      candidate: 'candidate:1 1 udp 2122260223 203.0.113.5 54321 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    },
  );
  assert.deepEqual(
    sanitizeP2pSignal({
      kind: 'candidate',
      candidate: 'candidate:1 1 udp 1 192.168.1.2 1234 typ host',
      sdpMid: null,
      sdpMLineIndex: null,
    }),
    {
      kind: 'candidate',
      candidate: 'candidate:1 1 udp 1 192.168.1.2 1234 typ host',
      sdpMid: null,
      sdpMLineIndex: null,
    },
  );
  // Reject control characters, oversized candidates, and invalid mid / mline index
  assert.equal(
    sanitizeP2pSignal({ kind: 'candidate', candidate: 'candidate:1\r\na=injected' }),
    null,
  );
  assert.equal(
    sanitizeP2pSignal({
      kind: 'candidate',
      candidate: 'x'.repeat(P2P_MAX_CANDIDATE_BYTES + 1),
    }),
    null,
  );
  assert.equal(
    sanitizeP2pSignal({
      kind: 'candidate',
      candidate: 'candidate:1 1 udp 1 1.2.3.4 1000 typ host',
      sdpMLineIndex: -1,
    }),
    null,
  );
  assert.equal(
    sanitizeP2pSignal({
      kind: 'candidate',
      candidate: 'candidate:1 1 udp 1 1.2.3.4 1000 typ host',
      sdpMid: 42,
    }),
    null,
  );

  // end_of_candidates strips extra properties
  assert.deepEqual(sanitizeP2pSignal({ kind: 'end_of_candidates', extra: 'ignored' }), {
    kind: 'end_of_candidates',
  });
  assert.equal(sanitizeP2pSignal({ kind: 'unknown' }), null);
});

test('host_p2p_status and AutoNAT probe candidate/result sanitizers enforce bounds and IP filtering', () => {
  const status = sanitizeHostP2pStatus({
    ready: true,
    natType: 'symmetric_sequential',
    portStride: 2,
    ipv6Status: 'open',
    upnpMapped: { udp: true, tcp: false },
    iceTcpEnabled: true,
    relayStunReachable: false,
    probeCandidates: [
      { ip: '203.0.113.10', port: 40000, proto: 'udp', scope: 'stun' },
      { ip: '203.0.113.10', port: 40000, proto: 'udp', scope: 'stun' }, // duplicate
      { ip: '198.18.0.5', port: 40000, proto: 'udp', scope: 'lan' }, // Clash Fake-IP
      { ip: '127.0.0.1', port: 40000, proto: 'tcp', scope: 'tcp' }, // loopback
      { ip: 'abc.local', port: 40000, proto: 'udp', scope: 'lan' }, // mDNS rejected for probes
      { ip: '[2409:8a55::1]', port: 40001, proto: 'tcp', scope: 'ipv6' },
      { ip: '203.0.113.10', port: 0, proto: 'udp', scope: 'stun' }, // invalid port
    ],
  });
  assert.deepEqual(status, {
    ready: true,
    natType: 'symmetric_sequential',
    portStride: 2,
    ipv6Status: 'open',
    upnpMapped: { udp: true, tcp: false },
    iceTcpEnabled: true,
    relayStunReachable: false,
    probeCandidates: [
      { ip: '203.0.113.10', port: 40000, proto: 'udp', scope: 'stun' },
      { ip: '2409:8a55::1', port: 40001, proto: 'tcp', scope: 'ipv6' },
    ],
  });

  // Cap at P2P_MAX_PROBE_CANDIDATES (8)
  const manyCandidates = Array.from({ length: P2P_MAX_PROBE_CANDIDATES + 4 }, (_, i) => ({
    ip: `203.0.113.${i + 1}`,
    port: 40_000 + i,
    proto: 'udp',
    scope: 'stun',
  }));
  assert.equal(sanitizeP2pProbeCandidates(manyCandidates).length, P2P_MAX_PROBE_CANDIDATES);

  // Missing required fields
  assert.equal(sanitizeHostP2pStatus({ natType: 'open' }), null);
  assert.equal(sanitizeHostP2pStatus({ ready: true, natType: 'invalid' }), null);

  const results = sanitizeP2pProbeResults([
    { ip: '203.0.113.10', port: 40000, proto: 'udp', reachable: true, observedIp: '203.0.113.10' },
    { ip: '198.18.0.1', port: 40000, proto: 'udp', reachable: true },
    { ip: '2409:8a55::1', port: 40001, proto: 'tcp', reachable: false, observedIp: 'bad-ip' },
  ]);
  assert.deepEqual(results, [
    { ip: '203.0.113.10', port: 40000, proto: 'udp', reachable: true, observedIp: '203.0.113.10' },
    { ip: '2409:8a55::1', port: 40001, proto: 'tcp', reachable: false },
  ]);
});

test('sanitizeP2pStatePayload validates p2p_state and p2p_report diagnostic fields', () => {
  assert.deepEqual(
    sanitizeP2pStatePayload({
      mode: 'direct',
      scope: 'ipv6',
      protocol: 'udp',
      ipFamily: 'ipv6',
      candidateType: 'host',
      hostNatType: 'port_restricted',
      browserNatType: 'port_restricted',
      strategy: 'standard',
      rttMs: 18.6,
    }),
    {
      mode: 'direct',
      scope: 'ipv6',
      protocol: 'udp',
      ipFamily: 'ipv6',
      candidateType: 'host',
      hostNatType: 'port_restricted',
      browserNatType: 'port_restricted',
      strategy: 'standard',
      rttMs: 19,
    },
  );

  assert.deepEqual(
    sanitizeP2pStatePayload({
      mode: 'relay',
      fallbackReason: 'webrtc_blocked',
      fatal: true,
      rttMs: -5, // dropped
      scope: 'bogus', // dropped
    }),
    {
      mode: 'relay',
      fallbackReason: 'webrtc_blocked',
      fatal: true,
    },
  );

  assert.equal(sanitizeP2pStatePayload({ mode: 'local' }), null);
  assert.equal(sanitizeP2pStatePayload(null), null);
});

test('5-byte DataChannel framing round-trips chunked 16 KiB binary/JSON and control messages', () => {
  const decoder = new P2pFrameDecoder();

  const hello = {
    type: 'p2p_hello',
    sessionId: 'sess_12345678',
    attemptId: 'att-1',
    token: 't'.repeat(24),
  };
  const ready = { type: 'p2p_ready', sessionId: 'sess_12345678', attemptId: 'att-1' };
  const cutoverAck = { type: 'p2p_cutover_ack', sessionId: 'sess_12345678', attemptId: 'att-1' };

  const helloFrame = encodeP2pJson(hello);
  const emptyBinFrame = encodeP2pBinary(new Uint8Array(0));
  const bigBinary = crypto.randomBytes(P2P_DC_CHUNK_BYTES * 5 + 321);
  const bigBinFrame = encodeP2pFrame('binary', bigBinary);
  const readyFrame = encodeP2pFrame('json', ready);
  const ackFrame = encodeP2pJson(cutoverAck);

  // Small frame stays single chunk without copy; large frame splits into <= 16 KiB chunks.
  assert.equal(chunkP2pFrame(helloFrame).length, 1);
  assert.equal(chunkP2pFrame(helloFrame)[0], helloFrame);
  const bigChunks = chunkP2pFrame(bigBinFrame);
  assert.equal(bigChunks.length, 6);
  for (const chunk of bigChunks) {
    assert.ok(chunk.byteLength <= P2P_DC_CHUNK_BYTES);
  }

  // Feed coalesced + awkwardly split slices (including splitting inside the 5-byte header).
  const wire = Buffer.concat([helloFrame, emptyBinFrame, bigBinFrame, readyFrame, ackFrame]);
  const decoded = [];
  for (let offset = 0; offset < wire.length; ) {
    const step = offset < 12 ? 2 : offset % 5 === 0 ? 1 : P2P_DC_CHUNK_BYTES;
    decoded.push(...decoder.push(wire.subarray(offset, offset + step)));
    offset += step;
  }

  assert.equal(decoded.length, 5);
  assert.deepEqual(JSON.parse(decoded[0].text), hello);
  assert.equal(decoded[1].kind, 'binary');
  assert.equal(decoded[1].data.byteLength, 0);
  assert.equal(decoded[2].kind, 'binary');
  assert.deepEqual(Buffer.from(decoded[2].data), bigBinary);
  assert.deepEqual(JSON.parse(decoded[3].text), ready);
  assert.deepEqual(JSON.parse(decoded[4].text), cutoverAck);

  // Oversized encode rejected
  assert.throws(() => encodeP2pBinary(new Uint8Array(P2P_MAX_MESSAGE_BYTES + 1)), RangeError);

  // Oversized decode rejected immediately on header arrival without waiting for payload
  const badHeader = new Uint8Array(P2P_FRAME_HEADER_BYTES);
  badHeader[0] = 0x00;
  new DataView(badHeader.buffer).setUint32(1, P2P_MAX_MESSAGE_BYTES + 1, false);
  assert.throws(() => decoder.push(badHeader), RangeError);

  // Invalid frame kind resets decoder cleanly so subsequent valid frames still decode
  const badKind = new Uint8Array([0x99, 0, 0, 0, 1, 0x41]);
  assert.throws(() => decoder.push(badKind), /Invalid P2P frame kind/);
  const recovered = decoder.push(encodeP2pJson({ ok: true }));
  assert.equal(recovered.length, 1);
  assert.deepEqual(JSON.parse(recovered[0].text), { ok: true });
});

test('birthday punch signaling payloads validate strictly and build valid SDP', () => {
  const fp = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0')).join(':');
  const hostReady = sanitizeP2pSignal({
    kind: 'birthday_host_ready',
    hostIp: '203.0.113.10',
    hostPort: 55123,
    ufrag: 'hbd1abcd',
    pwd: 'hostbirthdaypassword123456',
    fingerprint: fp,
  });
  assert.deepEqual(hostReady, {
    kind: 'birthday_host_ready',
    hostIp: '203.0.113.10',
    hostPort: 55123,
    ufrag: 'hbd1abcd',
    pwd: 'hostbirthdaypassword123456',
    fingerprint: fp.toUpperCase(),
  });
  assert.equal(isBirthdaySignalIpAllowed(hostReady), true);
  assert.equal(
    isBirthdaySignalIpAllowed({ ...hostReady, hostIp: '127.0.0.1' }, { allowLoopback: false }),
    false,
  );
  assert.equal(
    isBirthdaySignalIpAllowed({ ...hostReady, hostIp: '198.18.0.1' }, { allowLoopback: true }),
    false,
  );

  // Reject IPv6, invalid ufrag, short pwd, or malformed fingerprint.
  assert.equal(sanitizeP2pSignal({ ...hostReady, hostIp: '2001:db8::1' }), null);
  assert.equal(sanitizeP2pSignal({ ...hostReady, ufrag: 'ab' }), null);
  assert.equal(sanitizeP2pSignal({ ...hostReady, pwd: 'short' }), null);
  assert.equal(sanitizeP2pSignal({ ...hostReady, fingerprint: 'bad' }), null);

  // Birthday offers deduplicate ufrags, cap peers at P2P_BIRTHDAY_MAX_PEERS, and filter ports.
  const rawPeers = Array.from({ length: P2P_BIRTHDAY_MAX_PEERS + 10 }, (_, i) => ({
    ufrag: `ufrg${String(i).padStart(4, '0')}`,
    pwd: `peerpassword${String(i).padStart(14, '0')}`,
  }));
  rawPeers.unshift({ ...rawPeers[0] }); // Duplicate ufrag dropped
  const offers = sanitizeP2pSignal({
    kind: 'birthday_offers',
    clientIp: '198.51.100.7',
    observedPorts: [45000, 45000, 0, 70000, 51234],
    fingerprint: fp,
    setup: 'actpass',
    mid: '0',
    sctpPort: 5000,
    maxMessageSize: 262144,
    peers: rawPeers,
  });
  assert.equal(offers.kind, 'birthday_offers');
  assert.equal(offers.peers.length, P2P_BIRTHDAY_MAX_PEERS);
  assert.deepEqual(offers.observedPorts, [45000, 51234]);
  assert.equal(isBirthdaySignalIpAllowed(offers), true);

  assert.deepEqual(sanitizeP2pSignal({ kind: 'birthday_winner', ufrag: 'ufrg0001' }), {
    kind: 'birthday_winner',
    ufrag: 'ufrg0001',
  });
  assert.equal(sanitizeP2pSignal({ kind: 'birthday_winner', ufrag: 'bad ufrag!' }), null);

  const offerSdp = buildBirthdayOfferSdp({
    ufrag: 'ufrg0001',
    pwd: 'peerpassword00000000000001',
    fingerprint: fp.toUpperCase(),
  });
  assert.match(offerSdp, /a=ice-ufrag:ufrg0001/);
  assert.match(offerSdp, /a=setup:actpass/);

  const answerSdp = buildBirthdayAnswerSdp({
    hostIp: '203.0.113.10',
    hostPort: 55123,
    ufrag: 'hbd1abcd',
    pwd: 'hostbirthdaypassword123456',
    fingerprint: fp.toUpperCase(),
  });
  assert.match(answerSdp, /a=setup:active/);
  assert.match(answerSdp, /a=candidate:bday1 1 udp \d+ 203\.0\.113\.10 55123 typ srflx/);
});

test('browser-safe protocol modules contain zero Node Buffer or node: imports', () => {
  const protocolDir = path.resolve(import.meta.dirname, '../src/protocol');
  const browserSafeFiles = [
    'p2p.ts',
    'p2p-birthday.ts',
    'p2p-channel.ts',
    'p2p-framing.ts',
    'p2p-ip.ts',
    'p2p-stats.ts',
    'p2p-types.ts',
    'p2p-signal.ts',
    'messages.ts',
    'relay-to-host.ts',
    'http.ts',
    'status.ts',
  ];
  for (const name of browserSafeFiles) {
    const source = fs.readFileSync(path.join(protocolDir, name), 'utf8');
    assert.doesNotMatch(source, /\bfrom\s+['"]node:/, `${name} must not import node:*`);
    assert.doesNotMatch(source, /\bBuffer\./, `${name} must not use Node Buffer`);
  }
});

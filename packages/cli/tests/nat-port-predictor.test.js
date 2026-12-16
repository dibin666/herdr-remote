import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  analyzePeerSrflxCandidates,
  generatePinholeWarmingPorts,
  generatePredictedLocalSrflxCandidates,
  generatePredictedRemoteCandidates,
  parseSrflxCandidateLine,
} from '../src/connector/nat/port-predictor.js';

const RFC8839_SRFLX_PATTERN =
  /^candidate:[a-zA-Z0-9+/]{1,32} 1 udp \d+ \S+ (\d+) typ srflx raddr (?:0\.0\.0\.0|::) rport 0$/;

test('parseSrflxCandidateLine extracts ip, port, foundation, and optional basePort while blocking Fake-IP', () => {
  const parsed = parseSrflxCandidateLine(
    'a=candidate:186492 1 udp 1694498815 203.0.113.45 51234 typ srflx raddr 192.168.1.10 rport 54321 generation 0',
  );
  assert.deepEqual(parsed, {
    ip: '203.0.113.45',
    port: 51234,
    foundation: '186492',
    basePort: 54321,
  });

  const anonRport = parseSrflxCandidateLine(
    'candidate:abc 1 udp 1694498815 2001:db8::7 44000 typ srflx raddr :: rport 0',
  );
  assert.deepEqual(anonRport, {
    ip: '2001:db8::7',
    port: 44000,
    foundation: 'abc',
  });

  assert.equal(
    parseSrflxCandidateLine('candidate:1 1 udp 2122260223 192.168.1.10 50000 typ host'),
    null,
  );
  assert.equal(
    parseSrflxCandidateLine(
      'candidate:2 1 udp 1694498815 198.18.0.1 50000 typ srflx raddr 0.0.0.0 rport 0',
    ),
    null,
  );
});

test('analyzePeerSrflxCandidates classifies cone, symmetric_sequential (+1/+2/-2), symmetric_random, and unknown', () => {
  // Matching external ports across distinct STUN foundations -> cone.
  assert.deepEqual(
    analyzePeerSrflxCandidates([
      { ip: '203.0.113.10', port: 42000, foundation: 'f1' },
      { ip: '203.0.113.10', port: 42000, foundation: 'f2' },
    ]),
    { natType: 'cone', ip: '203.0.113.10', baseExternalPort: 42000 },
  );

  // 2 samples with +1 stride -> symmetric_sequential.
  assert.deepEqual(
    analyzePeerSrflxCandidates([
      { ip: '203.0.113.11', port: 50000, foundation: 'stun1' },
      { ip: '203.0.113.11', port: 50001, foundation: 'stun2' },
    ]),
    { natType: 'symmetric_sequential', ip: '203.0.113.11', lastPort: 50001, stride: 1 },
  );

  // 3 samples with consistent +2 stride -> symmetric_sequential.
  assert.deepEqual(
    analyzePeerSrflxCandidates([
      { ip: '203.0.113.12', port: 50000, basePort: 41000 },
      { ip: '203.0.113.12', port: 50002, basePort: 41000 },
      { ip: '203.0.113.12', port: 50004, basePort: 41000 },
    ]),
    { natType: 'symmetric_sequential', ip: '203.0.113.12', lastPort: 50004, stride: 2 },
  );

  // Consistent negative stride (-2) -> symmetric_sequential.
  assert.deepEqual(
    analyzePeerSrflxCandidates([
      { ip: '203.0.113.13', port: 50010 },
      { ip: '203.0.113.13', port: 50008 },
      { ip: '203.0.113.13', port: 50006 },
    ]),
    { natType: 'symmetric_sequential', ip: '203.0.113.13', lastPort: 50006, stride: -2 },
  );

  // Noisy monotonic carrier CGNAT (+2, +23 within 256-port window) -> symmetric_sequential.
  assert.deepEqual(
    analyzePeerSrflxCandidates([
      { ip: '203.0.113.14', port: 50000 },
      { ip: '203.0.113.14', port: 50002 },
      { ip: '203.0.113.14', port: 50025 },
    ]),
    { natType: 'symmetric_sequential', ip: '203.0.113.14', lastPort: 50025, stride: 2 },
  );

  // Tight non-monotonic CGNAT PBA cluster (3 distinct ports inside 256-port span) -> symmetric_sequential.
  assert.deepEqual(
    analyzePeerSrflxCandidates([
      { ip: '203.0.113.18', port: 41322 },
      { ip: '203.0.113.18', port: 41387 },
      { ip: '203.0.113.18', port: 41341 },
    ]),
    { natType: 'symmetric_sequential', ip: '203.0.113.18', lastPort: 41387, stride: 1 },
  );

  // Truly random jumps across ephemeral range -> symmetric_random.
  assert.deepEqual(
    analyzePeerSrflxCandidates([
      { ip: '203.0.113.19', port: 50000 },
      { ip: '203.0.113.19', port: 31415 },
      { ip: '203.0.113.19', port: 58920 },
    ]),
    { natType: 'symmetric_random', ip: '203.0.113.19' },
  );

  // Stride > 64 -> symmetric_random.
  assert.deepEqual(
    analyzePeerSrflxCandidates([
      { ip: '203.0.113.15', port: 40000 },
      { ip: '203.0.113.15', port: 40100 },
    ]),
    { natType: 'symmetric_random', ip: '203.0.113.15' },
  );

  // Single candidate or Clash Fake-IP -> unknown.
  assert.deepEqual(analyzePeerSrflxCandidates([{ ip: '203.0.113.16', port: 50000 }]), {
    natType: 'unknown',
    ip: '203.0.113.16',
  });
  assert.deepEqual(
    analyzePeerSrflxCandidates([
      { ip: '198.18.0.1', port: 50000 },
      { ip: '198.18.0.1', port: 50001 },
    ]),
    { natType: 'unknown' },
  );
});

test('generatePredictedRemoteCandidates emits deduplicated RFC 8839 lines covering stride + jitter within bounds', () => {
  const lines = generatePredictedRemoteCandidates({
    ip: '203.0.113.50',
    lastPort: 50000,
    stride: 2,
    maxCount: 24,
  });

  assert.equal(lines.length, 24);
  const ports = lines.map((line) => {
    const match = RFC8839_SRFLX_PATTERN.exec(line);
    assert.ok(match, `invalid RFC 8839 candidate line: ${line}`);
    return Number.parseInt(match[1], 10);
  });

  // Deduplicated and does not repeat lastPort.
  assert.equal(new Set(ports).size, ports.length);
  assert.equal(ports.includes(50000), false);

  // First 12 entries cover forward predicted ports lastPort + k*stride (k = 1..12).
  assert.deepEqual(
    ports.slice(0, 12),
    [50002, 50004, 50006, 50008, 50010, 50012, 50014, 50016, 50018, 50020, 50022, 50024],
  );
  // Remaining entries include tight ±1..±4 jitter offsets around predicted window.
  assert.ok(ports.includes(50003));
  assert.ok(ports.includes(50001));

  // Boundary clamping: never emits ports > 65535 or < 1024.
  const highLines = generatePredictedRemoteCandidates({
    ip: '203.0.113.50',
    lastPort: 65530,
    stride: 2,
    maxCount: 24,
  });
  assert.ok(highLines.length > 0 && highLines.length <= 24);
  for (const line of highLines) {
    const parsed = parseSrflxCandidateLine(line);
    assert.ok(parsed && parsed.port >= 1024 && parsed.port <= 65535);
  }

  // IPv6 uses raddr :: and blocked IPs return empty array.
  const v6Lines = generatePredictedRemoteCandidates({
    ip: '2001:db8::1',
    lastPort: 40000,
    stride: 1,
    maxCount: 6,
  });
  assert.equal(v6Lines.length, 6);
  assert.ok(v6Lines.every((l) => l.includes('raddr :: rport 0')));
  assert.deepEqual(
    generatePredictedRemoteCandidates({ ip: '198.18.0.1', lastPort: 40000, stride: 1 }),
    [],
  );
});

test('generatePredictedLocalSrflxCandidates generates RFC 8839 trickle candidates for Host symmetric_sequential -> Browser Cone', () => {
  const lines = generatePredictedLocalSrflxCandidates({
    ip: '198.51.100.77',
    basePort: 45000,
    stride: 3,
    maxCount: 10,
    foundation: 'hostsym',
  });

  assert.equal(lines.length, 10);
  const ports = lines.map((line) => {
    const match = RFC8839_SRFLX_PATTERN.exec(line);
    assert.ok(match, `invalid RFC 8839 candidate line: ${line}`);
    assert.ok(line.startsWith('candidate:hostsym'));
    return Number.parseInt(match[1], 10);
  });
  assert.deepEqual(ports, [45003, 45006, 45009, 45012, 45015, 45018, 45021, 45024, 45027, 45030]);

  // Stops cleanly at lower port bound 1024 on negative stride.
  const lowLines = generatePredictedLocalSrflxCandidates({
    ip: '198.51.100.77',
    basePort: 1027,
    stride: -1,
    maxCount: 12,
  });
  const lowPorts = lowLines.map((l) => parseSrflxCandidateLine(l)?.port);
  assert.deepEqual(lowPorts, [1026, 1025, 1024]);
});

test('generatePinholeWarmingPorts sweeps noisy sequential drift and aligned 256/512 CGNAT PBA blocks', () => {
  // Single observed port on aligned 256-port block [41216..41471] with excluded Wave 1 ports.
  const excluded = new Set([41301, 41302, 41303]);
  const ports = generatePinholeWarmingPorts({
    observedPorts: [41300],
    excludePorts: excluded,
    maxCount: 256,
  });

  assert.equal(ports.length, 256);
  assert.equal(new Set(ports).size, 256);
  assert.equal(ports.includes(41300), false);
  assert.equal(ports.includes(41301), false);
  // Starts with forward sweep (+4..+96) then backward sweep (-1..-24).
  assert.equal(ports[0], 41304);
  assert.ok(ports.includes(41396));
  assert.ok(ports.includes(41299));
  assert.ok(ports.includes(41276));
  // Covers rest of the aligned 256-port CGNAT PBA block [41216..41471].
  assert.ok(ports.includes(41216));
  assert.ok(ports.includes(41471));
  assert.ok(ports.every((p) => p >= 1024 && p <= 65535));

  // Negative stride prioritizes backward sweep first.
  const negPorts = generatePinholeWarmingPorts({
    observedPorts: [50000],
    stride: -2,
    maxCount: 16,
  });
  assert.equal(negPorts[0], 49999);
  assert.equal(negPorts[1], 49998);
});

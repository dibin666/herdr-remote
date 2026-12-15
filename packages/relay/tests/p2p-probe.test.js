import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import net from 'node:net';
import { test } from 'vitest';
import {
  PROBE_ACK_PREFIX,
  PROBE_MAX_CANDIDATES,
  PROBE_PACKET_PREFIX,
  classifyProbeIpRejection,
  decodeProbeAck,
  decodeProbePacket,
  encodeProbeAck,
  encodeProbePacket,
  generateProbeNonce,
  isPublicProbeIp,
  isValidProbeNonce,
  probeHostCandidates,
} from '../src/server/p2p-probe.js';

function startUdpResponder(t, handler, type = 'udp4', host = '127.0.0.1') {
  const socket = dgram.createSocket(type);
  t.onTestFinished(() => new Promise((resolve) => socket.close(() => resolve())));
  socket.on('message', (msg, rinfo) => handler(socket, msg, rinfo));
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, host, () => {
      socket.off('error', reject);
      resolve(socket);
    });
  });
}

function startTcpResponder(t, handler, host = '127.0.0.1') {
  const server = net.createServer(handler);
  const sockets = new Set();
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });
  t.onTestFinished(
    () =>
      new Promise((resolve) => {
        for (const sock of sockets) sock.destroy();
        server.close(() => resolve());
      }),
  );
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

async function getUnusedLocalPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('probe packet and ack helpers encode/decode wire format and validate nonces', () => {
  const nonce = generateProbeNonce();
  assert.equal(nonce.length, 32);
  assert.equal(isValidProbeNonce(nonce), true);

  const req = encodeProbePacket(nonce);
  assert.equal(req.toString('utf8'), `${PROBE_PACKET_PREFIX}${nonce}`);
  assert.deepEqual(decodeProbePacket(req), { nonce });
  assert.equal(decodeProbeAck(req), null);

  const ack = encodeProbeAck(nonce);
  assert.equal(ack.toString('utf8'), `${PROBE_ACK_PREFIX}${nonce}`);
  assert.deepEqual(decodeProbeAck(ack), { nonce });
  assert.equal(decodeProbePacket(ack), null);

  // Rejects bad prefixes, short/NUL/whitespace nonces.
  assert.equal(decodeProbePacket(Buffer.from('WRONG\0abcdef123456', 'utf8')), null);
  assert.equal(decodeProbeAck(Buffer.from('HERDR-PROBE-ACK1\0short', 'utf8')), null);
  assert.equal(isValidProbeNonce('short'), false);
  assert.equal(isValidProbeNonce('contains space 123'), false);
  assert.equal(isValidProbeNonce('has\0nulbyte12345'), false);
  assert.throws(() => encodeProbePacket('bad'), /Invalid probe nonce/);
  assert.throws(() => encodeProbeAck(''), /Invalid probe nonce/);
});

test('UDP probe succeeds on matching nonce, handles spoofed bad-nonce, rejects bad-nonce, and times out', async (t) => {
  const nonce = generateProbeNonce();

  // 1. Healthy UDP responder.
  const okSock = await startUdpResponder(t, (sock, msg, rinfo) => {
    const parsed = decodeProbePacket(msg);
    if (!parsed) return;
    sock.send(encodeProbeAck(parsed.nonce), rinfo.port, rinfo.address);
  });

  // 2. Responder that echoes a wrong nonce.
  const badNonceSock = await startUdpResponder(t, (sock, _msg, rinfo) => {
    sock.send(encodeProbeAck('ffffffffffffffffffffffffffffffff'), rinfo.port, rinfo.address);
  });

  // 3. Silent UDP blackhole (never replies -> timeout).
  const silentSock = await startUdpResponder(t, () => {
    // Intentionally drop all packets to test timeout handling.
  });

  // 4. Responder that sends a bad nonce first, then the valid ACK immediately after.
  const spoofThenOkSock = await startUdpResponder(t, (sock, msg, rinfo) => {
    const parsed = decodeProbePacket(msg);
    if (!parsed) return;
    sock.send(encodeProbeAck('00000000000000000000000000000000'), rinfo.port, rinfo.address);
    sock.send(encodeProbeAck(parsed.nonce), rinfo.port, rinfo.address);
  });

  const results = await probeHostCandidates(
    [
      { ip: '127.0.0.1', port: okSock.address().port, proto: 'udp', scope: 'stun' },
      { ip: '127.0.0.1', port: badNonceSock.address().port, proto: 'udp', scope: 'stun' },
      { ip: '127.0.0.1', port: silentSock.address().port, proto: 'udp', scope: 'upnp' },
      { ip: '127.0.0.1', port: spoofThenOkSock.address().port, proto: 'udp', scope: 'stun' },
    ],
    { nonce, timeoutMs: 250, allowPrivateForTest: true },
  );

  assert.equal(results.length, 4);
  assert.equal(results[0].reachable, true);
  assert.equal(results[0].observedIp, '127.0.0.1');
  assert.equal(results[0].scope, 'stun');
  assert.equal(typeof results[0].rttMs, 'number');

  assert.equal(results[1].reachable, false);
  assert.equal(results[1].reason, 'bad_nonce');

  assert.equal(results[2].reachable, false);
  assert.equal(results[2].reason, 'timeout');

  assert.equal(results[3].reachable, true);
  assert.equal(results[3].observedIp, '127.0.0.1');
});

test('TCP probe handles fragmented ACK success, bad nonce/banner, refused, and timeout', async (t) => {
  const nonce = generateProbeNonce();

  // 1. Healthy TCP responder sending ACK across two fragmented writes.
  const okServer = await startTcpResponder(t, (sock) => {
    sock.on('data', (chunk) => {
      const parsed = decodeProbePacket(chunk);
      if (!parsed) return;
      const ack = encodeProbeAck(parsed.nonce);
      sock.write(ack.subarray(0, 10));
      setTimeout(() => {
        if (!sock.destroyed) sock.end(ack.subarray(10));
      }, 15);
    });
  });

  // 2. TCP responder returning an unrelated protocol banner (fails fast).
  const foreignServer = await startTcpResponder(t, (sock) => {
    sock.write('SSH-2.0-OpenSSH_9.0\r\n');
  });

  // 3. TCP responder returning wrong nonce with valid prefix.
  const badNonceServer = await startTcpResponder(t, (sock) => {
    sock.once('data', () => {
      sock.end(encodeProbeAck('11111111111111111111111111111111'));
    });
  });

  // 4. TCP server accepting and hanging until timeout.
  const hangServer = await startTcpResponder(t, () => {
    // Hold socket open without replying.
  });

  const refusedPort = await getUnusedLocalPort();

  const results = await probeHostCandidates(
    [
      { ip: '127.0.0.1', port: okServer.address().port, proto: 'tcp', scope: 'tcp' },
      { ip: '127.0.0.1', port: foreignServer.address().port, proto: 'tcp', scope: 'tcp' },
      { ip: '127.0.0.1', port: badNonceServer.address().port, proto: 'tcp', scope: 'tcp' },
      { ip: '127.0.0.1', port: refusedPort, proto: 'tcp', scope: 'tcp' },
      { ip: '127.0.0.1', port: hangServer.address().port, proto: 'tcp', scope: 'tcp' },
    ],
    { nonce, timeoutMs: 250, allowPrivateForTest: true },
  );

  assert.equal(results[0].reachable, true);
  assert.equal(results[0].observedIp, '127.0.0.1');
  assert.equal(typeof results[0].rttMs, 'number');

  assert.equal(results[1].reachable, false);
  assert.equal(results[1].reason, 'bad_nonce');

  assert.equal(results[2].reachable, false);
  assert.equal(results[2].reason, 'bad_nonce');

  assert.equal(results[3].reachable, false);
  assert.equal(results[3].reason, 'refused');

  assert.equal(results[4].reachable, false);
  assert.equal(results[4].reason, 'timeout');
});

test('SSRF protection blocks all non-public IPs before sending any UDP or TCP packet', async (t) => {
  const nonce = generateProbeNonce();
  let udpPacketsReceived = 0;
  let tcpConnectionsReceived = 0;

  const udpSink = await startUdpResponder(t, () => {
    udpPacketsReceived += 1;
  });
  const tcpSink = await startTcpResponder(t, (sock) => {
    tcpConnectionsReceived += 1;
    sock.destroy();
  });

  const udpPort = udpSink.address().port;
  const tcpPort = tcpSink.address().port;

  // Attempt to probe live localhost listeners WITHOUT allowPrivateForTest.
  const liveTargets = [
    { ip: '127.0.0.1', port: udpPort, proto: 'udp' },
    { ip: '::ffff:127.0.0.1', port: udpPort, proto: 'udp' },
    { ip: '::ffff:7f00:1', port: tcpPort, proto: 'tcp' },
    { ip: '127.0.0.1', port: tcpPort, proto: 'tcp' },
    { ip: 'localhost', port: tcpPort, proto: 'tcp' },
    { ip: '0177.0.0.1', port: udpPort, proto: 'udp' },
  ];

  const liveResults = await probeHostCandidates(liveTargets, { nonce, timeoutMs: 200 });
  for (const res of liveResults) {
    assert.equal(res.reachable, false, `Expected ${res.ip} to be rejected`);
  }
  assert.equal(udpPacketsReceived, 0, 'SSRF guard must block before opening UDP socket');
  assert.equal(tcpConnectionsReceived, 0, 'SSRF guard must block before TCP connect');

  // Exhaustive range checks for classifyProbeIpRejection / isPublicProbeIp.
  const blockedCases = [
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['::1', 'loopback'],
    ['::ffff:127.0.0.1', 'loopback'],
    ['::ffff:7f00:1', 'loopback'],
    ['2002:7f00:0001::1', 'loopback'],
    ['10.0.0.1', 'private_rfc1918'],
    ['172.16.0.1', 'private_rfc1918'],
    ['172.31.255.254', 'private_rfc1918'],
    ['192.168.1.1', 'private_rfc1918'],
    ['::ffff:10.0.0.1', 'private_rfc1918'],
    ['169.254.169.254', 'link_local'],
    ['::ffff:a9fe:a9fe', 'link_local'],
    ['fe80::1', 'link_local'],
    ['fe80::1%eth0', 'invalid_ip'],
    ['100.64.0.1', 'cgnat'],
    ['100.127.255.254', 'cgnat'],
    ['198.18.0.1', 'clash_fake_ip'],
    ['198.19.255.254', 'clash_fake_ip'],
    ['fdfe:dcba:9876::1', 'clash_fake_ip'],
    ['fdfe:dcba:9876:1234::5', 'clash_fake_ip'],
    ['fc00::1', 'ula'],
    ['fd12:3456:789a::1', 'ula'],
    ['224.0.0.1', 'multicast'],
    ['ff02::1', 'multicast'],
    ['0.0.0.0', 'unspecified'],
    ['0.1.2.3', 'unspecified'],
    ['::', 'unspecified'],
    ['255.255.255.255', 'reserved'],
    ['metadata.google.internal', 'invalid_ip'],
  ];

  for (const [ip, expectedReason] of blockedCases) {
    assert.equal(isPublicProbeIp(ip), false, `Expected ${ip} to be non-public`);
    assert.equal(
      classifyProbeIpRejection(ip),
      expectedReason,
      `Unexpected rejection reason for ${ip}`,
    );
  }

  // Public IPs outside all blocked ranges are accepted by the IP classifier.
  const publicIps = [
    '1.1.1.1',
    '8.8.8.8',
    '100.63.255.255',
    '100.128.0.1',
    '172.15.255.255',
    '172.32.0.1',
    '198.17.255.255',
    '198.20.0.1',
    '203.0.113.10',
    '2409:8a55::1',
    '2606:4700:4700::1111',
  ];
  for (const ip of publicIps) {
    assert.equal(isPublicProbeIp(ip), true, `Expected ${ip} to be public`);
  }

  // Invalid ports and candidate cap (> 8 candidates truncated to PROBE_MAX_CANDIDATES).
  const invalidAndMany = [
    { ip: '1.1.1.1', port: 0, proto: 'udp' },
    { ip: '1.1.1.1', port: -5, proto: 'udp' },
    { ip: '1.1.1.1', port: 65_536, proto: 'tcp' },
    { ip: '10.0.0.1', port: 3478, proto: 'udp' },
    { ip: '192.168.1.1', port: 3478, proto: 'udp' },
    { ip: '169.254.169.254', port: 80, proto: 'tcp' },
    { ip: '198.18.0.1', port: 443, proto: 'tcp' },
    { ip: '100.64.0.1', port: 3478, proto: 'udp' },
    { ip: 'fc00::1', port: 3478, proto: 'udp' },
    { ip: 'fe80::1', port: 3478, proto: 'udp' },
  ];
  const capped = await probeHostCandidates(invalidAndMany, { nonce, timeoutMs: 100 });
  assert.equal(capped.length, PROBE_MAX_CANDIDATES);
  assert.equal(capped[0].reason, 'invalid_port');
  assert.equal(capped[1].reason, 'invalid_port');
  assert.equal(capped[2].reason, 'invalid_port');
  assert.equal(capped[3].reason, 'blocked_ssrf:private_rfc1918');
  assert.equal(capped[5].reason, 'blocked_ssrf:link_local');
  assert.equal(capped[6].reason, 'blocked_ssrf:clash_fake_ip');
  assert.equal(capped[7].reason, 'blocked_ssrf:cgnat');
});

test('probeHostCandidates supports IPv6 loopback, enforces concurrency cap, and rejects invalid nonce', async (t) => {
  const nonce = generateProbeNonce();

  await assert.rejects(() => probeHostCandidates([], { nonce: 'bad' }), /Invalid probe nonce/);

  // Concurrency cap verification: 6 TCP probes with concurrency=2 never exceed 2 active sockets.
  let activeConnections = 0;
  let peakConnections = 0;
  const tcpServer = await startTcpResponder(t, (sock) => {
    activeConnections += 1;
    if (activeConnections > peakConnections) peakConnections = activeConnections;
    sock.once('data', (chunk) => {
      const parsed = decodeProbePacket(chunk);
      setTimeout(() => {
        activeConnections -= 1;
        if (parsed && !sock.destroyed) sock.end(encodeProbeAck(parsed.nonce));
      }, 30);
    });
  });

  const tcpPort = tcpServer.address().port;
  const batch = Array.from({ length: 6 }, () => ({
    ip: '127.0.0.1',
    port: tcpPort,
    proto: 'tcp',
    scope: 'tcp',
  }));
  const batchResults = await probeHostCandidates(batch, {
    nonce,
    timeoutMs: 1_000,
    concurrency: 2,
    allowPrivateForTest: true,
  });
  assert.equal(batchResults.length, 6);
  assert.ok(batchResults.every((r) => r.reachable));
  assert.ok(peakConnections <= 2, `Expected peak concurrency <= 2, got ${peakConnections}`);

  // IPv6 UDP + TCP loopback probe (skip gracefully only if IPv6 is disabled on host).
  let v6Udp;
  try {
    v6Udp = await startUdpResponder(
      t,
      (sock, msg, rinfo) => {
        const parsed = decodeProbePacket(msg);
        if (!parsed) return;
        sock.send(encodeProbeAck(parsed.nonce), rinfo.port, rinfo.address);
      },
      'udp6',
      '::1',
    );
  } catch (error) {
    if (['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error?.code)) return;
    throw error;
  }

  const v6Tcp = await startTcpResponder(
    t,
    (sock) => {
      sock.once('data', (chunk) => {
        const parsed = decodeProbePacket(chunk);
        if (parsed) sock.end(encodeProbeAck(parsed.nonce));
      });
    },
    '::1',
  );

  const v6Results = await probeHostCandidates(
    [
      { ip: '::1', port: v6Udp.address().port, proto: 'udp', scope: 'ipv6' },
      { ip: '::1', port: v6Tcp.address().port, proto: 'tcp', scope: 'ipv6' },
    ],
    { nonce, timeoutMs: 500, allowPrivateForTest: true },
  );
  assert.equal(v6Results[0].reachable, true);
  assert.equal(v6Results[0].observedIp, '::1');
  assert.equal(v6Results[1].reachable, true);
  assert.equal(v6Results[1].observedIp, '::1');
});

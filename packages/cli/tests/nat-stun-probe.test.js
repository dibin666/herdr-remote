import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import net from 'node:net';
import { test, vi } from 'vitest';
import {
  classifyNatBehavior,
  createProbeResponder,
  decodeProbeAck,
  encodeProbeRequest,
  probeFastestStunServers,
  probeIpv6Reachability,
  selectDirectStunServers,
} from '../src/connector/nat/stun-probe.js';

const STUN_MAGIC_COOKIE = 0x2112a442;

function parseIpv4Bytes(ip) {
  return Buffer.from(ip.split('.').map(Number));
}

function parseIpv6Bytes(ip) {
  const halves = ip.split('::');
  const parsePart = (part) => (part ? part.split(':').map((g) => Number.parseInt(g, 16)) : []);
  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  const groups = [...left, ...new Array(8 - left.length - right.length).fill(0), ...right];
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) out.writeUInt16BE(groups[i], i * 2);
  return out;
}

function encodeAddrAttr(type, ip, port, xorMask) {
  const isV6 = ip.includes(':');
  const rawAddr = isV6 ? parseIpv6Bytes(ip) : parseIpv4Bytes(ip);
  const valLen = 4 + rawAddr.length;
  const buf = Buffer.alloc(4 + valLen);
  buf.writeUInt16BE(type, 0);
  buf.writeUInt16BE(valLen, 2);
  buf[4] = 0;
  buf[5] = isV6 ? 0x02 : 0x01;
  buf.writeUInt16BE(xorMask ? port ^ xorMask.readUInt16BE(0) : port, 6);
  for (let i = 0; i < rawAddr.length; i += 1) {
    buf[8 + i] = xorMask ? rawAddr[i] ^ xorMask[i] : rawAddr[i];
  }
  return buf;
}

function buildMockStunSuccess(txId, { mappedIp, mappedPort, otherAddress }) {
  const xorMask = Buffer.alloc(16);
  xorMask.writeUInt32BE(STUN_MAGIC_COOKIE, 0);
  txId.copy(xorMask, 4);

  const attrs = [encodeAddrAttr(0x0020, mappedIp, mappedPort, xorMask)];
  if (otherAddress) {
    attrs.push(encodeAddrAttr(0x802c, otherAddress.ip, otherAddress.port, null));
  }
  const body = Buffer.concat(attrs);
  const header = Buffer.alloc(20);
  header.writeUInt16BE(0x0101, 0);
  header.writeUInt16BE(body.length, 2);
  header.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txId.copy(header, 8);
  return Buffer.concat([header, body]);
}

function buildMockStunError(txId, code, reason = 'Unknown Attribute') {
  const reasonBuf = Buffer.from(reason, 'utf8');
  const valLen = 4 + reasonBuf.length;
  const paddedLen = (valLen + 3) & ~3;
  const attr = Buffer.alloc(4 + paddedLen);
  attr.writeUInt16BE(0x0009, 0);
  attr.writeUInt16BE(valLen, 2);
  attr[6] = Math.floor(code / 100);
  attr[7] = code % 100;
  reasonBuf.copy(attr, 8);

  const header = Buffer.alloc(20);
  header.writeUInt16BE(0x0111, 0);
  header.writeUInt16BE(attr.length, 2);
  header.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txId.copy(header, 8);
  return Buffer.concat([header, attr]);
}

function readChangeRequestFlags(packet) {
  let offset = 20;
  const end = 20 + packet.readUInt16BE(2);
  while (offset + 4 <= end) {
    const type = packet.readUInt16BE(offset);
    const len = packet.readUInt16BE(offset + 2);
    if (type === 0x0003 && len >= 4) {
      return packet.readUInt32BE(offset + 4);
    }
    offset += 4 + ((len + 3) & ~3);
  }
  return 0;
}

async function createMockStunServer(t, handler, family = 'udp4') {
  const sock = dgram.createSocket(family === 'udp6' ? { type: 'udp6', ipv6Only: true } : 'udp4');
  sock.on('message', (msg, rinfo) => {
    if (msg.length < 20 || msg.readUInt16BE(0) !== 0x0001) return;
    const txId = msg.subarray(8, 20);
    const changeFlags = readChangeRequestFlags(msg);
    handler({ sock, txId, changeFlags, rinfo });
  });
  await new Promise((resolve) => sock.bind(0, family === 'udp6' ? '::1' : '127.0.0.1', resolve));
  t.onTestFinished(() => {
    try {
      sock.close();
    } catch {
      // Already closed.
    }
  });
  return { sock, ip: family === 'udp6' ? '::1' : '127.0.0.1', port: sock.address().port };
}

test('probeFastestStunServers filters Clash Fake-IP, retries packet loss, and sorts by RTT', async (t) => {
  const fast = await createMockStunServer(t, ({ sock, txId, rinfo }) => {
    sock.send(
      buildMockStunSuccess(txId, { mappedIp: '203.0.113.10', mappedPort: rinfo.port }),
      rinfo.port,
      rinfo.address,
    );
  });

  const slow = await createMockStunServer(t, ({ sock, txId, rinfo }) => {
    setTimeout(() => {
      try {
        sock.send(
          buildMockStunSuccess(txId, { mappedIp: '203.0.113.10', mappedPort: rinfo.port }),
          rinfo.port,
          rinfo.address,
        );
      } catch {
        // Closed before delayed reply.
      }
    }, 90);
  });

  let droppedOnce = false;
  const flaky = await createMockStunServer(t, ({ sock, txId, rinfo }) => {
    if (!droppedOnce) {
      droppedOnce = true;
      return; // Drop first attempt -> second retry succeeds!
    }
    sock.send(
      buildMockStunSuccess(txId, { mappedIp: '203.0.113.10', mappedPort: rinfo.port }),
      rinfo.port,
      rinfo.address,
    );
  });

  const dead = await createMockStunServer(t, () => {
    // Drop every packet.
  });

  const results = await probeFastestStunServers(
    [
      `stun:127.0.0.1:${slow.port}`,
      `stun:127.0.0.1:${dead.port}`,
      `stun:127.0.0.1:${fast.port}`,
      `stun:127.0.0.1:${flaky.port}`,
      'stun:clash.fake.test:3478',
    ],
    {
      retryDelaysMs: [80, 120],
      allowLoopbackForTest: true,
      resolveHost: async (host) => {
        if (host === 'clash.fake.test') return ['198.18.0.1'];
        return [];
      },
    },
  );

  assert.equal(results.length, 3);
  assert.equal(results[0].port, fast.port);
  assert.ok(results.some((r) => r.port === flaky.port));
  assert.ok(results.some((r) => r.port === slow.port));
  assert.equal(
    results.some((r) => r.port === dead.port),
    false,
  );
  assert.equal(
    results.some((r) => r.host === 'clash.fake.test'),
    false,
  );
});

test('classifyNatBehavior detects open, full_cone, address_restricted, and port_restricted NATs', async (t) => {
  // Auxiliary sockets to emit Change-Port / Change-IP replies from distinct source ports.
  const altResponder = await createMockStunServer(t, () => {});

  // 1. Open (no NAT: mapped IP matches localPublicIps and port matches local socket port).
  const openAlt = await createMockStunServer(t, ({ sock, txId, rinfo }) => {
    sock.send(
      buildMockStunSuccess(txId, { mappedIp: '203.0.113.5', mappedPort: rinfo.port }),
      rinfo.port,
      rinfo.address,
    );
  });
  const openPrimary = await createMockStunServer(t, ({ sock, txId, changeFlags, rinfo }) => {
    const reply = buildMockStunSuccess(txId, {
      mappedIp: '203.0.113.5',
      mappedPort: rinfo.port,
      otherAddress: { ip: '127.0.0.1', port: openAlt.port },
    });
    const sender = changeFlags !== 0 ? altResponder.sock : sock;
    sender.send(reply, rinfo.port, rinfo.address);
  });
  const openRes = await classifyNatBehavior({
    primaryStun: { ip: '127.0.0.1', port: openPrimary.port },
    altPortStun: { ip: '127.0.0.1', port: openAlt.port },
    localPublicIps: ['203.0.113.5'],
    retryDelaysMs: [60, 80],
  });
  assert.equal(openRes.natType, 'open');
  assert.equal(openRes.filtering, 'open');

  // 2. Full Cone: EIM + Change-IP/Port succeeds, mapped IP differs from host local public IPs.
  const fullConeRes = await classifyNatBehavior({
    primaryStun: { ip: '127.0.0.1', port: openPrimary.port },
    altPortStun: { ip: '127.0.0.1', port: openAlt.port },
    localPublicIps: [],
    retryDelaysMs: [60, 80],
  });
  assert.equal(fullConeRes.natType, 'full_cone');
  assert.equal(fullConeRes.mapping, 'endpoint_independent');

  // 3. Address-Restricted: EIM + Change-IP dropped, Change-Port succeeds.
  const arPrimary = await createMockStunServer(t, ({ sock, txId, changeFlags, rinfo }) => {
    if (changeFlags & 0x04) return; // Simulated NAT drops Change-IP packet.
    const reply = buildMockStunSuccess(txId, {
      mappedIp: '203.0.113.20',
      mappedPort: 45000,
      otherAddress: { ip: '127.0.0.1', port: openAlt.port },
    });
    const sender = changeFlags & 0x02 ? altResponder.sock : sock;
    sender.send(reply, rinfo.port, rinfo.address);
  });
  const arAlt = await createMockStunServer(t, ({ sock, txId, rinfo }) => {
    sock.send(
      buildMockStunSuccess(txId, { mappedIp: '203.0.113.20', mappedPort: 45000 }),
      rinfo.port,
      rinfo.address,
    );
  });
  const arRes = await classifyNatBehavior({
    primaryStun: { ip: '127.0.0.1', port: arPrimary.port },
    altPortStun: { ip: '127.0.0.1', port: arAlt.port },
    localPublicIps: [],
    retryDelaysMs: [60, 80],
  });
  assert.equal(arRes.natType, 'address_restricted');
  assert.equal(arRes.filtering, 'address_restricted');

  // 4. Port-Restricted: EIM + Change-Port dropped.
  const prPrimary = await createMockStunServer(t, ({ sock, txId, changeFlags, rinfo }) => {
    if (changeFlags !== 0) return; // Drop both Change-IP and Change-Port.
    sock.send(
      buildMockStunSuccess(txId, { mappedIp: '203.0.113.21', mappedPort: 46000 }),
      rinfo.port,
      rinfo.address,
    );
  });
  const prAlt = await createMockStunServer(t, ({ sock, txId, rinfo }) => {
    sock.send(
      buildMockStunSuccess(txId, { mappedIp: '203.0.113.21', mappedPort: 46000 }),
      rinfo.port,
      rinfo.address,
    );
  });
  const prRes = await classifyNatBehavior({
    primaryStun: { ip: '127.0.0.1', port: prPrimary.port },
    altPortStun: { ip: '127.0.0.1', port: prAlt.port },
    localPublicIps: [],
    retryDelaysMs: [60, 80],
  });
  assert.equal(prRes.natType, 'port_restricted');
  assert.equal(prRes.filtering, 'port_restricted');

  // 5. RFC 5389-only STUN server that ignores CHANGE-REQUEST and replies from the SAME port
  // must NOT be misclassified as address_restricted (real-world stun.chat.bilibili.com behavior).
  const ignoreChangePrimary = await createMockStunServer(t, ({ sock, txId, rinfo }) => {
    sock.send(
      buildMockStunSuccess(txId, { mappedIp: '203.0.113.22', mappedPort: 46100 }),
      rinfo.port,
      rinfo.address,
    );
  });
  const ignoreChangeAlt = await createMockStunServer(t, ({ sock, txId, rinfo }) => {
    sock.send(
      buildMockStunSuccess(txId, { mappedIp: '203.0.113.22', mappedPort: 46100 }),
      rinfo.port,
      rinfo.address,
    );
  });
  const ignoreChangeRes = await classifyNatBehavior({
    primaryStun: { ip: '127.0.0.1', port: ignoreChangePrimary.port },
    altPortStun: { ip: '127.0.0.1', port: ignoreChangeAlt.port },
    localPublicIps: [],
    retryDelaysMs: [60, 80],
  });
  assert.equal(ignoreChangeRes.natType, 'port_restricted');
  assert.equal(ignoreChangeRes.filtering, 'unknown');

  // 6. Stateful Port-Restricted NAT3 firewall: altPort only passes replies back to local ports
  // that already sent an outbound packet to altPort. Filtering tests MUST use a fresh local
  // socket (RFC 5780 §4.4) so earlier mapping probes to altPort do not open a pinhole and
  // falsely classify NAT3 as address_restricted or full_cone.
  const altPinholedClientPorts = new Set();
  const statefulAlt = await createMockStunServer(t, ({ sock, txId, rinfo }) => {
    altPinholedClientPorts.add(rinfo.port);
    sock.send(
      buildMockStunSuccess(txId, { mappedIp: '203.0.113.23', mappedPort: 46200 }),
      rinfo.port,
      rinfo.address,
    );
  });
  const statefulPrimary = await createMockStunServer(t, ({ sock, txId, changeFlags, rinfo }) => {
    const reply = buildMockStunSuccess(txId, {
      mappedIp: '203.0.113.23',
      mappedPort: 46200,
      otherAddress: { ip: '127.0.0.1', port: statefulAlt.port },
    });
    if (changeFlags !== 0) {
      // Only deliver CHANGE-REQUEST replies from statefulAlt if the NAT3 firewall already
      // saw an outbound packet from this exact client socket to statefulAlt.
      if (altPinholedClientPorts.has(rinfo.port)) {
        statefulAlt.sock.send(reply, rinfo.port, rinfo.address);
      }
      return;
    }
    sock.send(reply, rinfo.port, rinfo.address);
  });
  const statefulRes = await classifyNatBehavior({
    primaryStun: { ip: '127.0.0.1', port: statefulPrimary.port },
    altPortStun: { ip: '127.0.0.1', port: statefulAlt.port },
    localPublicIps: [],
    retryDelaysMs: [60, 80],
  });
  assert.equal(statefulRes.natType, 'port_restricted');
  assert.equal(statefulRes.filtering, 'port_restricted');
});

test('classifyNatBehavior detects symmetric_sequential (+1, +2, -1), symmetric_random, udp_blocked, and unknown', async (t) => {
  const runSymmetricScenario = async (ports) => {
    const servers = [];
    for (const mappedPort of ports) {
      servers.push(
        await createMockStunServer(t, ({ sock, txId, rinfo }) => {
          sock.send(
            buildMockStunSuccess(txId, { mappedIp: '198.51.100.40', mappedPort }),
            rinfo.port,
            rinfo.address,
          );
        }),
      );
    }
    return classifyNatBehavior({
      primaryStun: { ip: '127.0.0.1', port: servers[0].port },
      altPortStun: { ip: '127.0.0.1', port: servers[1].port },
      companionStun: servers[2] ? { ip: '127.0.0.1', port: servers[2].port } : undefined,
      localPublicIps: [],
      retryDelaysMs: [60, 80],
    });
  };

  const seqPlus1 = await runSymmetricScenario([50000, 50001, 50002]);
  assert.equal(seqPlus1.natType, 'symmetric_sequential');
  assert.equal(seqPlus1.portStride, 1);

  const seqPlus2 = await runSymmetricScenario([51000, 51002, 51004]);
  assert.equal(seqPlus2.natType, 'symmetric_sequential');
  assert.equal(seqPlus2.portStride, 2);

  const seqMinus1 = await runSymmetricScenario([52000, 51999, 51998]);
  assert.equal(seqMinus1.natType, 'symmetric_sequential');
  assert.equal(seqMinus1.portStride, -1);

  // Noisy monotonic carrier CGNAT (+2, +38 within 256-port window) -> symmetric_sequential.
  const noisySeq = await runSymmetricScenario([53000, 53002, 53040]);
  assert.equal(noisySeq.natType, 'symmetric_sequential');
  assert.equal(noisySeq.portStride, 2);

  // Truly random non-monotonic jumps -> symmetric_random.
  const randInconsistent = await runSymmetricScenario([53000, 41200, 61040]);
  assert.equal(randInconsistent.natType, 'symmetric_random');
  assert.equal(randInconsistent.portStride, undefined);

  const randLargeJump = await runSymmetricScenario([40000, 40500]);
  assert.equal(randLargeJump.natType, 'symmetric_random');

  // UDP blocked (silent server)
  const dead = await createMockStunServer(t, () => {});
  const blocked = await classifyNatBehavior({
    primaryStun: { ip: '127.0.0.1', port: dead.port },
    retryDelaysMs: [40, 40],
  });
  assert.equal(blocked.natType, 'udp_blocked');

  // Unknown (only 1 server, no OTHER-ADDRESS, returns 420 on Change-Port)
  const minimal = await createMockStunServer(t, ({ sock, txId, changeFlags, rinfo }) => {
    const reply =
      changeFlags !== 0
        ? buildMockStunError(txId, 420)
        : buildMockStunSuccess(txId, { mappedIp: '198.51.100.9', mappedPort: 44444 });
    sock.send(reply, rinfo.port, rinfo.address);
  });
  const unknown = await classifyNatBehavior({
    primaryStun: { ip: '127.0.0.1', port: minimal.port },
    localPublicIps: [],
    retryDelaysMs: [50, 50],
  });
  assert.equal(unknown.natType, 'unknown');
});

test('probeIpv6Reachability distinguishes open, firewalled, and unreachable IPv6 over udp6', async (t) => {
  let openServer;
  let openAltResponder;
  try {
    openAltResponder = await createMockStunServer(t, () => {}, 'udp6');
    openServer = await createMockStunServer(
      t,
      ({ sock, txId, changeFlags, rinfo }) => {
        const sender = changeFlags & 0x02 ? openAltResponder.sock : sock;
        sender.send(
          buildMockStunSuccess(txId, { mappedIp: '2001:db8::42', mappedPort: rinfo.port }),
          rinfo.port,
          rinfo.address,
        );
      },
      'udp6',
    );
  } catch {
    // Environment has IPv6 disabled entirely; verify probe gracefully reports 'none'.
    const res = await probeIpv6Reachability('::1', 3478, {
      retryDelaysMs: [40],
      allowLoopbackForTest: true,
    });
    assert.equal(res.status, 'none');
    return;
  }

  const openRes = await probeIpv6Reachability('::1', openServer.port, {
    retryDelaysMs: [60, 80],
    allowLoopbackForTest: true,
  });
  assert.equal(openRes.status, 'open');
  assert.equal(openRes.mappedIp, '2001:db8::42');
  assert.equal(openRes.changePortSupported, true);

  // Server that ignores CHANGE-REQUEST and replies from the SAME port must not report 'open'.
  const samePortServer = await createMockStunServer(
    t,
    ({ sock, txId, rinfo }) => {
      sock.send(
        buildMockStunSuccess(txId, { mappedIp: '2001:db8::55', mappedPort: rinfo.port }),
        rinfo.port,
        rinfo.address,
      );
    },
    'udp6',
  );
  const samePortRes = await probeIpv6Reachability('::1', samePortServer.port, {
    retryDelaysMs: [50, 50],
    allowLoopbackForTest: true,
  });
  assert.equal(samePortRes.status, 'firewalled');
  assert.equal(samePortRes.changePortSupported, false);

  const firewalledServer = await createMockStunServer(
    t,
    ({ sock, txId, changeFlags, rinfo }) => {
      if (changeFlags !== 0) return; // Drop Change-Port -> stateful IPv6 firewall!
      sock.send(
        buildMockStunSuccess(txId, { mappedIp: '2001:db8::99', mappedPort: rinfo.port }),
        rinfo.port,
        rinfo.address,
      );
    },
    'udp6',
  );
  const fwRes = await probeIpv6Reachability('::1', firewalledServer.port, {
    retryDelaysMs: [50, 50],
    allowLoopbackForTest: true,
  });
  assert.equal(fwRes.status, 'firewalled');
  assert.equal(fwRes.mappedIp, '2001:db8::99');

  const deadV6 = await createMockStunServer(t, () => {}, 'udp6');
  const noneRes = await probeIpv6Reachability('::1', deadV6.port, {
    retryDelaysMs: [40, 40],
    allowLoopbackForTest: true,
  });
  assert.equal(noneRes.status, 'none');
});

test('createProbeResponder answers valid AutoNAT v2 UDP/TCP probes and ignores bad nonces', async (t) => {
  const seenProbes = [];
  const responder = await createProbeResponder({
    nonce: 'deadbeef01234567',
    bindUdp: { host: '127.0.0.1', port: 0 },
    bindTcp: { host: '127.0.0.1', port: 0 },
    onProbe: (info) => seenProbes.push(info),
  });
  t.onTestFinished(() => responder.close());

  const udpAddr = responder.udpAddress();
  const tcpAddr = responder.tcpAddress();
  assert.ok(udpAddr && tcpAddr);

  // 1. Direct UDP probe: valid nonce succeeds, wrong nonce ignored.
  const udpClient = dgram.createSocket('udp4');
  t.onTestFinished(() => {
    try {
      udpClient.close();
    } catch {
      // Already closed.
    }
  });
  await new Promise((resolve) => udpClient.bind(0, '127.0.0.1', resolve));

  const udpReplyP = new Promise((resolve) => udpClient.once('message', (msg) => resolve(msg)));
  // Send wrong nonce first, then valid nonce; only valid nonce should elicit an ACK.
  udpClient.send(encodeProbeRequest('wrong-nonce'), udpAddr.port, '127.0.0.1');
  udpClient.send(encodeProbeRequest('deadbeef01234567'), udpAddr.port, '127.0.0.1');
  const udpReply = await udpReplyP;
  assert.equal(decodeProbeAck(udpReply)?.toString('utf8'), 'deadbeef01234567');

  // 2. Rotate nonce and verify chunked TCP probe handshake.
  responder.setNonce('rotated-nonce-99');
  const tcpReply = await new Promise((resolve, reject) => {
    const sock = net.connect(tcpAddr.port, '127.0.0.1');
    const chunks = [];
    sock.on('connect', () => {
      const req = encodeProbeRequest('rotated-nonce-99');
      sock.write(req.subarray(0, 8));
      setTimeout(() => sock.write(req.subarray(8)), 15);
    });
    sock.on('data', (c) => chunks.push(c));
    sock.on('end', () => resolve(Buffer.concat(chunks)));
    sock.on('error', reject);
  });
  assert.equal(decodeProbeAck(tcpReply)?.toString('utf8'), 'rotated-nonce-99');
  assert.equal(seenProbes.length, 2);
  assert.equal(seenProbes[0].proto, 'udp');
  assert.equal(seenProbes[1].proto, 'tcp');
});

test('createProbeResponder cleans up UDP on TCP bind failure and handles post-listen TCP server errors', async (t) => {
  // Occupy a loopback TCP port so bindTcp fails with EADDRINUSE.
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  t.onTestFinished(() => new Promise((resolve) => blocker.close(() => resolve())));
  const occupiedTcpPort = blocker.address().port;

  // 1. Caller-provided udpSocket must have its message listener removed when bindTcp rejects.
  const externalUdp = dgram.createSocket('udp4');
  await new Promise((resolve) => externalUdp.bind(0, '127.0.0.1', resolve));
  t.onTestFinished(() => {
    try {
      externalUdp.close();
    } catch {
      // Already closed.
    }
  });
  await assert.rejects(
    createProbeResponder({
      nonce: 'nonce-leak-1',
      udpSocket: externalUdp,
      bindTcp: { host: '127.0.0.1', port: occupiedTcpPort },
    }),
  );
  assert.equal(externalUdp.listenerCount('message'), 0);

  // 2. Owned UDP socket must be closed when bindTcp rejects so its port is immediately reusable.
  const probePortSock = dgram.createSocket('udp4');
  await new Promise((resolve) => probePortSock.bind(0, '127.0.0.1', resolve));
  const reservedUdpPort = probePortSock.address().port;
  await new Promise((resolve) => probePortSock.close(resolve));

  await assert.rejects(
    createProbeResponder({
      nonce: 'nonce-leak-2',
      bindUdp: { host: '127.0.0.1', port: reservedUdpPort },
      bindTcp: { host: '127.0.0.1', port: occupiedTcpPort },
    }),
  );

  const rebindSock = dgram.createSocket('udp4');
  t.onTestFinished(() => {
    try {
      rebindSock.close();
    } catch {
      // Already closed.
    }
  });
  await new Promise((resolve, reject) => {
    rebindSock.once('error', reject);
    rebindSock.bind(reservedUdpPort, '127.0.0.1', resolve);
  });

  // 3. Post-listen TCP server must retain an 'error' listener so late errors do not crash Node.
  let capturedServer = null;
  const origCreateServer = net.createServer.bind(net);
  const spy = vi.spyOn(net, 'createServer').mockImplementation((...args) => {
    const srv = origCreateServer(...args);
    capturedServer = srv;
    return srv;
  });
  let responder;
  try {
    responder = await createProbeResponder({
      nonce: 'nonce-tcp-err',
      bindTcp: { host: '127.0.0.1', port: 0 },
    });
  } finally {
    spy.mockRestore();
  }
  t.onTestFinished(() => responder.close());
  assert.ok(capturedServer);
  assert.ok(capturedServer.listenerCount('error') >= 1);
  assert.doesNotThrow(() =>
    capturedServer.emit('error', new Error('simulated transient TCP error')),
  );
});

test('selectDirectStunServers filters Clash-proxied VPN exit STUNs while preserving multi-IP CGNAT', () => {
  // Domestic STUNs share real ISP IP at ~60ms; overseas STUNs routed via Clash proxy share VPN exit IP at ~255ms.
  const mixed = selectDirectStunServers([
    {
      url: 'stun:stun.douyucdn.cn:18002',
      host: 'stun.douyucdn.cn',
      ip: '120.232.208.197',
      port: 18002,
      rttMs: 62,
      mappedAddress: { ip: '120.235.200.139', port: 55500, family: 'IPv4' },
    },
    {
      url: 'stun:stun.chat.bilibili.com:3478',
      host: 'stun.chat.bilibili.com',
      ip: '106.12.251.52',
      port: 3478,
      rttMs: 65,
      mappedAddress: { ip: '120.235.200.139', port: 55500, family: 'IPv4' },
    },
    {
      url: 'stun:stun.cloudflare.com:3478',
      host: 'stun.cloudflare.com',
      ip: '162.159.207.0',
      port: 3478,
      rttMs: 255,
      mappedAddress: { ip: '14.137.237.60', port: 24743, family: 'IPv4' },
    },
    {
      url: 'stun:stun.l.google.com:19302',
      host: 'stun.l.google.com',
      ip: '74.125.250.129',
      port: 19302,
      rttMs: 262,
      mappedAddress: { ip: '14.137.237.60', port: 12224, family: 'IPv4' },
    },
  ]);
  assert.deepEqual(
    mixed.map((s) => s.url),
    ['stun:stun.douyucdn.cn:18002', 'stun:stun.chat.bilibili.com:3478'],
  );

  // Multi-IP CGNAT (every STUN sees a unique IP): keep all servers so NAT classification sees multi-IP divergence.
  const multiIp = selectDirectStunServers([
    {
      url: 'stun:a.test:3478',
      host: 'a.test',
      ip: '198.51.100.1',
      port: 3478,
      rttMs: 20,
      mappedAddress: { ip: '203.0.113.1', port: 40000, family: 'IPv4' },
    },
    {
      url: 'stun:b.test:3478',
      host: 'b.test',
      ip: '198.51.100.2',
      port: 3478,
      rttMs: 25,
      mappedAddress: { ip: '203.0.113.2', port: 40001, family: 'IPv4' },
    },
  ]);
  assert.equal(multiIp.length, 2);
});

import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { P2P_DC_LABEL, buildBirthdayAnswerSdp, encodeP2pJson } from 'herdr-remote-relay/protocol';
import { test } from 'vitest';
import { RTCDtlsTransport, RTCPeerConnection } from 'werift';
import { BirthdayHostSession } from '../src/connector/p2p-birthday.js';
import {
  PINHOLE_PROBE_PACKET,
  generateBirthdaySprayPorts,
  parseStunUsername,
} from '../src/connector/p2p-birthday-spray.js';

function buildMinimalStunRequestWithUsername(username) {
  const userBuf = Buffer.from(username, 'utf8');
  const padded = (userBuf.length + 3) & ~3;
  const attr = Buffer.alloc(4 + padded);
  attr.writeUInt16BE(0x0006, 0);
  attr.writeUInt16BE(userBuf.length, 2);
  userBuf.copy(attr, 4);

  const header = Buffer.alloc(20);
  header.writeUInt16BE(0x0001, 0);
  header.writeUInt16BE(attr.length, 2);
  header.writeUInt32BE(0x2112a442, 4);
  return Buffer.concat([header, attr]);
}

test('parseStunUsername extracts STUN Binding Request USERNAME and ignores pinhole probes', () => {
  assert.equal(
    parseStunUsername(buildMinimalStunRequestWithUsername('hbd1:peer42')),
    'hbd1:peer42',
  );
  assert.equal(parseStunUsername(PINHOLE_PROBE_PACKET), null);
  assert.equal(parseStunUsername(Buffer.alloc(8)), null);
});

test('generateBirthdaySprayPorts prioritizes exact sniper ports, PBA neighborhood, inferred sub-range, and full space', () => {
  const highPorts = generateBirthdaySprayPorts({
    observedPorts: [52000, 58410],
    totalPorts: 600,
  });
  assert.equal(highPorts.length, 600);
  assert.equal(new Set(highPorts).size, 600);
  // Phase 0: exact observed ports come first (port-preserving NAT4 sniper).
  assert.deepEqual(highPorts.slice(0, 2), [52000, 58410]);
  // Next 128 ports cover the PBA/sequential window around 52000..58410.
  assert.ok(highPorts.slice(2, 130).some((p) => p === 58411));
  // Next slice prioritizes the >= 49152 ephemeral sub-range.
  const subSlice = highPorts.slice(130, 600);
  assert.ok(subSlice.every((p) => p >= 49152 && p <= 65535));

  const midPorts = generateBirthdaySprayPorts({
    observedPorts: [36000, 41200],
    totalPorts: 1000,
  });
  assert.equal(midPorts.length, 1000);
  assert.equal(new Set(midPorts).size, 1000);
  assert.deepEqual(midPorts.slice(0, 2), [36000, 41200]);
  // After sniper (2) + PBA (128) + subrange (768), the tail spills into full 1024..65535 space.
  const subMid = midPorts.slice(130, 130 + 768);
  assert.ok(subMid.every((p) => p >= 32768 && p <= 65535));
  assert.ok(midPorts.slice(130 + 768).some((p) => p < 32768));
});

test('BirthdayHostSession catches a colliding probe out of 8 sockets and opens real werift DataChannel', async (t) => {
  const clientCert = await RTCDtlsTransport.generateCertificate();
  const hostSignals = [];
  const hostFrames = [];
  let hostOpenResolve;
  const hostOpened = new Promise((resolve) => {
    hostOpenResolve = resolve;
  });

  // Simulated NAT3 pinhole gate: drops all 8 probe sockets until host's spray opens
  // a pinhole to probe #5's port, then forwards traffic between host and probe #5!
  const natGate = dgram.createSocket('udp4');
  await new Promise((resolve) => natGate.bind(0, '127.0.0.1', resolve));
  const natGatePort = natGate.address().port;

  let hostReadySignal = null;
  let hostReadyResolve;
  const hostReadyPromise = new Promise((resolve) => {
    hostReadyResolve = resolve;
  });

  const session = new BirthdayHostSession(
    { RTCPeerConnection, RTCDtlsTransport },
    {
      sessionId: 'p2p_bday_12345678',
      attemptId: 'att_bday_1',
      token: 'secret_token_0123456789abcdef',
      iceServers: [],
      strategy: 'birthday_punch',
    },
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
      onLocalSignal: (sig) => {
        hostSignals.push(sig);
        if (sig.kind === 'birthday_host_ready') {
          hostReadySignal = sig;
          hostReadyResolve(sig);
        }
      },
      onChannelOpen: () => hostOpenResolve(),
      onFrame: (frame) => hostFrames.push(frame),
      onFailure: (reason) => {
        throw new Error(`unexpected BirthdayHostSession failure: ${reason}`);
      },
    },
    {
      bindIp: '127.0.0.1',
      overrideHostEndpoint: { ip: '127.0.0.1' },
      sprayTotalPorts: 64,
      sprayBatchSize: 16,
      sprayIntervalMs: 5,
    },
  );

  // Create 8 lightweight browser-side probe PCs sharing one cert
  const probes = [];
  let sharedFp = '';
  for (let i = 0; i < 8; i += 1) {
    const pc = new RTCPeerConnection({
      certificates: [clientCert],
      iceServers: [],
      iceUseDefaultStunServer: false,
      iceInterfaceAddresses: { udp4: '127.0.0.1' },
      iceUseIpv6: false,
      iceUseTcp: false,
    });
    const dc = pc.createDataChannel(P2P_DC_LABEL, { ordered: true });
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const ufrag = /a=ice-ufrag:(\S+)/.exec(offer.sdp)[1];
    const pwd = /a=ice-pwd:(\S+)/.exec(offer.sdp)[1];
    if (!sharedFp) sharedFp = /a=fingerprint:sha-256\s+([0-9A-Fa-f:]+)/i.exec(offer.sdp)[1];
    probes.push({ pc, dc, ufrag, pwd, idx: i });
  }

  t.onTestFinished(async () => {
    session.close();
    try {
      natGate.close();
    } catch {
      // Already closed.
    }
    await Promise.all(probes.map((p) => p.pc.close().catch(() => {})));
  });

  // Wire natGate to count sprayed pinhole packets from host to probe #5's neighbor
  let sprayedToNatGate = 0;
  natGate.on('message', () => {
    sprayedToNatGate += 1;
  });

  session.start();
  await hostReadyPromise;
  assert.equal(hostReadySignal.kind, 'birthday_host_ready');

  // Give host all 8 browser probes + exact observedPort matching natGatePort (port-preserving sniper)
  session.handleRemoteSignal({
    kind: 'birthday_offers',
    clientIp: '127.0.0.1',
    observedPorts: [natGatePort],
    fingerprint: sharedFp.toUpperCase(),
    setup: 'actpass',
    mid: '0',
    sctpPort: 5000,
    maxMessageSize: 262144,
    peers: probes.map(({ ufrag, pwd }) => ({ ufrag, pwd })),
  });

  // Only dial probe #5 directly at host (simulating probe #5 hitting the open NAT3 pinhole!)
  const answerSdp = buildBirthdayAnswerSdp({
    hostIp: hostReadySignal.hostIp,
    hostPort: hostReadySignal.hostPort,
    ufrag: hostReadySignal.ufrag,
    pwd: hostReadySignal.pwd,
    fingerprint: hostReadySignal.fingerprint,
  });

  const winnerProbe = probes[5];
  let clientOpenedResolve;
  const clientOpened = new Promise((resolve) => {
    clientOpenedResolve = resolve;
  });
  const clientMessages = [];
  winnerProbe.dc.onopen = () => clientOpenedResolve();
  winnerProbe.dc.onmessage = (ev) => clientMessages.push(Buffer.from(ev.data));

  await winnerProbe.pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });

  await Promise.all([hostOpened, clientOpened]);
  assert.ok(sprayedToNatGate >= 1, 'host should spray NAT3 pinhole probes');
  assert.ok(
    hostSignals.some((s) => s.kind === 'birthday_winner' && s.ufrag === winnerProbe.ufrag),
    'host should announce exact winning probe ufrag',
  );

  // Verify bidirectional framed DataChannel messaging + transport details
  winnerProbe.dc.send(Buffer.from(encodeP2pJson({ type: 'ping', from: 'birthday' })));
  session.sendFrame(encodeP2pJson({ type: 'pong', from: 'host' }));
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(hostFrames.length, 1);
  assert.deepEqual(JSON.parse(hostFrames[0].text), { type: 'ping', from: 'birthday' });
  assert.equal(clientMessages.length, 1);

  const details = await session.getTransportDetails();
  assert.equal(details.protocol, 'udp');
  assert.equal(details.ipFamily, 'ipv4');
  assert.equal(details.scope, 'stun');
});

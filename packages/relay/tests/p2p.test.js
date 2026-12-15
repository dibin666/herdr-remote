import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import {
  CAPABILITY,
  P2P_MAX_CHUNK_BYTES,
  P2pFrameAssembler,
  PROTOCOL_VERSION,
  encodeP2pBinary,
  encodeP2pJson,
  parseIceServers,
  sanitizeP2pSignal,
} from '../dist/protocol/index.js';
import { RelayServer } from '../dist/relay-server.js';
import {
  StunServer,
  buildStunBindingResponse,
  parseStunBindingRequest,
} from '../dist/server/stun-server.js';
import { nextJson, openWebSocket, postJson, relayConfig } from './helpers.js';

function relayTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-remote-relay-p2p-'));
  t.onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function getJson(url) {
  return fetch(url).then((res) => res.json());
}

test('P2P chunked framing round-trips small and multi-chunk binary and JSON messages', () => {
  const assembler = new P2pFrameAssembler();

  // Single-chunk binary fast path
  const small = new Uint8Array([0x1b, 0x5b, 0x33, 0x31, 0x6d, 0x41]);
  const smallPackets = encodeP2pBinary(small);
  assert.equal(smallPackets.length, 1);
  const smallDecoded = assembler.push(smallPackets[0]);
  assert.equal(smallDecoded?.kind, 'binary');
  assert.deepEqual(Array.from(smallDecoded.data), Array.from(small));

  // Multi-chunk binary (> 16 KiB)
  const big = crypto.randomBytes(P2P_MAX_CHUNK_BYTES * 3 + 123);
  const bigPackets = encodeP2pBinary(big);
  assert.equal(bigPackets.length, 4);
  let bigResult = null;
  for (const packet of bigPackets) {
    assert.ok(packet.byteLength <= P2P_MAX_CHUNK_BYTES + 1);
    bigResult = assembler.push(packet);
  }
  assert.equal(bigResult?.kind, 'binary');
  assert.deepEqual(Buffer.from(bigResult.data), big);

  // Multi-chunk JSON (> 16 KiB)
  const bigJson = { type: 'paste_file_chunk', requestId: 'req1', data: 'a'.repeat(40_000) };
  const jsonPackets = encodeP2pJson(bigJson);
  assert.ok(jsonPackets.length >= 3);
  let jsonResult = null;
  for (const packet of jsonPackets) jsonResult = assembler.push(packet);
  assert.equal(jsonResult?.kind, 'json');
  assert.deepEqual(JSON.parse(jsonResult.text), bigJson);
});

test('P2P protocol sanitizers validate ICE servers and signaling payloads', () => {
  assert.deepEqual(parseIceServers('stun:a.example:3478, bad://x, turn:b.example:3478'), [
    { urls: 'stun:a.example:3478' },
    { urls: 'turn:b.example:3478' },
  ]);
  assert.deepEqual(
    parseIceServers('[{"urls":"turns:t.example:5349","username":"u","credential":"p"}]'),
    [{ urls: 'turns:t.example:5349', username: 'u', credential: 'p' }],
  );
  assert.deepEqual(parseIceServers(''), []);
  assert.equal(sanitizeP2pSignal({ kind: 'offer', sdp: 'v=0\r\n' })?.kind, 'offer');
  assert.equal(sanitizeP2pSignal({ kind: 'offer', sdp: '' }), null);
  assert.equal(
    sanitizeP2pSignal({ kind: 'candidate', candidate: 'candidate:1', mid: '0' })?.mid,
    '0',
  );
  assert.equal(sanitizeP2pSignal({ kind: 'unknown' }), null);
});

test('built-in RFC 5389 STUN server answers IPv4 UDP Binding Requests with XOR-MAPPED-ADDRESS', async (t) => {
  const stun = new StunServer();
  const addr = await stun.listen(0, '127.0.0.1');
  t.onTestFinished(() => stun.close());

  const client = dgram.createSocket('udp4');
  t.onTestFinished(() => new Promise((resolve) => client.close(() => resolve())));
  await new Promise((resolve) => client.bind(0, '127.0.0.1', resolve));
  const localPort = client.address().port;

  const txId = crypto.randomBytes(12);
  const req = Buffer.alloc(20);
  req.writeUInt16BE(0x0001, 0);
  req.writeUInt16BE(0, 2);
  req.writeUInt32BE(0x2112a442, 4);
  txId.copy(req, 8);
  assert.deepEqual(parseStunBindingRequest(req), txId);

  const reply = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('STUN timeout')), 3000);
    client.once('message', (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    client.send(req, addr.port, '127.0.0.1');
  });

  assert.equal(reply.readUInt16BE(0), 0x0101);
  assert.equal(reply.readUInt32BE(4), 0x2112a442);
  assert.deepEqual(reply.subarray(8, 20), txId);
  assert.equal(reply.readUInt16BE(20), 0x0020); // XOR-MAPPED-ADDRESS
  assert.equal(reply.readUInt8(25), 0x01); // IPv4
  const mappedPort = reply.readUInt16BE(26) ^ 0x2112;
  assert.equal(mappedPort, localPort);
  const ip = [reply[28] ^ 0x21, reply[29] ^ 0x12, reply[30] ^ 0xa4, reply[31] ^ 0x42].join('.');
  assert.equal(ip, '127.0.0.1');

  // Verify IPv6 XOR-MAPPED-ADDRESS builder directly as well.
  const v6Reply = buildStunBindingResponse(txId, '2001:db8::1', 54321);
  assert.ok(v6Reply);
  assert.equal(v6Reply.readUInt8(25), 0x02);
  assert.equal(v6Reply.readUInt16BE(26) ^ 0x2112, 54321);
});

test('remote relay coordinates P2P signaling, built-in STUN advertisement, and transport reporting', async (t) => {
  const dir = relayTempDir(t);
  const config = relayConfig();
  config.relay.mode = 'remote';
  config.relay.publicUrl = 'https://relay.example.test';
  config.relay.stunPort = 34789;
  config.relay.stunBind = '127.0.0.1';
  config.relay.iceServers = [{ urls: 'stun:stun.cloudflare.com:3478' }];
  config.auth.adminToken = 'admin-secret';

  const relay = new RelayServer(config, { stateFile: path.join(dir, 'auth.json') });
  const address = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(() => relay.close());
  const baseHttp = `http://127.0.0.1:${address.port}`;
  const baseWs = `ws://127.0.0.1:${address.port}`;

  const info = await getJson(`${baseHttp}/api/info`);
  assert.equal(info.p2pEnabled, true);
  assert.equal(info.stunPort, 34789);

  const hostWs = await openWebSocket(`${baseWs}/ws/host`);
  t.onTestFinished(() => hostWs.close());
  hostWs.send(
    JSON.stringify({
      type: 'host_hello',
      protocol: PROTOCOL_VERSION,
      hostId: 'host-p2p',
      token: 'host-p2p-secret-token-123456',
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.binaryFrameV2, CAPABILITY.p2pWebrtc],
    }),
  );
  const hostReady = await nextJson(hostWs, (m) => m.type === 'host_ready');
  assert.ok(hostReady.capabilities.includes(CAPABILITY.p2pWebrtc));
  assert.deepEqual(hostReady.iceServers, [
    { urls: 'stun:relay.example.test:34789' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ]);

  const pair = await postJson(`${baseHttp}/api/pair/start`, {
    'X-Herdr-Host-Id': 'host-p2p',
    'X-Herdr-Host-Token': 'host-p2p-secret-token-123456',
  });

  const clientWs = await openWebSocket(`${baseWs}/ws/client`);
  t.onTestFinished(() => clientWs.close());
  const hostSessionStartPromise = nextJson(hostWs, (m) => m.type === 'session_start');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode: pair.code,
      clientId: 'browser-1',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebrtc],
    }),
  );

  const ready = await nextJson(clientWs, (m) => m.type === 'ready');
  const sessionStart = await hostSessionStartPromise;
  assert.equal(ready.relayMode, 'remote');
  assert.equal(ready.p2p?.enabled, true);
  assert.equal(sessionStart.p2pPending, true);
  assert.equal(sessionStart.p2pSessionId, ready.p2p.sessionId);

  // Forward offer Browser -> Relay -> Host
  const hostOfferPromise = nextJson(hostWs, (m) => m.type === 'p2p_signal');
  clientWs.send(
    JSON.stringify({
      type: 'p2p_signal',
      sessionId: ready.p2p.sessionId,
      signal: { kind: 'offer', sdp: 'v=0\r\no=browser' },
    }),
  );
  const hostOffer = await hostOfferPromise;
  assert.equal(hostOffer.streamId, sessionStart.streamId);
  assert.equal(hostOffer.signal.sdp, 'v=0\r\no=browser');

  // Forward answer & cutover Host -> Relay -> Browser
  const clientAnswerPromise = nextJson(clientWs, (m) => m.type === 'p2p_signal');
  hostWs.send(
    JSON.stringify({
      type: 'p2p_signal',
      clientId: sessionStart.streamId,
      sessionId: ready.p2p.sessionId,
      signal: { kind: 'answer', sdp: 'v=0\r\no=host' },
    }),
  );
  const clientAnswer = await clientAnswerPromise;
  assert.equal(clientAnswer.signal.sdp, 'v=0\r\no=host');

  // Report direct transport -> visible in /api/admin/status
  const hostTransportPromise = nextJson(hostWs, (m) => m.type === 'p2p_transport');
  clientWs.send(
    JSON.stringify({
      type: 'p2p_transport',
      sessionId: ready.p2p.sessionId,
      mode: 'direct',
      candidateType: 'srflx',
      protocol: 'udp',
      ipVersion: 'ipv6',
    }),
  );
  const hostTransport = await hostTransportPromise;
  assert.equal(hostTransport.mode, 'direct');

  const statusRes = await fetch(`${baseHttp}/api/admin/status`, {
    headers: { 'X-Relay-Admin-Token': 'admin-secret' },
  });
  const adminStatus = await statusRes.json();
  assert.equal(adminStatus.clients[0].transportMode, 'direct');
  assert.equal(adminStatus.clients[0].p2pCandidateType, 'srflx');
  assert.equal(adminStatus.clients[0].p2pProtocol, 'udp');
  assert.equal(adminStatus.clients[0].p2pIpVersion, 'ipv6');
});

test('local relay disables P2P by default and reports local transport mode', async (t) => {
  const dir = relayTempDir(t);
  const config = relayConfig();
  config.relay.mode = 'local';
  const relay = new RelayServer(config, { stateFile: path.join(dir, 'auth.json') });
  const address = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(() => relay.close());
  const baseHttp = `http://127.0.0.1:${address.port}`;
  const baseWs = `ws://127.0.0.1:${address.port}`;

  const hostWs = await openWebSocket(`${baseWs}/ws/host`);
  t.onTestFinished(() => hostWs.close());
  hostWs.send(
    JSON.stringify({
      type: 'host_hello',
      protocol: PROTOCOL_VERSION,
      hostId: 'host-local',
      token: 'host-local-secret-token-1234',
      capabilities: [CAPABILITY.p2pWebrtc],
    }),
  );
  await nextJson(hostWs, (m) => m.type === 'host_ready');

  const pair = await postJson(`${baseHttp}/api/pair/start`, {
    'X-Herdr-Host-Id': 'host-local',
    'X-Herdr-Host-Token': 'host-local-secret-token-1234',
  });
  const clientWs = await openWebSocket(`${baseWs}/ws/client`);
  t.onTestFinished(() => clientWs.close());
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode: pair.code,
      clientId: 'browser-local',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.p2pWebrtc],
    }),
  );
  const ready = await nextJson(clientWs, (m) => m.type === 'ready');
  assert.equal(ready.relayMode, 'local');
  assert.equal(ready.p2p, undefined);
});

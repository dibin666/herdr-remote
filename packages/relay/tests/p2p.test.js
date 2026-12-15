import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import {
  CAPABILITY,
  P2P_DIRECT_PATH,
  P2pStreamDecoder,
  PROTOCOL_VERSION,
  encodeP2pStreamBinary,
  encodeP2pStreamJson,
  isValidP2pCertHash,
  parseIceServers,
  sanitizeP2pEndpoints,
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

const VALID_CERT_HASH = crypto.createHash('sha256').update('test-cert').digest('base64');
const HOST_TOKEN = 'host-secret-token-123456';
const HOST_AUTH = { 'X-Herdr-Host-Id': 'host-wt-1', 'X-Herdr-Host-Token': HOST_TOKEN };

test('P2P length-prefixed stream framing round-trips split and coalesced binary/JSON frames', () => {
  const decoder = new P2pStreamDecoder();

  const small = new Uint8Array([0x1b, 0x5b, 0x33, 0x31, 0x6d, 0x41]);
  const smallFrame = encodeP2pStreamBinary(small);
  const big = crypto.randomBytes(64 * 1024 + 123);
  const bigFrame = encodeP2pStreamBinary(big);
  const jsonPayload = { type: 'paste_file_chunk', requestId: 'req1', data: 'a'.repeat(40_000) };
  const jsonFrame = encodeP2pStreamJson(jsonPayload);

  // Coalesce all three frames and feed them through awkward chunk boundaries.
  const combined = Buffer.concat([smallFrame, bigFrame, jsonFrame]);
  const decoded = [];
  for (let offset = 0; offset < combined.length; ) {
    const step = offset % 7 === 0 ? 3 : 4097;
    decoded.push(...decoder.push(combined.subarray(offset, offset + step)));
    offset += step;
  }

  assert.equal(decoded.length, 3);
  assert.equal(decoded[0].kind, 'binary');
  assert.deepEqual(Array.from(decoded[0].data), Array.from(small));
  assert.equal(decoded[1].kind, 'binary');
  assert.deepEqual(Buffer.from(decoded[1].data), big);
  assert.equal(decoded[2].kind, 'json');
  assert.deepEqual(JSON.parse(decoded[2].text), jsonPayload);
});

test('P2P protocol sanitizers validate STUN lists, cert hashes and direct endpoints', () => {
  assert.deepEqual(parseIceServers('stun:a.example:3478, bad://x, stun:b.example:3478'), [
    { urls: 'stun:a.example:3478' },
    { urls: 'stun:b.example:3478' },
  ]);
  assert.deepEqual(parseIceServers(''), []);
  assert.equal(isValidP2pCertHash(VALID_CERT_HASH), true);
  assert.equal(isValidP2pCertHash('not-a-sha256'), false);

  const sanitized = sanitizeP2pEndpoints([
    { url: `https://192.168.1.10:48787${P2P_DIRECT_PATH}`, scope: 'lan', ipVersion: 'ipv4' },
    { url: `https://192.168.1.10:48787${P2P_DIRECT_PATH}`, scope: 'lan', ipVersion: 'ipv4' },
    { url: `https://[2409:8a55::1]:48787${P2P_DIRECT_PATH}`, scope: 'ipv6', ipVersion: 'ipv6' },
    { url: 'http://insecure.example:48787/herdr', scope: 'lan', ipVersion: 'ipv4' },
    { url: 'https://bad-scope.example:48787/herdr', scope: 'bogus', ipVersion: 'ipv4' },
  ]);
  assert.equal(sanitized.length, 2);
  assert.equal(sanitized[0].scope, 'lan');
  assert.equal(sanitized[1].ipVersion, 'ipv6');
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

  const parsed = parseStunBindingRequest(req);
  assert.ok(parsed);
  assert.deepEqual(parsed, txId);

  const response = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('STUN timeout')), 2000);
    client.once('message', (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    client.send(req, addr.port, '127.0.0.1');
  });

  assert.equal(response.readUInt16BE(0), 0x0101);
  assert.equal(response.readUInt32BE(4), 0x2112a442);
  assert.deepEqual(response.subarray(8, 20), txId);
  const attrType = response.readUInt16BE(20);
  assert.equal(attrType, 0x0020);
  assert.equal(response.readUInt8(25), 0x01);
  const xPort = response.readUInt16BE(26) ^ 0x2112;
  assert.equal(xPort, localPort);
  const ip = [
    response[28] ^ 0x21,
    response[29] ^ 0x12,
    response[30] ^ 0xa4,
    response[31] ^ 0x42,
  ].join('.');
  assert.equal(ip, '127.0.0.1');

  const v6Resp = buildStunBindingResponse(txId, '2001:db8::1', 54321);
  assert.equal(v6Resp.readUInt16BE(20), 0x0020);
  assert.equal(v6Resp.readUInt8(25), 0x02);
  assert.equal(v6Resp.readUInt16BE(26) ^ 0x2112, 54321);
});

test('relay coordinates WebTransport direct endpoints, retry credentials, cutover and transport status', async (t) => {
  const dir = relayTempDir(t);
  const cfg = relayConfig();
  cfg.relay.mode = 'remote';
  cfg.relay.publicUrl = 'https://relay.example.com';
  cfg.relay.iceServers = [{ urls: 'stun:stun.example.com:3478' }];

  const relay = new RelayServer(cfg, { stateFile: path.join(dir, 'auth.json') });
  const addr = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(() => relay.close());

  const info = await getJson(`http://127.0.0.1:${addr.port}/api/info`);
  assert.equal(info.p2pEnabled, true);

  const hostWs = await openWebSocket(`ws://127.0.0.1:${addr.port}/ws/host`);
  t.onTestFinished(() => hostWs.close());
  const hostReadyP = nextJson(hostWs, (m) => m.type === 'host_ready');
  hostWs.send(
    JSON.stringify({
      type: 'host_hello',
      protocol: PROTOCOL_VERSION,
      hostId: 'host-wt-1',
      token: HOST_TOKEN,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebtransport],
    }),
  );
  const hostReady = await hostReadyP;
  assert.ok(hostReady.capabilities.includes(CAPABILITY.p2pWebtransport));
  assert.equal(hostReady.iceServers[0].urls, 'stun:stun.example.com:3478');

  // Host advertises its WebTransport certificate hash & endpoints.
  const endpoints = [
    { url: `https://192.168.1.20:48787${P2P_DIRECT_PATH}`, scope: 'lan', ipVersion: 'ipv4' },
    { url: `https://[2001:db8::2]:48787${P2P_DIRECT_PATH}`, scope: 'ipv6', ipVersion: 'ipv6' },
  ];
  hostWs.send(
    JSON.stringify({
      type: 'host_p2p_endpoints',
      certHash: VALID_CERT_HASH,
      endpoints,
    }),
  );

  const pair = await postJson(`http://127.0.0.1:${addr.port}/api/pair/start`, HOST_AUTH);
  assert.ok(pair.code);

  const clientWs = await openWebSocket(`ws://127.0.0.1:${addr.port}/ws/client`);
  t.onTestFinished(() => clientWs.close());
  const sessionStartP = nextJson(hostWs, (m) => m.type === 'session_start');
  const clientReadyP = nextJson(clientWs, (m) => m.type === 'ready');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode: pair.code,
      clientId: 'browser-wt-1',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebtransport],
    }),
  );

  const [sessionStart, clientReady] = await Promise.all([sessionStartP, clientReadyP]);
  assert.equal(clientReady.relayMode, 'remote');
  assert.equal(clientReady.p2p.enabled, true);
  assert.equal(clientReady.p2p.certHash, VALID_CERT_HASH);
  assert.deepEqual(clientReady.p2p.endpoints, endpoints);
  assert.equal(sessionStart.p2pPending, true);
  assert.equal(sessionStart.p2pSessionId, clientReady.p2p.sessionId);
  assert.equal(sessionStart.p2pToken, clientReady.p2p.token);

  // Client reports direct QUIC connection -> reflected in /api/status.
  const hostTransportP = nextJson(hostWs, (m) => m.type === 'p2p_transport');
  clientWs.send(
    JSON.stringify({
      type: 'p2p_transport',
      sessionId: clientReady.p2p.sessionId,
      mode: 'direct',
      endpointScope: 'ipv6',
      protocol: 'quic',
      ipVersion: 'ipv6',
    }),
  );
  const hostTransport = await hostTransportP;
  assert.equal(hostTransport.mode, 'direct');

  const statusResp = await fetch(`http://127.0.0.1:${addr.port}/api/status`, {
    headers: HOST_AUTH,
  });
  const status = await statusResp.json();
  assert.equal(status.clients[0].transportMode, 'direct');
  assert.equal(status.clients[0].p2pEndpointScope, 'ipv6');
  assert.equal(status.clients[0].p2pProtocol, 'quic');
  assert.equal(status.clients[0].p2pIpVersion, 'ipv6');

  // Client falls back to relay with a reason -> reflected in /api/status and host.
  const fallbackP = nextJson(hostWs, (m) => m.type === 'p2p_transport' && m.mode === 'relay');
  clientWs.send(
    JSON.stringify({
      type: 'p2p_transport',
      sessionId: clientReady.p2p.sessionId,
      mode: 'relay',
      reason: 'timeout',
    }),
  );
  const fallbackMsg = await fallbackP;
  assert.equal(fallbackMsg.reason, 'timeout');

  const statusAfter = await (
    await fetch(`http://127.0.0.1:${addr.port}/api/status`, {
      headers: HOST_AUTH,
    })
  ).json();
  assert.equal(statusAfter.clients[0].transportMode, 'relay');
  assert.equal(statusAfter.clients[0].p2pFallbackReason, 'timeout');

  // Client requests a fresh retry -> relay mints new token for both host and browser.
  const prepareP = nextJson(hostWs, (m) => m.type === 'p2p_prepare');
  const retryReadyP = nextJson(clientWs, (m) => m.type === 'p2p_retry_ready');
  clientWs.send(JSON.stringify({ type: 'p2p_retry' }));
  const [prepare, retryReady] = await Promise.all([prepareP, retryReadyP]);
  assert.equal(prepare.sessionId, retryReady.p2p.sessionId);
  assert.equal(prepare.token, retryReady.p2p.token);
  assert.notEqual(prepare.sessionId, clientReady.p2p.sessionId);

  // Host sends ordered cutover marker -> forwarded to client.
  const cutoverP = nextJson(clientWs, (m) => m.type === 'p2p_cutover');
  hostWs.send(
    JSON.stringify({
      type: 'p2p_cutover',
      clientId: sessionStart.streamId,
      streamId: sessionStart.streamId,
      sessionId: prepare.sessionId,
    }),
  );
  const cutover = await cutoverP;
  assert.equal(cutover.sessionId, prepare.sessionId);
});

test('local relay mode disables direct WebTransport and reports transportMode=local', async (t) => {
  const dir = relayTempDir(t);
  const cfg = relayConfig();
  cfg.relay.mode = 'local';

  const relay = new RelayServer(cfg, { stateFile: path.join(dir, 'auth.json') });
  const addr = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(() => relay.close());

  const info = await getJson(`http://127.0.0.1:${addr.port}/api/info`);
  assert.equal(info.p2pEnabled, false);

  const hostWs = await openWebSocket(`ws://127.0.0.1:${addr.port}/ws/host`);
  t.onTestFinished(() => hostWs.close());
  const hostReadyP = nextJson(hostWs, (m) => m.type === 'host_ready');
  hostWs.send(
    JSON.stringify({
      type: 'host_hello',
      protocol: PROTOCOL_VERSION,
      hostId: 'host-local',
      token: HOST_TOKEN,
      capabilities: [CAPABILITY.p2pWebtransport],
    }),
  );
  const hostReady = await hostReadyP;
  assert.ok(!hostReady.capabilities.includes(CAPABILITY.p2pWebtransport));

  const pair = await postJson(`http://127.0.0.1:${addr.port}/api/pair/start`, {
    'X-Herdr-Host-Id': 'host-local',
    'X-Herdr-Host-Token': HOST_TOKEN,
  });
  const clientWs = await openWebSocket(`ws://127.0.0.1:${addr.port}/ws/client`);
  t.onTestFinished(() => clientWs.close());
  const readyP = nextJson(clientWs, (m) => m.type === 'ready');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode: pair.code,
      clientId: 'browser-local',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.p2pWebtransport],
    }),
  );
  const ready = await readyP;
  assert.equal(ready.relayMode, 'local');
  assert.equal(ready.p2p, undefined);
});

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { test } from 'vitest';
import { WebTransport } from '@fails-components/webtransport';
import {
  CAPABILITY,
  P2P_DIRECT_PATH,
  P2pStreamDecoder,
  PROTOCOL_VERSION,
  encodeP2pStreamBinary,
  encodeP2pStreamJson,
} from 'herdr-remote-relay/protocol';
import { RelayServer } from 'herdr-remote-relay';
import { HostConnector } from '../dist/connector/host-connector.js';
import { generateWebTransportCert } from '../dist/connector/p2p-cert.js';
import { parseCustomDirectUrls } from '../dist/connector/p2p-discovery.js';
import { nextJson, openWebSocket, postJson, relayConfig } from '../../relay/tests/helpers.js';
import { isolateState, tempDir } from './helpers.js';

class FakePty {
  static instances = [];
  static DEFAULT_COLS = 80;
  static DEFAULT_ROWS = 24;
  static clampDimension(value, fallback) {
    return Number.isInteger(value) ? value : fallback;
  }

  constructor(options) {
    this.command = options.command;
    this.cwd = options.cwd;
    this.written = [];
    this.resizes = [];
    this.killed = false;
    this.terminal = { pid: 4242 };
    FakePty.instances.push(this);
  }

  start({ onData, onExit }) {
    this.onData = onData;
    this.onExit = onExit;
  }

  emitOutput(textOrBuf) {
    this.onData?.(textOrBuf);
  }

  write(data) {
    this.written.push(Buffer.from(data));
  }

  resize(cols, rows) {
    this.resizes.push({ cols, rows });
  }

  kill() {
    this.killed = true;
  }
}

async function waitFor(predicate, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for condition');
}

async function setupHarness(t) {
  isolateState(t);
  FakePty.instances = [];
  const dir = tempDir(t);
  const socketPath = path.join(dir, 'herdr.sock');
  const openSockets = new Set();
  const fakeSocket = net.createServer((sock) => {
    openSockets.add(sock);
    sock.on('close', () => openSockets.delete(sock));
  });
  await new Promise((resolve) => fakeSocket.listen(socketPath, resolve));
  t.onTestFinished(() => {
    for (const sock of openSockets) sock.destroy();
    return new Promise((resolve) => fakeSocket.close(() => resolve()));
  });

  const cfg = relayConfig();
  cfg.relay.mode = 'remote';
  cfg.relay.iceServers = [];
  const relay = new RelayServer(cfg, { stateFile: path.join(dir, 'relay-auth.json') });
  const address = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(() => relay.close());

  const connector = new HostConnector({
    relayUrl: `ws://127.0.0.1:${address.port}/ws/host`,
    hostId: 'host-wt',
    hostToken: 'host-secret-token',
    socketPath,
    herdrCommand: process.execPath,
    PtySession: FakePty,
    probeHerdr: async () => ({ state: 'running' }),
    terminalPalette: null,
    terminalFont: null,
    lockPath: path.join(dir, 'host.lock'),
    p2p: {
      disableDiscovery: true,
      customDirectUrls: '127.0.0.1',
    },
    onFatal: () => {},
  });
  connector.start();
  t.onTestFinished(() => connector.stop());

  await waitFor(() => {
    const host = relay.hosts.get('host-wt');
    return Boolean(host?.p2pCertHash && host?.p2pEndpoints?.length);
  });

  const pair = await postJson(`http://127.0.0.1:${address.port}/api/pair/start`, {
    'X-Herdr-Host-Id': 'host-wt',
    'X-Herdr-Host-Token': 'host-secret-token',
  });
  assert.ok(pair.code);
  return { relay, address, connector, pairCode: pair.code };
}

async function openDirectStream(t, url, certHashBase64) {
  const wt = new WebTransport(url, {
    serverCertificateHashes: [
      { algorithm: 'sha-256', value: Buffer.from(certHashBase64, 'base64') },
    ],
  });
  t.onTestFinished(() => {
    try {
      wt.close();
    } catch {
      // Transport already closed.
    }
  });
  await wt.ready;
  const bidi = await wt.createBidirectionalStream();
  const writer = bidi.writable.getWriter();
  const reader = bidi.readable.getReader();
  const decoder = new P2pStreamDecoder();
  const receivedBinary = [];
  const receivedJson = [];
  let closed = false;

  void (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const frame of decoder.push(value)) {
          if (frame.kind === 'binary') receivedBinary.push(Buffer.from(frame.data));
          else receivedJson.push(JSON.parse(frame.text));
        }
      }
    } catch {
      // Stream closed.
    } finally {
      closed = true;
    }
  })();

  return {
    wt,
    writer,
    receivedBinary,
    receivedJson,
    isClosed: () => closed,
    sendJson: (obj) => writer.write(encodeP2pStreamJson(obj)),
    sendBinary: (buf) => writer.write(encodeP2pStreamBinary(buf)),
  };
}

test('generateWebTransportCert produces a valid <=14-day ECDSA X.509 v3 cert matching its SHA-256 hash', () => {
  const cert = generateWebTransportCert(10);
  const parsed = new crypto.X509Certificate(cert.certPem);
  const validityMs = new Date(parsed.validTo).getTime() - new Date(parsed.validFrom).getTime();
  assert.ok(validityMs > 0 && validityMs <= 14 * 86_400_000);
  const expectedHash = crypto.createHash('sha256').update(parsed.raw).digest('base64');
  assert.equal(cert.hashBase64, expectedHash);
  assert.equal(parsed.checkPrivateKey(crypto.createPrivateKey(cert.privPem)), true);

  const custom = parseCustomDirectUrls('127.0.0.1, https://[2001:db8::1]:49000', 48787);
  assert.equal(custom[0].url, `https://127.0.0.1:48787${P2P_DIRECT_PATH}`);
  assert.equal(custom[1].url, `https://[2001:db8::1]:49000${P2P_DIRECT_PATH}`);
  assert.equal(custom[1].ipVersion, 'ipv6');
});

test('real WebTransport QUIC connects directly with zero relayed bytes and handles large binary + JSON I/O', async (t) => {
  const { relay, address, pairCode } = await setupHarness(t);

  const clientWs = await openWebSocket(`ws://127.0.0.1:${address.port}/ws/client`);
  t.onTestFinished(() => clientWs.close());
  const relayedBinary = [];
  clientWs.on('message', (data, isBinary) => {
    if (isBinary) relayedBinary.push(Buffer.from(data));
  });

  const readyP = nextJson(clientWs, (m) => m.type === 'ready');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode,
      clientId: 'client-wt-e2e',
      cols: 100,
      rows: 30,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebtransport],
    }),
  );
  const ready = await readyP;
  assert.equal(ready.p2p?.enabled, true);
  const { sessionId, token, certHash, endpoints } = ready.p2p;
  const loopbackEndpoint = endpoints.find((e) => e.url.includes('127.0.0.1'));
  assert.ok(loopbackEndpoint);

  await waitFor(() => FakePty.instances.length === 1);
  const pty = FakePty.instances[0];

  // Emit initial PTY output while direct QUIC is still connecting -> held, not relayed.
  pty.emitOutput(Buffer.from('BOOT-PROMPT$ '));

  const direct = await openDirectStream(t, loopbackEndpoint.url, certHash);
  await direct.sendJson({ type: 'p2p_hello', sessionId, token });

  await waitFor(() => direct.receivedJson.some((m) => m.type === 'p2p_ready'));
  await waitFor(() => Buffer.concat(direct.receivedBinary).toString('utf8') === 'BOOT-PROMPT$ ');

  // Zero terminal bytes traversed the relay WebSocket!
  assert.equal(relayedBinary.length, 0);

  // Large binary output (120 KiB) flows over direct QUIC stream.
  const largePayload = crypto.randomBytes(120 * 1024);
  pty.emitOutput(largePayload);
  await waitFor(() => Buffer.concat(direct.receivedBinary).length >= 13 + largePayload.length);
  const fullReceived = Buffer.concat(direct.receivedBinary);
  assert.deepEqual(fullReceived.subarray(13), largePayload);
  assert.equal(relayedBinary.length, 0);

  // Direct keyboard input and JSON resize/ping flow straight to the host.
  await direct.sendBinary(Buffer.from('ls -la\r'));
  await direct.sendJson({ type: 'resize', cols: 120, rows: 40 });
  await direct.sendJson({ type: 'ping' });

  await waitFor(() => Buffer.concat(pty.written).toString('utf8') === 'ls -la\r');
  await waitFor(() => pty.resizes.some((r) => r.cols === 120 && r.rows === 40));
  await waitFor(() => direct.receivedJson.some((m) => m.type === 'pong'));

  // Closing the QUIC transport cleanly falls back to relay for subsequent PTY output.
  direct.wt.close();
  await waitFor(() => {
    pty.emitOutput(Buffer.from('AFTER-DROP'));
    return Buffer.concat(relayedBinary).toString('utf8').includes('AFTER-DROP');
  });
  assert.equal(relay.hosts.size, 1);
});

test('late WebTransport direct connect triggers ordered p2p_cutover without losing relayed bytes and rejects bad tokens', async (t) => {
  const { address, pairCode } = await setupHarness(t);

  const clientWs = await openWebSocket(`ws://127.0.0.1:${address.port}/ws/client`);
  t.onTestFinished(() => clientWs.close());
  const relayedBinary = [];
  clientWs.on('message', (data, isBinary) => {
    if (isBinary) relayedBinary.push(Buffer.from(data));
  });

  const readyP = nextJson(clientWs, (m) => m.type === 'ready');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode,
      clientId: 'client-wt-cutover',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebtransport],
    }),
  );
  const ready = await readyP;
  const { sessionId, certHash, endpoints } = ready.p2p;
  const loopbackUrl = endpoints.find((e) => e.url.includes('127.0.0.1')).url;

  await waitFor(() => FakePty.instances.length === 1);
  const pty = FakePty.instances[0];

  // 1. Priority window times out -> relay carries output while pending token stays valid.
  clientWs.send(
    JSON.stringify({
      type: 'p2p_transport',
      sessionId,
      mode: 'relay',
      reason: 'priority_timeout',
    }),
  );
  await new Promise((r) => setTimeout(r, 40));
  pty.emitOutput(Buffer.from('VIA-RELAY-1'));
  await waitFor(() => Buffer.concat(relayedBinary).toString('utf8') === 'VIA-RELAY-1');

  // 2. Bogus token on a rogue QUIC connection is rejected and closed.
  const bad = await openDirectStream(t, loopbackUrl, certHash);
  await bad.sendJson({ type: 'p2p_hello', sessionId, token: 'wrong-token-0123456789' });
  await waitFor(() => bad.isClosed());

  // 3. Request fresh retry token & connect -> triggers ordered p2p_cutover barrier.
  const retryP = nextJson(clientWs, (m) => m.type === 'p2p_retry_ready');
  clientWs.send(JSON.stringify({ type: 'p2p_retry' }));
  const retry = await retryP;

  const cutoverP = nextJson(clientWs, (m) => m.type === 'p2p_cutover');
  const direct = await openDirectStream(t, loopbackUrl, certHash);
  await direct.sendJson({
    type: 'p2p_hello',
    sessionId: retry.p2p.sessionId,
    token: retry.p2p.token,
  });

  const cutover = await cutoverP;
  assert.equal(cutover.sessionId, retry.p2p.sessionId);

  // Output emitted during cutover is held and flushed onto the direct QUIC stream after ack.
  pty.emitOutput(Buffer.from('VIA-DIRECT-2'));
  await direct.sendJson({ type: 'p2p_cutover_ack', sessionId: retry.p2p.sessionId });

  await waitFor(() => Buffer.concat(direct.receivedBinary).toString('utf8') === 'VIA-DIRECT-2');
  assert.equal(Buffer.concat(relayedBinary).toString('utf8'), 'VIA-RELAY-1');
});

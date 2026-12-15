import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { test } from 'vitest';
import {
  CAPABILITY,
  P2P_CHANNEL_LABEL,
  P2pFrameAssembler,
  PROTOCOL_VERSION,
  encodeP2pBinary,
  encodeP2pJson,
} from 'herdr-remote-relay/protocol';
import { RelayServer } from 'herdr-remote-relay';
import ndc from 'node-datachannel';
import { HostConnector } from '../dist/connector/host-connector.js';
import { toNativeIceServers } from '../dist/connector/p2p-loader.js';
import { nextJson, openWebSocket, postJson, relayConfig } from '../../relay/tests/helpers.js';
import { isolateState, tempDir } from './helpers.js';

ndc.initLogger('Error', () => {});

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
    hostId: 'host-webrtc',
    hostToken: 'host-secret-token',
    socketPath,
    herdrCommand: process.execPath,
    PtySession: FakePty,
    probeHerdr: async () => ({ state: 'running' }),
    terminalPalette: null,
    terminalFont: null,
    lockPath: path.join(dir, 'host.lock'),
    onFatal: () => {},
  });
  connector.start();
  t.onTestFinished(() => connector.stop());

  // Wait until host is registered on relay
  const baseHttp = `http://127.0.0.1:${address.port}`;
  let pair = null;
  for (let i = 0; i < 40 && !pair; i += 1) {
    try {
      pair = await postJson(`${baseHttp}/api/pair/start`, {
        'X-Herdr-Host-Id': 'host-webrtc',
        'X-Herdr-Host-Token': 'host-secret-token',
      });
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  assert.ok(pair?.code, 'host connector registered on relay');

  const clientWs = await openWebSocket(`ws://127.0.0.1:${address.port}/ws/client`);
  t.onTestFinished(() => clientWs.close());

  return { relay, connector, clientWs, pair };
}

function sendDcPackets(dc, packets) {
  for (const packet of packets) assert.equal(dc.sendMessageBinary(packet), true);
}

test('toNativeIceServers converts STUN, TURN UDP/TCP, and TURNS TLS URLs', () => {
  const native = toNativeIceServers([
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'turn:turn.example.com:3478?transport=tcp', username: 'u', credential: 'p' },
    { urls: 'turns:[2001:db8::1]:5349', username: 'u6', credential: 'p6' },
  ]);
  assert.deepEqual(native, [
    'stun:stun.cloudflare.com:3478',
    {
      hostname: 'turn.example.com',
      port: 3478,
      username: 'u',
      password: 'p',
      relayType: 'TurnTcp',
    },
    {
      hostname: '2001:db8::1',
      port: 5349,
      username: 'u6',
      password: 'p6',
      relayType: 'TurnTls',
    },
  ]);
});

test('real WebRTC P2P connects directly with zero relayed bytes and handles large chunked I/O', async (t) => {
  const { clientWs, pair } = await setupHarness(t);

  const relayedBinaryFrames = [];
  clientWs.on('message', (data, isBinary) => {
    if (isBinary) relayedBinaryFrames.push(Buffer.from(data));
  });

  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode: pair.code,
      clientId: 'client-p2p-1',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebrtc],
    }),
  );
  const ready = await nextJson(clientWs, (m) => m.type === 'ready');
  await nextJson(clientWs, (m) => m.type === 'session_ready');
  assert.equal(ready.p2p?.enabled, true);

  // Emit early PTY output while still in p2p_pending: must NOT cross the relay.
  const pty = FakePty.instances[0];
  assert.ok(pty);
  pty.emitOutput('early-banner-');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(relayedBinaryFrames.length, 0);

  // Establish a real WebRTC DataChannel from the client side via relay signaling.
  const sessionId = ready.p2p.sessionId;
  const pc = new ndc.PeerConnection('browser-sim', { iceServers: [], enableIceTcp: true });
  t.onTestFinished(() => pc.close());

  pc.onLocalDescription((sdp, type) => {
    clientWs.send(JSON.stringify({ type: 'p2p_signal', sessionId, signal: { kind: type, sdp } }));
  });
  pc.onLocalCandidate((candidate, mid) => {
    if (candidate) {
      clientWs.send(
        JSON.stringify({
          type: 'p2p_signal',
          sessionId,
          signal: { kind: 'candidate', candidate, mid: mid || '0' },
        }),
      );
    }
  });
  clientWs.on('message', (raw, isBinary) => {
    if (isBinary) return;
    const msg = JSON.parse(raw.toString());
    if (msg.type !== 'p2p_signal' || msg.sessionId !== sessionId) return;
    if (msg.signal.kind === 'answer') pc.setRemoteDescription(msg.signal.sdp, 'answer');
    else if (msg.signal.kind === 'candidate')
      pc.addRemoteCandidate(msg.signal.candidate, msg.signal.mid);
  });

  const assembler = new P2pFrameAssembler();
  const dcBinary = [];
  const dcJson = [];
  let resolveReady;
  const dcReadyPromise = new Promise((resolve) => {
    resolveReady = resolve;
  });

  const dc = pc.createDataChannel(P2P_CHANNEL_LABEL);
  dc.onOpen(() => {
    sendDcPackets(dc, encodeP2pJson({ type: 'p2p_hello', sessionId }));
  });
  dc.onMessage((raw) => {
    const decoded = assembler.push(Buffer.isBuffer(raw) ? raw : new Uint8Array(raw));
    if (!decoded) return;
    if (decoded.kind === 'binary') {
      dcBinary.push(Buffer.from(decoded.data));
      return;
    }
    const msg = JSON.parse(decoded.text);
    dcJson.push(msg);
    if (msg.type === 'p2p_ready') resolveReady();
  });

  await dcReadyPromise;
  // Early output was flushed straight over DataChannel, never over Relay WS.
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(relayedBinaryFrames.length, 0);
  assert.equal(Buffer.concat(dcBinary).toString('utf8'), 'early-banner-');

  // Keyboard input, resize, and ping/pong travel directly over DataChannel.
  sendDcPackets(dc, encodeP2pBinary(Buffer.from('echo hi\n')));
  sendDcPackets(dc, encodeP2pJson({ type: 'resize', cols: 111, rows: 33 }));
  sendDcPackets(dc, encodeP2pJson({ type: 'ping' }));

  // Large (>40 KiB) PTY output crosses the 16 KiB SCTP chunker intact.
  const largePayload = crypto.randomBytes(42_000);
  pty.emitOutput(largePayload);

  for (let i = 0; i < 40; i += 1) {
    if (
      Buffer.concat(dcBinary).length >= 'early-banner-'.length + largePayload.length &&
      dcJson.some((m) => m.type === 'pong') &&
      pty.written.length > 0 &&
      pty.resizes.length > 0
    ) {
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }

  assert.equal(relayedBinaryFrames.length, 0, 'zero terminal bytes should be relayed');
  assert.equal(Buffer.concat(pty.written).toString('utf8'), 'echo hi\n');
  assert.deepEqual(pty.resizes.at(-1), { cols: 111, rows: 33 });
  assert.ok(dcJson.some((m) => m.type === 'pong'));
  assert.deepEqual(Buffer.concat(dcBinary).subarray('early-banner-'.length), largePayload);
});

test('timeout falls back to relay, late P2P cuts over losslessly, and DC drop returns to relay', async (t) => {
  const { clientWs, pair } = await setupHarness(t);

  const relayedChunks = [];
  clientWs.on('message', (data, isBinary) => {
    if (isBinary) relayedChunks.push(Buffer.from(data));
  });

  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode: pair.code,
      clientId: 'client-p2p-2',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebrtc],
    }),
  );
  const ready = await nextJson(clientWs, (m) => m.type === 'ready');
  await nextJson(clientWs, (m) => m.type === 'session_ready');
  const pty = FakePty.instances[0];
  pty.emitOutput('chunk-1-');

  // 1. Simulate P2P priority timeout fallback -> early output flushes on Relay WS.
  const sessionId = ready.p2p.sessionId;
  clientWs.send(
    JSON.stringify({ type: 'p2p_transport', sessionId, mode: 'relay', reason: 'timeout' }),
  );
  for (let i = 0; i < 40 && Buffer.concat(relayedChunks).toString() !== 'chunk-1-'; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(Buffer.concat(relayedChunks).toString(), 'chunk-1-');

  // 2. Late WebRTC DataChannel connects -> triggers ordered p2p_cutover barrier.
  const pc = new ndc.PeerConnection('browser-late', { iceServers: [], enableIceTcp: true });
  t.onTestFinished(() => pc.close());
  pc.onLocalDescription((sdp, type) => {
    clientWs.send(JSON.stringify({ type: 'p2p_signal', sessionId, signal: { kind: type, sdp } }));
  });
  pc.onLocalCandidate((candidate, mid) => {
    if (candidate) {
      clientWs.send(
        JSON.stringify({
          type: 'p2p_signal',
          sessionId,
          signal: { kind: 'candidate', candidate, mid: mid || '0' },
        }),
      );
    }
  });

  const dcChunks = [];
  const assembler = new P2pFrameAssembler();
  const dc = pc.createDataChannel(P2P_CHANNEL_LABEL);
  const cutoverSeen = nextJson(
    clientWs,
    (m) => m.type === 'p2p_cutover' && m.sessionId === sessionId,
  );
  clientWs.on('message', (raw, isBinary) => {
    if (isBinary) return;
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'p2p_signal' && msg.sessionId === sessionId) {
      if (msg.signal.kind === 'answer') pc.setRemoteDescription(msg.signal.sdp, 'answer');
      else if (msg.signal.kind === 'candidate')
        pc.addRemoteCandidate(msg.signal.candidate, msg.signal.mid);
    }
  });
  dc.onOpen(() => {
    sendDcPackets(dc, encodeP2pJson({ type: 'p2p_hello', sessionId }));
  });
  dc.onMessage((raw) => {
    const decoded = assembler.push(Buffer.isBuffer(raw) ? raw : new Uint8Array(raw));
    if (decoded?.kind === 'binary') dcChunks.push(Buffer.from(decoded.data));
  });

  await cutoverSeen;
  // Emit data while host is waiting for cutover ack; it must land on DataChannel, never Relay.
  pty.emitOutput('chunk-2-');
  sendDcPackets(dc, encodeP2pJson({ type: 'p2p_cutover_ack', sessionId }));
  for (let i = 0; i < 40 && Buffer.concat(dcChunks).toString() !== 'chunk-2-'; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(Buffer.concat(dcChunks).toString(), 'chunk-2-');
  assert.equal(Buffer.concat(relayedChunks).toString(), 'chunk-1-');

  // 3. DataChannel closes mid-session -> seamlessly returns to Relay WS without killing PTY.
  dc.close();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(pty.killed, false);
  pty.emitOutput('chunk-3');
  for (let i = 0; i < 40 && !Buffer.concat(relayedChunks).toString().includes('chunk-3'); i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(Buffer.concat(relayedChunks).toString(), 'chunk-1-chunk-3');
});

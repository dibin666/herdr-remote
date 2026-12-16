import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { test } from 'vitest';
import { RTCPeerConnection } from 'werift';
import {
  CAPABILITY,
  FS_DOWNLOAD_CHUNK_BYTES,
  P2P_DC_BUFFERED_HIGH_BYTES,
  P2P_DC_BUFFERED_LOW_BYTES,
  P2P_DC_CHUNK_BYTES,
  P2P_DC_LABEL,
  P2P_MAX_MESSAGE_BYTES,
  PASTE_CHUNK_BYTES,
  PASTE_FILE_MIME,
  P2pFrameDecoder,
  PROTOCOL_VERSION,
  chunkP2pFrame,
  encodeP2pBinary,
  encodeP2pBinaryChunk,
  encodeP2pCompressedBinary,
  encodeP2pCompressedJson,
  encodeP2pJson,
} from 'herdr-remote-relay/protocol';
import { RelayServer } from 'herdr-remote-relay';
import { HostConnector } from '../src/connector/host-connector.js';
import { P2pPeers } from '../src/connector/p2p-peers.js';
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

async function waitFor(predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for condition');
}

async function setupHarness(t, p2pOverrides = {}) {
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
  const relay = new RelayServer(cfg, {
    stateFile: path.join(dir, 'relay-auth.json'),
    allowPrivateP2pProbeForTest: true,
  });
  const address = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(() => relay.close());

  const connector = new HostConnector({
    relayUrl: `ws://127.0.0.1:${address.port}/ws/host`,
    hostId: 'host-webrtc',
    hostToken: 'host-secret-token',
    socketPath,
    cwd: dir,
    downloadsDir: path.join(dir, 'downloads'),
    herdrCommand: process.execPath,
    PtySession: FakePty,
    probeHerdr: async () => ({ state: 'running' }),
    requestHerdr: async () => ({ pane: { foreground_cwd: dir, cwd: dir } }),
    terminalPalette: null,
    terminalFont: null,
    lockPath: path.join(dir, 'host.lock'),
    p2p: {
      disableDiscovery: true,
      allowLoopbackForTest: true,
      webrtcOptions: { iceInterfaceAddresses: { udp4: '127.0.0.1' } },
      ...p2pOverrides,
    },
    onFatal: () => {},
  });
  connector.start();
  t.onTestFinished(() => connector.stop());

  await waitFor(() => Boolean(relay.hosts.get('host-webrtc')?.p2pStatus?.ready));

  const pair = await postJson(`http://127.0.0.1:${address.port}/api/pair/start`, {
    'X-Herdr-Host-Id': 'host-webrtc',
    'X-Herdr-Host-Token': 'host-secret-token',
  });
  assert.ok(pair.code);
  return { relay, address, connector, pairCode: pair.code, dir };
}

/**
 * Browser-side real `werift` offerer matching `packages/relay/web`'s signaling
 * and 16 KiB chunked DataChannel framing contract.
 */
async function createBrowserWebRtcPeer(t, clientWs, bootstrap, { candidateFilter } = {}) {
  const pc = new RTCPeerConnection({
    iceServers: [],
    iceUseDefaultStunServer: false,
    iceGatheringCompletion: 'standard',
    iceUseTcp: true,
    iceTcpPassive: true,
    iceInterfaceAddresses: { udp4: '127.0.0.1' },
  });
  t.onTestFinished(() => pc.close().catch(() => {}));

  const dc = pc.createDataChannel(P2P_DC_LABEL, { ordered: true });
  dc.bufferedAmountLowThreshold = P2P_DC_BUFFERED_LOW_BYTES;

  const decoder = new P2pFrameDecoder();
  const receivedBinary = [];
  const receivedJson = [];
  const receivedBinaryChunks = [];
  const receivedRawFrames = [];
  const queuedChunks = [];
  let queueHead = 0;
  let remoteDescSet = false;
  let closed = false;
  const earlyRemote = [];

  const sendSignal = (signal) => {
    clientWs.send(
      JSON.stringify({
        type: 'p2p_signal',
        sessionId: bootstrap.sessionId,
        attemptId: bootstrap.attemptId,
        signal,
      }),
    );
  };

  const drain = () => {
    while (queueHead < queuedChunks.length && dc.bufferedAmount < P2P_DC_BUFFERED_HIGH_BYTES) {
      const chunk = queuedChunks[queueHead++];
      dc.send(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    }
    if (queueHead >= queuedChunks.length) {
      queuedChunks.length = 0;
      queueHead = 0;
    }
  };
  dc.onbufferedamountlow = drain;

  const sendFrame = (frame) => {
    for (const chunk of chunkP2pFrame(frame, P2P_DC_CHUNK_BYTES)) {
      queuedChunks.push(chunk);
    }
    drain();
  };

  const openPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DataChannel open timeout')), 8_000);
    dc.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
  });

  dc.onmessage = (event) => {
    const raw = event.data;
    const bytes = Buffer.isBuffer(raw)
      ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
      : new Uint8Array(raw);
    for (const frame of decoder.push(bytes)) {
      receivedRawFrames.push(frame);
      if (frame.kind === 'binary') {
        receivedBinary.push(Buffer.from(frame.data));
      } else if (frame.kind === 'binary_deflate') {
        receivedBinary.push(
          zlib.inflateRawSync(frame.data, { maxOutputLength: P2P_MAX_MESSAGE_BYTES }),
        );
      } else if (frame.kind === 'json_deflate') {
        const text = zlib
          .inflateRawSync(frame.data, { maxOutputLength: P2P_MAX_MESSAGE_BYTES })
          .toString('utf8');
        receivedJson.push(JSON.parse(text));
      } else if (frame.kind === 'binary_chunk') {
        receivedBinaryChunks.push({ meta: frame.meta, data: Buffer.from(frame.data) });
      } else {
        receivedJson.push(JSON.parse(frame.text));
      }
    }
  };
  dc.onclose = () => {
    closed = true;
  };

  pc.onicecandidate = (event) => {
    if (!event.candidate?.candidate) {
      sendSignal({ kind: 'end_of_candidates' });
      return;
    }
    if (candidateFilter && !candidateFilter(event.candidate.candidate)) return;
    sendSignal({
      kind: 'candidate',
      candidate: event.candidate.candidate,
      sdpMid: event.candidate.sdpMid,
      sdpMLineIndex: event.candidate.sdpMLineIndex,
    });
  };

  const onWsMessage = (raw, isBinary) => {
    if (isBinary) return;
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    if (
      msg.type !== 'p2p_signal' ||
      msg.sessionId !== bootstrap.sessionId ||
      msg.attemptId !== bootstrap.attemptId
    ) {
      return;
    }
    const sig = msg.signal;
    if (sig.kind === 'answer') {
      void pc.setRemoteDescription({ type: 'answer', sdp: sig.sdp }).then(async () => {
        remoteDescSet = true;
        for (const item of earlyRemote.splice(0)) {
          await pc.addIceCandidate(item).catch(() => {});
        }
      });
    } else if (sig.kind === 'candidate') {
      if (candidateFilter && !candidateFilter(sig.candidate)) return;
      const init = {
        candidate: sig.candidate,
        sdpMid: sig.sdpMid,
        sdpMLineIndex: sig.sdpMLineIndex,
      };
      if (!remoteDescSet) earlyRemote.push(init);
      else void pc.addIceCandidate(init).catch(() => {});
    } else if (sig.kind === 'end_of_candidates') {
      if (!remoteDescSet) earlyRemote.push(null);
      else void pc.addIceCandidate(null).catch(() => {});
    }
  };
  clientWs.on('message', onWsMessage);
  t.onTestFinished(() => clientWs.off('message', onWsMessage));

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  sendSignal({ kind: 'offer', sdp: pc.localDescription?.sdp || offer.sdp });
  await openPromise;

  return {
    pc,
    dc,
    receivedBinary,
    receivedJson,
    receivedBinaryChunks,
    receivedRawFrames,
    isClosed: () => closed,
    sendRawFrame: (frame) => sendFrame(frame),
    sendJson: (obj) => sendFrame(encodeP2pJson(obj)),
    sendBinary: (buf) => sendFrame(encodeP2pBinary(buf)),
  };
}

test('WSS-first instant startup + real werift UDP DataChannel cutover + 2 MiB chunked transfer + fallback', async (t) => {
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
      clientId: 'client-webrtc-udp',
      cols: 100,
      rows: 30,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebrtc],
    }),
  );
  const ready = await readyP;
  assert.equal(ready.p2p?.enabled, true);
  assert.equal(ready.p2p?.relayFirst, true);

  await waitFor(() => FakePty.instances.length === 1);
  const pty = FakePty.instances[0];

  // WSS-first instant startup: PTY output streams immediately over WSS before WebRTC opens.
  pty.emitOutput(Buffer.from('BOOT-WSS-INSTANT$ '));
  await waitFor(() => Buffer.concat(relayedBinary).toString('utf8') === 'BOOT-WSS-INSTANT$ ');

  const peer = await createBrowserWebRtcPeer(t, clientWs, ready.p2p, {
    candidateFilter: (line) => /\sudp\s/i.test(line),
  });

  const cutoverP = nextJson(clientWs, (m) => m.type === 'p2p_cutover');
  peer.sendJson({
    type: 'p2p_hello',
    sessionId: ready.p2p.sessionId,
    attemptId: ready.p2p.attemptId,
    token: ready.p2p.token,
  });

  await waitFor(() => peer.receivedJson.some((m) => m.type === 'p2p_ready'));
  const cutover = await cutoverP;
  assert.equal(cutover.sessionId, ready.p2p.sessionId);
  assert.equal(cutover.attemptId, ready.p2p.attemptId);

  // Output emitted during cutover is held behind the barrier, then flushed first on DataChannel.
  pty.emitOutput(Buffer.from('CUTOVER-FIRST|'));
  peer.sendJson({
    type: 'p2p_cutover_ack',
    sessionId: ready.p2p.sessionId,
    attemptId: ready.p2p.attemptId,
  });
  await waitFor(() => Buffer.concat(peer.receivedBinary).toString('utf8') === 'CUTOVER-FIRST|');
  assert.equal(Buffer.concat(relayedBinary).toString('utf8'), 'BOOT-WSS-INSTANT$ ');

  // 2 MiB chunked transfer over real SCTP DataChannel verifies ordering & backpressure.
  const largePayload = crypto.randomBytes(2 * 1024 * 1024);
  pty.emitOutput(largePayload);
  const prefixLen = Buffer.byteLength('CUTOVER-FIRST|');
  await waitFor(
    () => Buffer.concat(peer.receivedBinary).length >= prefixLen + largePayload.length,
    15_000,
  );
  const receivedAll = Buffer.concat(peer.receivedBinary);
  assert.deepEqual(receivedAll.subarray(prefixLen), largePayload);
  assert.equal(Buffer.concat(relayedBinary).toString('utf8'), 'BOOT-WSS-INSTANT$ ');

  // Direct keyboard input and JSON resize/ping flow straight to host.
  peer.sendBinary(Buffer.from('ls -la\r'));
  peer.sendJson({ type: 'resize', cols: 120, rows: 40 });
  peer.sendJson({ type: 'ping' });
  await waitFor(() => Buffer.concat(pty.written).toString('utf8') === 'ls -la\r');
  await waitFor(() => pty.resizes.some((r) => r.cols === 120 && r.rows === 40));
  await waitFor(() => peer.receivedJson.some((m) => m.type === 'pong'));

  // Closing the direct peer cleanly falls back to WSS relay.
  await peer.pc.close();
  await waitFor(() => {
    pty.emitOutput(Buffer.from('AFTER-DROP'));
    return Buffer.concat(relayedBinary).toString('utf8').includes('AFTER-DROP');
  });
  assert.equal(relay.hosts.size, 1);
});

test('real werift RFC 6544 ICE-TCP passive/active DataChannel handshake succeeds with zero UDP candidates', async (t) => {
  const { address, connector, pairCode } = await setupHarness(t);

  const clientWs = await openWebSocket(`ws://127.0.0.1:${address.port}/ws/client`);
  t.onTestFinished(() => clientWs.close());

  const readyP = nextJson(clientWs, (m) => m.type === 'ready');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode,
      clientId: 'client-webrtc-tcp',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebrtc],
    }),
  );
  const ready = await readyP;
  assert.equal(ready.p2p?.enabled, true);

  await waitFor(() => FakePty.instances.length === 1);
  const pty = FakePty.instances[0];

  // Force pure RFC 6544 ICE-TCP by dropping every UDP candidate on the signaling wire.
  const peer = await createBrowserWebRtcPeer(t, clientWs, ready.p2p, {
    candidateFilter: (line) => /\stcp\s/i.test(line),
  });

  const cutoverP = nextJson(clientWs, (m) => m.type === 'p2p_cutover');
  peer.sendJson({
    type: 'p2p_hello',
    sessionId: ready.p2p.sessionId,
    attemptId: ready.p2p.attemptId,
    token: ready.p2p.token,
  });

  await waitFor(() => peer.receivedJson.some((m) => m.type === 'p2p_ready'));
  await cutoverP;
  peer.sendJson({
    type: 'p2p_cutover_ack',
    sessionId: ready.p2p.sessionId,
    attemptId: ready.p2p.attemptId,
  });

  pty.emitOutput(Buffer.from('HELLO-OVER-ICE-TCP'));
  await waitFor(() => Buffer.concat(peer.receivedBinary).toString('utf8') === 'HELLO-OVER-ICE-TCP');

  // Inspect host stats to verify TCP was actually selected.
  const streamIds = [...connector.sessions.byStream.keys()];
  assert.equal(streamIds.length, 1);
  assert.equal(connector.p2p.getState(streamIds[0]), 'direct');

  const stats = await peer.pc.getStats();
  let nominatedProto;
  const byId = new Map();
  stats.forEach((s) => {
    byId.set(s.id, s);
  });
  for (const s of byId.values()) {
    if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') {
      const local = byId.get(s.localCandidateId);
      nominatedProto = local?.protocol;
    }
  }
  assert.equal(nominatedProto, 'tcp');
});

test('bad p2p_hello token is rejected without breaking WSS relay and skip_hopeless skips RTCPeerConnection', async (t) => {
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
      clientId: 'client-webrtc-bad-token',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebrtc],
    }),
  );
  const ready = await readyP;
  await waitFor(() => FakePty.instances.length === 1);
  const pty = FakePty.instances[0];

  const badPeer = await createBrowserWebRtcPeer(t, clientWs, ready.p2p, {
    candidateFilter: (line) => /\sudp\s/i.test(line),
  });
  badPeer.sendJson({
    type: 'p2p_hello',
    sessionId: ready.p2p.sessionId,
    attemptId: ready.p2p.attemptId,
    token: 'wrong-token-0123456789abcdef',
  });
  await waitFor(() => badPeer.isClosed());

  // WSS relay continues delivering PTY output smoothly after rogue attempt is dropped.
  pty.emitOutput(Buffer.from('STILL-ON-RELAY'));
  await waitFor(() => Buffer.concat(relayedBinary).toString('utf8').includes('STILL-ON-RELAY'));

  // Verify strategy === 'skip_hopeless' never invokes weriftLoader and emits fatal report.
  const sentJson = [];
  let loaderCalls = 0;
  const peers = new P2pPeers(
    {
      sendRelayJson: (msg) => sentJson.push(msg),
      sendRelayFrame: () => {},
      onClientBinary: () => {},
      onClientJson: () => {},
    },
    {
      disableDiscovery: true,
      weriftLoader: async () => {
        loaderCalls += 1;
        return null;
      },
    },
  );
  t.onTestFinished(() => peers.stopAll());

  peers.initSession('stream-hopeless', {
    p2p: {
      sessionId: 'p2p_hopeless_1',
      attemptId: 'att_1',
      token: 'valid_token_0123456789abcd',
      iceServers: [],
      strategy: 'skip_hopeless',
    },
  });
  assert.equal(loaderCalls, 0);
  const report = sentJson.find((m) => m.type === 'p2p_report');
  assert.ok(report);
  assert.equal(report.fallbackReason, 'dual_random_symmetric');
  assert.equal(report.fatal, true);
});

test('real werift DataChannel negotiates p2p_compress + p2p_binary_chunks with ordering and zero-Base64 file transfer', async (t) => {
  const { address, connector, pairCode, dir } = await setupHarness(t);

  // Create a 300 KiB downloadable file (> 1 chunk of 256 KiB).
  const downloadBytes = crypto.randomBytes(FS_DOWNLOAD_CHUNK_BYTES + 44_000);
  fs.writeFileSync(path.join(dir, 'sample.bin'), downloadBytes);

  const clientWs = await openWebSocket(`ws://127.0.0.1:${address.port}/ws/client`);
  t.onTestFinished(() => clientWs.close());

  const readyP = nextJson(clientWs, (m) => m.type === 'ready');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode,
      clientId: 'client-p2p-compress',
      cols: 100,
      rows: 30,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebrtc],
    }),
  );
  const ready = await readyP;
  await waitFor(() => FakePty.instances.length === 1);
  const pty = FakePty.instances[0];

  const peer = await createBrowserWebRtcPeer(t, clientWs, ready.p2p, {
    candidateFilter: (line) => /\sudp\s/i.test(line),
  });

  const cutoverP = nextJson(clientWs, (m) => m.type === 'p2p_cutover');
  peer.sendJson({
    type: 'p2p_hello',
    sessionId: ready.p2p.sessionId,
    attemptId: ready.p2p.attemptId,
    token: ready.p2p.token,
    capabilities: [CAPABILITY.p2pCompress, CAPABILITY.p2pBinaryChunks],
  });

  await waitFor(() => peer.receivedJson.some((m) => m.type === 'p2p_ready'));
  const p2pReady = peer.receivedJson.find((m) => m.type === 'p2p_ready');
  assert.deepEqual(p2pReady.capabilities, [CAPABILITY.p2pCompress, CAPABILITY.p2pBinaryChunks]);
  await cutoverP;
  peer.sendJson({
    type: 'p2p_cutover_ack',
    sessionId: ready.p2p.sessionId,
    attemptId: ready.p2p.attemptId,
  });
  await waitFor(() => {
    const [sid] = [...connector.sessions.byStream.keys()];
    return Boolean(sid && connector.p2p.getState(sid) === 'direct');
  });

  // 1. Interleaved compressed ANSI redraw, small raw frame, and incompressible random payload preserve exact order.
  // Wait for each distinct PTY emission to flush past Sessions' output coalescer so each crosses as its own frame.
  const ansiScreen = Buffer.from('\x1b[38;5;45m│ ratatui pane redraw │\x1b[0m\r\n'.repeat(300));
  const smallEcho = Buffer.from('tiny-key');
  const randomBin = crypto.randomBytes(2_048);
  pty.emitOutput(ansiScreen);
  await waitFor(() => peer.receivedBinary.length === 1);
  pty.emitOutput(smallEcho);
  await waitFor(() => peer.receivedBinary.length === 2);
  pty.emitOutput(randomBin);
  await waitFor(() => peer.receivedBinary.length === 3);

  assert.deepEqual(peer.receivedBinary[0], ansiScreen);
  assert.deepEqual(peer.receivedBinary[1], smallEcho);
  assert.deepEqual(peer.receivedBinary[2], randomBin);

  const wireBinaryFrames = peer.receivedRawFrames.filter(
    (f) => f.kind === 'binary' || f.kind === 'binary_deflate',
  );
  assert.equal(wireBinaryFrames[0].kind, 'binary_deflate');
  assert.ok(wireBinaryFrames[0].data.byteLength * 5 < ansiScreen.byteLength);
  assert.equal(wireBinaryFrames[1].kind, 'binary');
  assert.equal(wireBinaryFrames[2].kind, 'binary');

  // 2. Browser -> Host compressed 0x02 binary input and compressed 0x03 JSON resize.
  const largeInput = Buffer.from('echo hello-compressed-input\r'.repeat(60));
  peer.sendRawFrame(encodeP2pCompressedBinary(zlib.deflateRawSync(largeInput, { level: 3 })));
  const compressedResize = zlib.deflateRawSync(
    Buffer.from(JSON.stringify({ type: 'resize', cols: 132, rows: 45 }), 'utf8'),
    { level: 3 },
  );
  peer.sendRawFrame(encodeP2pCompressedJson(compressedResize));
  await waitFor(() => Buffer.concat(pty.written).equals(largeInput));
  await waitFor(() => pty.resizes.some((r) => r.cols === 132 && r.rows === 45));

  // 3. Direct 0x04 binary file download (zero Base64!).
  peer.sendJson({ type: 'fs_list_request', requestId: 'ls1' });
  await waitFor(() => peer.receivedJson.some((m) => m.type === 'fs_list_response'));
  peer.sendJson({ type: 'fs_download_request', requestId: 'dl1', names: ['sample.bin'] });
  await waitFor(() => peer.receivedJson.some((m) => m.type === 'fs_download_ready'));
  const dlReady = peer.receivedJson.find((m) => m.type === 'fs_download_ready');
  assert.equal(dlReady.totalChunks, 2);

  peer.sendJson({ type: 'fs_download_chunk_request', requestId: 'dl1', index: 0 });
  peer.sendJson({ type: 'fs_download_chunk_request', requestId: 'dl1', index: 1 });
  await waitFor(() => peer.receivedBinaryChunks.length === 2);
  assert.equal(
    peer.receivedJson.some((m) => m.type === 'fs_download_chunk'),
    false,
    'negotiated peer must receive 0x04 binary chunks instead of Base64 JSON',
  );
  assert.deepEqual(Buffer.concat(peer.receivedBinaryChunks.map((c) => c.data)), downloadBytes);

  // 4. Direct 0x04 binary file upload (zero Base64!).
  const uploadBytes = crypto.randomBytes(PASTE_CHUNK_BYTES + 12_345);
  peer.sendJson({
    type: 'paste_file_begin',
    requestId: 'up1',
    mime: PASTE_FILE_MIME,
    name: 'upload.bin',
    size: uploadBytes.length,
  });
  await waitFor(
    () =>
      peer.receivedJson.filter(
        (m) => m.type === 'paste_file_chunk_request' && m.requestId === 'up1',
      ).length === 2,
  );
  for (let index = 0; index < 2; index += 1) {
    const slice = uploadBytes.subarray(index * PASTE_CHUNK_BYTES, (index + 1) * PASTE_CHUNK_BYTES);
    peer.sendRawFrame(
      encodeP2pBinaryChunk({ type: 'paste_file_chunk', requestId: 'up1', index }, slice),
    );
  }
  await waitFor(() =>
    peer.receivedJson.some((m) => m.type === 'paste_file_ready' && m.requestId === 'up1'),
  );
  const upReady = peer.receivedJson.find(
    (m) => m.type === 'paste_file_ready' && m.requestId === 'up1',
  );
  assert.deepEqual(fs.readFileSync(upReady.path), uploadBytes);

  // 5. Sending a zip bomb (> P2P_MAX_MESSAGE_BYTES decompressed) drops P2P cleanly and falls back to WSS relay.
  const relayedAfterBomb = [];
  clientWs.on('message', (data, isBinary) => {
    if (isBinary) relayedAfterBomb.push(Buffer.from(data));
  });
  const bombWire = zlib.deflateRawSync(
    Buffer.alloc(P2P_MAX_MESSAGE_BYTES + 2 * 1024 * 1024, 0x41),
    {
      level: 9,
    },
  );
  peer.sendRawFrame(encodeP2pCompressedBinary(bombWire));
  await waitFor(() => peer.isClosed());
  pty.emitOutput(Buffer.from('AFTER-BOMB-RELAY'));
  await waitFor(() =>
    Buffer.concat(relayedAfterBomb).toString('utf8').includes('AFTER-BOMB-RELAY'),
  );
});

test('legacy peer without capabilities receives uncompressed frames and Base64 JSON file chunks', async (t) => {
  const { address, pairCode, dir } = await setupHarness(t);

  const downloadBytes = crypto.randomBytes(4_096);
  fs.writeFileSync(path.join(dir, 'legacy.bin'), downloadBytes);

  const clientWs = await openWebSocket(`ws://127.0.0.1:${address.port}/ws/client`);
  t.onTestFinished(() => clientWs.close());

  const readyP = nextJson(clientWs, (m) => m.type === 'ready');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      pairCode,
      clientId: 'client-p2p-legacy',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.p2pWebrtc],
    }),
  );
  const ready = await readyP;
  await waitFor(() => FakePty.instances.length === 1);
  const pty = FakePty.instances[0];

  const peer = await createBrowserWebRtcPeer(t, clientWs, ready.p2p, {
    candidateFilter: (line) => /\sudp\s/i.test(line),
  });

  const cutoverP = nextJson(clientWs, (m) => m.type === 'p2p_cutover');
  peer.sendJson({
    type: 'p2p_hello',
    sessionId: ready.p2p.sessionId,
    attemptId: ready.p2p.attemptId,
    token: ready.p2p.token,
  });

  await waitFor(() => peer.receivedJson.some((m) => m.type === 'p2p_ready'));
  const p2pReady = peer.receivedJson.find((m) => m.type === 'p2p_ready');
  assert.equal(p2pReady.capabilities, undefined);
  await cutoverP;
  peer.sendJson({
    type: 'p2p_cutover_ack',
    sessionId: ready.p2p.sessionId,
    attemptId: ready.p2p.attemptId,
  });

  // Large compressible ANSI output MUST stay uncompressed 0x00 for legacy peer.
  const ansiScreen = Buffer.from('\x1b[32mlegacy-screen-row\x1b[0m\r\n'.repeat(200));
  pty.emitOutput(ansiScreen);
  await waitFor(() => peer.receivedBinary.length === 1);
  assert.deepEqual(peer.receivedBinary[0], ansiScreen);
  assert.equal(
    peer.receivedRawFrames.some((f) => f.kind === 'binary_deflate' || f.kind === 'json_deflate'),
    false,
  );

  // Download falls back to Base64 JSON fs_download_chunk (no 0x04 frames).
  peer.sendJson({ type: 'fs_list_request', requestId: 'ls_leg' });
  await waitFor(() => peer.receivedJson.some((m) => m.type === 'fs_list_response'));
  peer.sendJson({ type: 'fs_download_request', requestId: 'dl_leg', names: ['legacy.bin'] });
  await waitFor(() => peer.receivedJson.some((m) => m.type === 'fs_download_ready'));
  peer.sendJson({ type: 'fs_download_chunk_request', requestId: 'dl_leg', index: 0 });
  await waitFor(() => peer.receivedJson.some((m) => m.type === 'fs_download_chunk'));
  assert.equal(peer.receivedBinaryChunks.length, 0);
  const chunkMsg = peer.receivedJson.find((m) => m.type === 'fs_download_chunk');
  assert.deepEqual(Buffer.from(chunkMsg.dataBase64, 'base64'), downloadBytes);
});

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { test } from 'vitest';
import { RTCPeerConnection } from 'werift';
import {
  CAPABILITY,
  P2P_DC_BUFFERED_HIGH_BYTES,
  P2P_DC_BUFFERED_LOW_BYTES,
  P2P_DC_CHUNK_BYTES,
  P2P_DC_LABEL,
  P2pFrameDecoder,
  PROTOCOL_VERSION,
  chunkP2pFrame,
  encodeP2pBinary,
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
    herdrCommand: process.execPath,
    PtySession: FakePty,
    probeHerdr: async () => ({ state: 'running' }),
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
  return { relay, address, connector, pairCode: pair.code };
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
      if (frame.kind === 'binary') receivedBinary.push(Buffer.from(frame.data));
      else receivedJson.push(JSON.parse(frame.text));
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
    isClosed: () => closed,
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

// No test here may ask npm whether a newer herdr-remote exists.
process.env.HERDR_REMOTE_UPDATE_CHECK = '0';
process.env.HERDR_CONFIG_PATH = os.devNull;

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import {
  CAPABILITY,
  E2EE_MAGIC_BYTE,
  decodeE2eePsk,
  decodeE2eePublicKey,
  decodeE2eeSalt,
  deriveE2eePskId,
  deriveE2eeSession,
  extractE2eeFragment,
  generateE2eeKeyPair,
  P2pFrameDecoder,
} from 'herdr-remote-relay/protocol';
import { RelayServer } from 'herdr-remote-relay';
import { writeJsonAtomic } from 'herdr-remote-relay/state';
import {
  nextJson,
  nextMessage,
  openWebSocket,
  postJson,
  relayConfig,
} from '../../relay/tests/helpers.js';
import {
  e2eePairingStorePath,
  lookupPairingE2eeKey,
  recordPairingE2eeKey,
} from '../src/connector/e2ee-store.js';
import { HostE2eeManager } from '../src/connector/e2ee.js';
import { HostConnector } from '../src/connector/host-connector.js';
import { P2pPeers } from '../src/connector/p2p-peers.js';
import { configPath } from '../src/paths.js';
import { writeRuntime } from '../src/runtime.js';
import { pair } from '../src/service.js';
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
    this.killed = false;
    this.terminal = { pid: 9001 };
    FakePty.instances.push(this);
  }

  start({ onData, onExit }) {
    this.onData = onData;
    this.onExit = onExit;
  }

  emitOutput(data) {
    this.onData?.(data);
  }

  write(data) {
    this.written.push(Buffer.from(data));
  }

  resize() {}

  kill() {
    this.killed = true;
  }
}

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('timed out waiting for condition');
}

async function setupHostAndRelay(t, connectorOverrides = {}) {
  isolateState(t);
  FakePty.instances = [];
  const dir = tempDir(t, 'herdr-cli-e2ee-');
  const socketPath = path.join(dir, 'herdr.sock');
  const openSockets = new Set();
  const fakeHerdr = net.createServer((sock) => {
    openSockets.add(sock);
    sock.on('close', () => openSockets.delete(sock));
  });
  await new Promise((resolve) => fakeHerdr.listen(socketPath, resolve));
  t.onTestFinished(() => {
    for (const sock of openSockets) sock.destroy();
    return new Promise((resolve) => fakeHerdr.close(() => resolve()));
  });

  const workDir = path.join(dir, 'workspace');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'secret.txt'), 'top-secret-contents');

  const cfg = relayConfig();
  cfg.relay.mode = 'remote';
  cfg.relay.p2pEnabled = false;
  const relay = new RelayServer(cfg, { stateFile: path.join(dir, 'relay-auth.json') });
  const address = await relay.listen(0, '127.0.0.1');
  t.onTestFinished(() => relay.close());

  const hostId = 'host-e2ee-cli';
  const hostToken = 'host-e2ee-cli-secret';
  const connector = new HostConnector({
    relayUrl: `ws://127.0.0.1:${address.port}/ws/host`,
    hostId,
    hostToken,
    socketPath,
    cwd: workDir,
    herdrCommand: process.execPath,
    PtySession: FakePty,
    probeHerdr: async () => ({ state: 'running' }),
    requestHerdr: async () => ({ pane: { cwd: workDir } }),
    terminalPalette: null,
    terminalFont: null,
    loadTerminalFont: () => null,
    lockPath: path.join(dir, 'host.lock'),
    p2p: { enabled: false },
    onFatal: () => {},
    ...connectorOverrides,
  });
  connector.start();
  t.onTestFinished(() => connector.stop());

  await waitFor(() => Boolean(relay.hosts.get(hostId)));
  return { relay, address, connector, hostId, hostToken, workDir, dir };
}

test('pairing PSK store writes mode 0600, redeems for reconnects, and prunes expired unredeemed keys', async (t) => {
  const dir = tempDir(t, 'herdr-e2ee-store-');
  const now = 1_700_000_000_000;
  const active = await recordPairingE2eeKey({
    stateDirectory: dir,
    now,
    expiresAt: now + 60_000,
  });
  const expired = await recordPairingE2eeKey({
    stateDirectory: dir,
    now,
    expiresAt: now + 10_000,
  });

  if (process.platform !== 'win32') {
    const mode = fs.statSync(e2eePairingStorePath(dir)).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  // Unredeemed key expires past expiresAt.
  assert.equal(lookupPairingE2eeKey(expired.id, { stateDirectory: dir, now: now + 20_000 }), null);

  // Redeeming active key returns 32-byte PSK and keeps it valid across reconnects past pairing expiry.
  const firstLookup = lookupPairingE2eeKey(active.id, { stateDirectory: dir, now: now + 5_000 });
  assert.ok(firstLookup);
  assert.equal(firstLookup.byteLength, 32);

  const reconnectLookup = lookupPairingE2eeKey(active.id, {
    stateDirectory: dir,
    now: now + 3_600_000,
  });
  assert.deepEqual(reconnectLookup, firstLookup);
});

test('HostConnector performs E2EE handshake, holds early PTY output, and encrypts PTY & fs/clipboard traffic', async (t) => {
  const { relay, address, connector, hostId, hostToken } = await setupHostAndRelay(t);
  const pairing = await postJson(`http://127.0.0.1:${address.port}/api/pair/start`, {
    'X-Herdr-Host-Id': hostId,
    'X-Herdr-Host-Token': hostToken,
  });

  const clientWs = await openWebSocket(`ws://127.0.0.1:${address.port}/ws/client`);
  t.onTestFinished(() => clientWs.close());

  const receivedFrames = [];
  clientWs.on('message', (data, isBinary) => {
    receivedFrames.push({
      isBinary,
      data: isBinary ? Buffer.from(data) : JSON.parse(data.toString()),
    });
  });

  const readyPromise = nextJson(clientWs, (msg) => msg.type === 'ready');
  const initPromise = nextJson(clientWs, (msg) => msg.type === 'e2ee_init');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: 1,
      pairCode: pairing.code,
      clientId: 'browser-e2ee',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.relayE2ee],
    }),
  );

  const [ready, init] = await Promise.all([readyPromise, initPromise]);
  assert.equal(ready.e2eeSupported, true);

  // Wait for FakePty to spawn and emit sensitive output BEFORE e2ee_ack arrives.
  await waitFor(() => FakePty.instances.length === 1);
  const pty = FakePty.instances[0];
  pty.emitOutput('early-banner-before-ack');
  await new Promise((resolve) => setTimeout(resolve, 40));

  // No binary frame may have leaked to the browser/relay before handshake completes.
  assert.equal(
    receivedFrames.filter((entry) => entry.isBinary).length,
    0,
    'early PTY output must be held until e2ee_ack completes',
  );

  // Complete client side of ECDH P-256 handshake.
  const clientKeys = await generateE2eeKeyPair();
  const hostPub = decodeE2eePublicKey(init.publicKey);
  const salt = decodeE2eeSalt(init.salt);
  const clientSession = await deriveE2eeSession({
    role: 'client',
    localKeyPair: clientKeys.keyPair,
    localPublicKey: clientKeys.publicKeyBytes,
    remotePublicKey: hostPub,
    salt,
  });

  const firstEncryptedOut = nextMessage(clientWs, (_v, isBinary) => isBinary);
  clientWs.send(
    JSON.stringify({
      type: 'e2ee_ack',
      publicKey: clientKeys.publicKeyBase64Url,
    }),
  );

  // Early PTY output flushes encrypted right after handshake!
  const outFrame = await firstEncryptedOut;
  const outBytes = new Uint8Array(outFrame.value);
  assert.equal(outBytes[0], E2EE_MAGIC_BYTE);
  assert.equal(
    new TextDecoder().decode(await clientSession.decryptBinary(outBytes)),
    'early-banner-before-ack',
  );

  // Verify host and client derived the identical 6-char Safety Fingerprint.
  const streamId = [...connector.sessions.byStream.keys()][0];
  const hostInfo = connector.e2ee.getStreamInfo(streamId);
  assert.equal(hostInfo?.state, 'active');
  assert.equal(hostInfo?.fingerprint, clientSession.fingerprint);

  // Injected plaintext binary input is ignored (never reaches PTY).
  clientWs.send(Buffer.from('rm -rf / # injected plaintext\n'));
  // Valid encrypted binary input reaches PTY cleanly.
  const encInput = await clientSession.encryptBinary(new TextEncoder().encode('echo safe\n'));
  clientWs.send(encInput);
  await waitFor(() => pty.written.length === 1);
  assert.equal(pty.written[0].toString('utf8'), 'echo safe\n');

  // Sensitive JSON (`fs_list_request` -> `fs_list_response`) travels strictly inside `e2ee_msg`.
  const fsReqEnv = await clientSession.encryptMessage({
    type: 'fs_list_request',
    requestId: 'fs-e2ee-1',
  });
  const fsRespPromise = nextJson(clientWs, (msg) => msg.type === 'e2ee_msg');
  clientWs.send(
    JSON.stringify({
      type: 'e2ee_msg',
      iv: fsReqEnv.iv,
      ciphertext: fsReqEnv.ciphertext,
    }),
  );
  const encryptedFsResp = await fsRespPromise;
  const decryptedFsResp = await clientSession.decryptMessage(
    encryptedFsResp.iv,
    encryptedFsResp.ciphertext,
  );
  assert.equal(decryptedFsResp.type, 'fs_list_response');
  assert.equal(decryptedFsResp.requestId, 'fs-e2ee-1');
  assert.ok(decryptedFsResp.entries.some((entry) => entry.name === 'secret.txt'));
  // Confirm plaintext fs_list_response never crossed the wire.
  assert.equal(
    receivedFrames.some((entry) => !entry.isBinary && entry.data.type === 'fs_list_response'),
    false,
  );
  assert.ok(relay.hosts.has(hostId));
});

test('service.pair() binds ephemeral #e2ee= PSK into pairUrl and HostConnector validates it end-to-end', async (t) => {
  const { address, connector, hostId, hostToken } = await setupHostAndRelay(t);

  writeJsonAtomic(configPath(), {
    relay: {
      mode: 'remote',
      remoteUrl: `http://127.0.0.1:${address.port}`,
      publicUrl: `http://127.0.0.1:${address.port}`,
    },
  });
  writeRuntime({ version: 2, hostId, hostToken });

  const pairing = await pair();
  assert.equal(pairing.e2eeBound, true);
  assert.ok(pairing.pairUrl.includes('#e2ee='));
  const { key: pskStr, cleanHash } = extractE2eeFragment(new URL(pairing.pairUrl).hash);
  assert.ok(pskStr);
  assert.equal(cleanHash, '');
  const pskBytes = decodeE2eePsk(pskStr);
  const pskId = await deriveE2eePskId(pskBytes);

  // Connect using the paired code + PSK extracted from `#e2ee=`.
  const clientWs = await openWebSocket(`ws://127.0.0.1:${address.port}/ws/client`);
  t.onTestFinished(() => clientWs.close());
  const initPromise = nextJson(clientWs, (msg) => msg.type === 'e2ee_init');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: 1,
      pairCode: pairing.code,
      clientId: 'browser-psk',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.relayE2ee],
    }),
  );
  const init = await initPromise;
  const clientKeys = await generateE2eeKeyPair();
  const clientSession = await deriveE2eeSession({
    role: 'client',
    localKeyPair: clientKeys.keyPair,
    localPublicKey: clientKeys.publicKeyBytes,
    remotePublicKey: decodeE2eePublicKey(init.publicKey),
    salt: decodeE2eeSalt(init.salt),
    psk: pskBytes,
  });

  clientWs.send(
    JSON.stringify({
      type: 'e2ee_ack',
      publicKey: clientKeys.publicKeyBase64Url,
      pskId,
    }),
  );
  await waitFor(() => {
    const streamId = [...connector.sessions.byStream.keys()][0];
    return Boolean(streamId && connector.e2ee.getStreamInfo(streamId)?.state === 'active');
  });
  const streamId = [...connector.sessions.byStream.keys()][0];
  assert.equal(connector.e2ee.getStreamInfo(streamId)?.pskBound, true);
  assert.equal(connector.e2ee.getStreamInfo(streamId)?.fingerprint, clientSession.fingerprint);

  // A client presenting an unknown/expired pskId gets an explicit error (no silent downgrade).
  const badPairing = await postJson(`http://127.0.0.1:${address.port}/api/pair/start`, {
    'X-Herdr-Host-Id': hostId,
    'X-Herdr-Host-Token': hostToken,
  });
  const badWs = await openWebSocket(`ws://127.0.0.1:${address.port}/ws/client`);
  t.onTestFinished(() => badWs.close());
  const badInitPromise = nextJson(badWs, (msg) => msg.type === 'e2ee_init');
  badWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: 1,
      pairCode: badPairing.code,
      clientId: 'browser-bad-psk',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.relayE2ee],
    }),
  );
  await badInitPromise;
  const badKeys = await generateE2eeKeyPair();
  const errPromise = nextJson(
    badWs,
    (msg) => msg.type === 'error' && msg.code === 'e2ee_psk_mismatch',
  );
  badWs.send(
    JSON.stringify({
      type: 'e2ee_ack',
      publicKey: badKeys.publicKeyBase64Url,
      pskId: 'AAAAAAAAAAA',
    }),
  );
  const err = await errPromise;
  assert.equal(err.code, 'e2ee_psk_mismatch');
});

test('HostConnector stays backwards-compatible when browser does not advertise relay_e2ee', async (t) => {
  const { address, hostId, hostToken } = await setupHostAndRelay(t);
  const pairing = await postJson(`http://127.0.0.1:${address.port}/api/pair/start`, {
    'X-Herdr-Host-Id': hostId,
    'X-Herdr-Host-Token': hostToken,
  });

  const clientWs = await openWebSocket(`ws://127.0.0.1:${address.port}/ws/client`);
  t.onTestFinished(() => clientWs.close());
  const readyPromise = nextJson(clientWs, (msg) => msg.type === 'ready');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: 1,
      pairCode: pairing.code,
      clientId: 'legacy-client',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.hostHandoff],
    }),
  );
  const ready = await readyPromise;
  assert.equal(ready.e2eeSupported, undefined);

  await waitFor(() => FakePty.instances.length === 1);
  const pty = FakePty.instances[0];
  const outPromise = nextMessage(clientWs, (_v, isBinary) => isBinary);
  pty.emitOutput('plain-legacy-output');
  const out = await outPromise;
  assert.equal(Buffer.from(out.value).toString('utf8'), 'plain-legacy-output');

  clientWs.send(Buffer.from('plain-input\n'));
  await waitFor(() => pty.written.length === 1);
  assert.equal(pty.written[0].toString('utf8'), 'plain-input\n');
});

test('HostE2eeManager skips double-encrypting over direct WebRTC P2P and resumes E2EE on fallback', async () => {
  const relayJson = [];
  const relayFrames = [];
  const directSent = [];
  let hostDcCallbacks = null;

  const e2ee = new HostE2eeManager({
    sendRawRelayJson: (payload) => relayJson.push(payload),
    sendRawRelayFrame: (frame) => relayFrames.push(frame),
    resolveStreamIndex: () => undefined,
    onDecryptedBinary: () => {},
    onDecryptedJson: () => {},
  });

  const fakeSession = {
    start() {},
    handleRemoteSignal() {},
    sendFrame(frame) {
      directSent.push(Buffer.from(frame));
      return true;
    },
    async getTransportDetails() {
      return { protocol: 'udp', ipFamily: 'ipv4', scope: 'lan', candidateType: 'host' };
    },
    close() {},
  };

  const p2p = new P2pPeers(
    {
      sendRelayJson: (payload) => e2ee.sendRelayJson(payload),
      sendRelayFrame: (frame) => relayFrames.push(frame),
      sendRelayOutput: (streamId, payload, streamIndex) =>
        e2ee.sendRelayOutput(streamId, payload, streamIndex),
      onClientBinary: () => {},
      onClientJson: () => {},
    },
    {
      enabled: true,
      disableDiscovery: true,
      weriftLoader: async () => ({ RTCPeerConnection: class {} }),
    },
  );
  // Inject deterministic fake WebRTC session for testing cutover + fallback transitions.
  p2p.createPeerSession = (_werift, peer, attempt) => {
    hostDcCallbacks = {
      open: () => p2p.handleChannelOpen(peer, attempt),
      frame: (frame) => p2p.handleChannelFrame(peer, attempt, frame),
      fail: (reason) => p2p.fallbackToRelay(peer, true, reason),
    };
    return fakeSession;
  };

  const streamId = 'stream-p2p-e2ee';
  e2ee.initSession(streamId);
  p2p.initSession(streamId, {
    p2p: {
      sessionId: 'p2p_test_1',
      attemptId: 'att_test_1',
      token: 'tok_test_0123456789abcdef',
      iceServers: [],
      strategy: 'standard',
    },
  });

  // Complete E2EE handshake first.
  await waitFor(() => relayJson.some((m) => m.type === 'e2ee_init'));
  const init = relayJson.find((m) => m.type === 'e2ee_init');
  const clientKeys = await generateE2eeKeyPair();
  const clientSession = await deriveE2eeSession({
    role: 'client',
    localKeyPair: clientKeys.keyPair,
    localPublicKey: clientKeys.publicKeyBytes,
    remotePublicKey: decodeE2eePublicKey(init.publicKey),
    salt: decodeE2eeSalt(init.salt),
  });
  e2ee.handleAck({
    type: 'e2ee_ack',
    clientId: streamId,
    publicKey: clientKeys.publicKeyBase64Url,
  });
  await waitFor(() => e2ee.getStreamInfo(streamId)?.state === 'active');
  await waitFor(() => hostDcCallbacks !== null);

  // Switch P2P to direct mode via hello + cutover_ack.
  hostDcCallbacks.open();
  hostDcCallbacks.frame({
    kind: 'json',
    text: JSON.stringify({
      type: 'p2p_hello',
      sessionId: 'p2p_test_1',
      attemptId: 'att_test_1',
      token: 'tok_test_0123456789abcdef',
    }),
  });
  await waitFor(() => relayJson.some((m) => m.type === 'p2p_cutover'));
  hostDcCallbacks.frame({
    kind: 'json',
    text: JSON.stringify({
      type: 'p2p_cutover_ack',
      sessionId: 'p2p_test_1',
      attemptId: 'att_test_1',
    }),
  });
  assert.equal(p2p.getState(streamId), 'direct');

  // Output over direct WebRTC goes through DataChannel WITHOUT 0xEE double-encryption.
  const relayFramesBeforeDirect = relayFrames.length;
  const directBefore = directSent.length;
  p2p.sendOutput(streamId, Buffer.from('direct-plain-pty'), null);
  assert.equal(relayFrames.length, relayFramesBeforeDirect);
  assert.equal(directSent.length, directBefore + 1);
  const decoder = new P2pFrameDecoder();
  const decodedDirect = decoder.push(directSent.at(-1));
  assert.equal(decodedDirect[0].kind, 'binary');
  assert.equal(Buffer.from(decodedDirect[0].data).toString('utf8'), 'direct-plain-pty');
  assert.notEqual(decodedDirect[0].data[0], E2EE_MAGIC_BYTE);

  // Sensitive JSON over direct WebRTC goes through DataChannel directly.
  const relayJsonBeforeDirect = relayJson.length;
  p2p.sendJson({ type: 'clipboard_write', clientId: streamId, text: 'direct-clip' });
  assert.equal(relayJson.length, relayJsonBeforeDirect);
  const decodedClip = decoder.push(directSent.at(-1));
  assert.deepEqual(JSON.parse(decodedClip[0].text), {
    type: 'clipboard_write',
    text: 'direct-clip',
  });

  // Fallback to relay seamlessly resumes E2EE encryption with the existing session!
  hostDcCallbacks.fail('disconnected');
  assert.equal(p2p.getState(streamId), 'relay');
  p2p.sendOutput(streamId, Buffer.from('resumed-e2ee-pty'), null);
  await waitFor(() => relayFrames.length > relayFramesBeforeDirect);
  const relayPayload = relayFrames.at(-1);
  // Strip v1 stream header (4-byte len + JSON header) and verify E2EE decrypts cleanly.
  const headerLen = relayPayload.readUInt32BE(0);
  const encBody = new Uint8Array(relayPayload.subarray(4 + headerLen));
  assert.equal(encBody[0], E2EE_MAGIC_BYTE);
  assert.equal(
    new TextDecoder().decode(await clientSession.decryptBinary(encBody)),
    'resumed-e2ee-pty',
  );

  p2p.stopAll();
  e2ee.stopAll();
});

test('HostConnector pauses PTY on huge initial E2EE handshake burst (> 4 MiB) instead of failing, then delivers all bytes', async (t) => {
  const pauseEvents = [];
  class PausableFakePty extends FakePty {
    pause() {
      pauseEvents.push('pause');
    }
    resume() {
      pauseEvents.push('resume');
    }
  }
  const { relay, address, hostId, hostToken } = await setupHostAndRelay(t, {
    PtySession: PausableFakePty,
  });
  relay.config.relay.maxBufferedBytesPerClient = 32 * 1024 * 1024;
  relay.config.relay.maxPayloadBytes = 5 * 1024 * 1024;

  const pairing = await postJson(`http://127.0.0.1:${address.port}/api/pair/start`, {
    'X-Herdr-Host-Id': hostId,
    'X-Herdr-Host-Token': hostToken,
  });
  const clientWs = await openWebSocket(`ws://127.0.0.1:${address.port}/ws/client`);
  t.onTestFinished(() => clientWs.close());

  const errors = [];
  const encryptedFrames = [];
  clientWs.on('message', (data, isBinary) => {
    if (isBinary) {
      encryptedFrames.push(new Uint8Array(data));
      return;
    }
    const msg = JSON.parse(data.toString());
    if (msg.type === 'error') errors.push(msg);
  });

  const initPromise = nextJson(clientWs, (msg) => msg.type === 'e2ee_init');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: 1,
      pairCode: pairing.code,
      clientId: 'browser-big-images',
      cols: 80,
      rows: 24,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.relayE2ee],
    }),
  );
  const init = await initPromise;
  await waitFor(() => FakePty.instances.length === 1);
  const pty = FakePty.instances[0];

  // Emit 5 MiB (exceeding the old 4 MiB handshake buffer cap that caused e2ee_handshake_failed).
  const totalBytes = 5 * 1024 * 1024;
  const chunkSize = 256 * 1024;
  const expected = Buffer.alloc(totalBytes);
  for (let offset = 0; offset < totalBytes; offset += chunkSize) {
    const slice = expected.subarray(offset, offset + chunkSize);
    slice.fill((offset / chunkSize) & 0xff);
    pty.emitOutput(slice);
  }
  await waitFor(() => pauseEvents.includes('pause'));
  assert.deepEqual(errors, [], 'must not fail with e2ee_handshake_failed on 5 MiB initial burst');

  // Complete client E2EE handshake; held output flushes encrypted and PTY resumes.
  const clientKeys = await generateE2eeKeyPair();
  const clientSession = await deriveE2eeSession({
    role: 'client',
    localKeyPair: clientKeys.keyPair,
    localPublicKey: clientKeys.publicKeyBytes,
    remotePublicKey: decodeE2eePublicKey(init.publicKey),
    salt: decodeE2eeSalt(init.salt),
  });
  clientWs.send(
    JSON.stringify({
      type: 'e2ee_ack',
      publicKey: clientKeys.publicKeyBase64Url,
    }),
  );

  await waitFor(() => pauseEvents.includes('resume'));
  const deadline = Date.now() + 10_000;
  let receivedLen = 0;
  const decryptedParts = [];
  while (receivedLen < totalBytes && Date.now() < deadline) {
    while (decryptedParts.length < encryptedFrames.length) {
      const frame = encryptedFrames[decryptedParts.length];
      assert.equal(frame[0], E2EE_MAGIC_BYTE);
      const plain = await clientSession.decryptBinary(frame);
      decryptedParts.push(Buffer.from(plain));
      receivedLen += plain.byteLength;
    }
    if (receivedLen < totalBytes) await new Promise((resolve) => setTimeout(resolve, 15));
  }

  assert.deepEqual(errors, []);
  assert.equal(receivedLen, totalBytes);
  assert.ok(Buffer.concat(decryptedParts).equals(expected));
});

test('HostE2eeManager queues p2p_cutover behind held output while handshaking instead of reordering it', async () => {
  const wireOrder = [];
  let initMsg = null;

  const e2ee = new HostE2eeManager({
    sendRawRelayJson: (payload) => {
      if (payload.type === 'e2ee_init') initMsg = payload;
      wireOrder.push(`json:${payload.type}`);
    },
    sendRawRelayFrame: () => {
      wireOrder.push('binary');
    },
    resolveStreamIndex: () => undefined,
    onDecryptedBinary: () => {},
    onDecryptedJson: () => {},
  });

  const streamId = 'stream-order-check';
  e2ee.initSession(streamId);
  await waitFor(() => initMsg !== null);

  e2ee.sendRelayOutput(streamId, Buffer.from('initial-image-frame'), null);
  e2ee.sendRelayJson({
    type: 'p2p_cutover',
    clientId: streamId,
    sessionId: 'p2p_order_1',
    attemptId: 'att_1',
  });

  // Before e2ee_ack completes, neither the held binary frame nor p2p_cutover may be sent.
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(wireOrder, ['json:e2ee_init']);

  const clientKeys = await generateE2eeKeyPair();
  e2ee.handleAck({
    type: 'e2ee_ack',
    clientId: streamId,
    publicKey: clientKeys.publicKeyBase64Url,
  });
  await waitFor(() => wireOrder.includes('json:p2p_cutover'));

  const binaryIdx = wireOrder.indexOf('binary');
  const cutoverIdx = wireOrder.indexOf('json:p2p_cutover');
  assert.ok(
    binaryIdx > 0 && cutoverIdx > binaryIdx,
    `expected binary before cutover, got ${wireOrder}`,
  );
  e2ee.stopAll();
});

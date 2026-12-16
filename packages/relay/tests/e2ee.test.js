import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import {
  CAPABILITY,
  E2EE_FINGERPRINT_LENGTH,
  E2EE_HEADER_BYTES,
  E2EE_MAGIC_BYTE,
  FRAME_TYPE_OUTPUT,
  appendE2eeFragment,
  decodeE2eePsk,
  deriveE2eePskId,
  deriveE2eeSession,
  encodeBase64Url,
  extractE2eeFragment,
  generateE2eeKeyPair,
  generateE2eePsk,
  generateE2eeSalt,
  packStreamFrame,
  packStreamFrameV2,
  unpackStreamFrame,
} from '../src/protocol/index.js';
import { RelayServer } from '../src/relay-server.js';
import { nextJson, nextMessage, openWebSocket, postJson, relayConfig } from './helpers.js';

const HOST_AUTH = { 'X-Herdr-Host-Id': 'host-e2ee', 'X-Herdr-Host-Token': 'host-e2ee-secret' };

async function createPairedSessions({ hostPsk = null, clientPsk = null } = {}) {
  const hostKeys = await generateE2eeKeyPair();
  const clientKeys = await generateE2eeKeyPair();
  const salt = generateE2eeSalt();
  const [hostSession, clientSession] = await Promise.all([
    deriveE2eeSession({
      role: 'host',
      localKeyPair: hostKeys.keyPair,
      localPublicKey: hostKeys.publicKeyBytes,
      remotePublicKey: clientKeys.publicKeyBytes,
      salt,
      psk: hostPsk,
    }),
    deriveE2eeSession({
      role: 'client',
      localKeyPair: clientKeys.keyPair,
      localPublicKey: clientKeys.publicKeyBytes,
      remotePublicKey: hostKeys.publicKeyBytes,
      salt,
      psk: clientPsk,
    }),
  ]);
  return { hostKeys, clientKeys, salt, hostSession, clientSession };
}

async function startRelay(t, configOverrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-e2ee-'));
  const server = new RelayServer(relayConfig(configOverrides), {
    stateFile: path.join(dir, 'auth.json'),
  });
  const address = await server.listen(0, '127.0.0.1');
  t.onTestFinished(async () => {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    server,
    base: `http://127.0.0.1:${address.port}`,
    wsBase: `ws://127.0.0.1:${address.port}`,
  };
}

async function connectHost(
  relay,
  {
    hostId = 'host-e2ee',
    token = HOST_AUTH['X-Herdr-Host-Token'],
    capabilities = [CAPABILITY.binaryFrameV2, CAPABILITY.relayE2ee],
  } = {},
) {
  const ws = await openWebSocket(`${relay.wsBase}/ws/host`);
  ws.send(
    JSON.stringify({
      type: 'host_hello',
      protocol: 1,
      hostId,
      token,
      capabilities,
    }),
  );
  const ready = await nextJson(ws, (msg) => msg.type === 'host_ready');
  return { ws, ready };
}

async function connectClient(
  relay,
  hostWs,
  {
    hostId = 'host-e2ee',
    hostToken = HOST_AUTH['X-Herdr-Host-Token'],
    clientId = 'browser-1',
    capabilities = [CAPABILITY.relayE2ee],
  } = {},
) {
  const pairing = await postJson(`${relay.base}/api/pair/start`, {
    'X-Herdr-Host-Id': hostId,
    'X-Herdr-Host-Token': hostToken,
  });
  const ws = await openWebSocket(`${relay.wsBase}/ws/client`);
  const sessionStartPromise = nextJson(hostWs, (msg) => msg.type === 'session_start');
  const readyPromise = nextJson(ws, (msg) => msg.type === 'ready');
  ws.send(
    JSON.stringify({
      type: 'hello',
      protocol: 1,
      pairCode: pairing.code,
      clientId,
      cols: 80,
      rows: 24,
      capabilities,
    }),
  );
  const [sessionStart, ready] = await Promise.all([sessionStartPromise, readyPromise]);
  return { ws, sessionStart, ready, streamId: sessionStart.streamId };
}

test('ECDH P-256 + HKDF-SHA256 derives matching directional AES-256-GCM keys and 6-char SAS', async () => {
  const { hostSession, clientSession } = await createPairedSessions();

  assert.equal(hostSession.fingerprint.length, E2EE_FINGERPRINT_LENGTH);
  assert.equal(hostSession.fingerprint, clientSession.fingerprint);
  assert.match(hostSession.fingerprint, /^[2-9A-HJ-NP-Z]{6}$/);
  assert.equal(hostSession.pskBound, false);
  assert.equal(clientSession.pskBound, false);

  // Bidirectional binary frames (including empty and multi-kilobyte payloads).
  for (const sample of [
    new Uint8Array(0),
    new TextEncoder().encode('\x1b[32mhello secret world\x1b[0m'),
    new Uint8Array(64 * 1024).fill(0x5a),
  ]) {
    const encOut = await hostSession.encryptBinary(sample);
    assert.equal(encOut[0], E2EE_MAGIC_BYTE);
    assert.ok(encOut.byteLength >= E2EE_HEADER_BYTES + 16);
    const decOut = await clientSession.decryptBinary(encOut);
    assert.deepEqual(decOut, sample);

    const encIn = await clientSession.encryptBinary(sample);
    assert.equal(encIn[0], E2EE_MAGIC_BYTE);
    const decIn = await hostSession.decryptBinary(encIn);
    assert.deepEqual(decIn, sample);
  }

  // Bidirectional encrypted JSON envelopes.
  const hostMsg = { type: 'clipboard_write', text: 'sensitive-token-xyz' };
  const hostEnv = await hostSession.encryptMessage(hostMsg);
  assert.deepEqual(await clientSession.decryptMessage(hostEnv.iv, hostEnv.ciphertext), hostMsg);

  const clientMsg = { type: 'clipboard_read_reply', requestId: 'req-1', text: 'copied-secret' };
  const clientEnv = await clientSession.encryptMessage(clientMsg);
  assert.deepEqual(await hostSession.decryptMessage(clientEnv.iv, clientEnv.ciphertext), clientMsg);
});

test('directional key isolation prevents reflection and cross-channel substitution attacks', async () => {
  const { hostSession, clientSession } = await createPairedSessions();
  const payload = new TextEncoder().encode('secret');

  // Reflecting host->client binary frame back to host must fail.
  const hostBin = await hostSession.encryptBinary(payload);
  await assert.rejects(() => hostSession.decryptBinary(hostBin), /direction mismatch/i);

  // Reflecting client->host binary frame back to client must fail.
  const clientBin = await clientSession.encryptBinary(payload);
  await assert.rejects(() => clientSession.decryptBinary(clientBin), /direction mismatch/i);

  // Reflecting JSON envelope back to sender must fail.
  const hostEnv = await hostSession.encryptMessage({
    type: 'open_link',
    url: 'https://example.com',
  });
  await assert.rejects(
    () => hostSession.decryptMessage(hostEnv.iv, hostEnv.ciphertext),
    /direction mismatch/i,
  );

  // Cross-channel substitution: binary IV + ciphertext submitted as JSON e2ee_msg must fail.
  const binIv = encodeBase64Url(hostBin.subarray(1, E2EE_HEADER_BYTES));
  const binCt = encodeBase64Url(hostBin.subarray(E2EE_HEADER_BYTES));
  await assert.rejects(() => clientSession.decryptMessage(binIv, binCt), /channel mismatch/i);
});

test('tampered, plaintext, replayed, and reordered frames are rejected without poisoning state', async () => {
  const { hostSession, clientSession } = await createPairedSessions();
  const frame1 = await hostSession.encryptBinary(new TextEncoder().encode('first'));
  const frame2 = await hostSession.encryptBinary(new TextEncoder().encode('second'));
  const frame3 = await hostSession.encryptBinary(new TextEncoder().encode('third'));

  // Plaintext (missing 0xEE magic) is rejected.
  await assert.rejects(
    () =>
      clientSession.decryptBinary(
        new TextEncoder().encode('plaintext-injection-01234567890123456789'),
      ),
    /magic/i,
  );

  // Bit-flip tamper on ciphertext is rejected.
  const tampered = frame1.slice();
  tampered[tampered.length - 1] ^= 0x01;
  await assert.rejects(() => clientSession.decryptBinary(tampered));

  // Forged huge counter with bad GCM tag must fail AND NOT advance the anti-replay watermark.
  const forgedHigh = frame1.slice();
  new DataView(forgedHigh.buffer, 1, 12).setBigUint64(4, 999_999n, false);
  await assert.rejects(() => clientSession.decryptBinary(forgedHigh));

  // Legitimate frame 1 still succeeds after tampered attempts.
  assert.equal(new TextDecoder().decode(await clientSession.decryptBinary(frame1)), 'first');

  // Replaying frame 1 is rejected.
  await assert.rejects(() => clientSession.decryptBinary(frame1), /replay|out-of-order/i);

  // Receiving frame 3 then out-of-order frame 2 rejects frame 2.
  assert.equal(new TextDecoder().decode(await clientSession.decryptBinary(frame3)), 'third');
  await assert.rejects(() => clientSession.decryptBinary(frame2), /replay|out-of-order/i);

  // Same replay and tamper guarantees for JSON e2ee_msg envelopes.
  const env1 = await hostSession.encryptMessage({ type: 'clipboard_write', text: 'one' });
  const env2 = await hostSession.encryptMessage({ type: 'clipboard_write', text: 'two' });
  assert.deepEqual(await clientSession.decryptMessage(env1.iv, env1.ciphertext), {
    type: 'clipboard_write',
    text: 'one',
  });
  await assert.rejects(
    () => clientSession.decryptMessage(env1.iv, env1.ciphertext),
    /replay|out-of-order/i,
  );
  const badCt = `${env2.ciphertext.slice(0, -2)}${env2.ciphertext.endsWith('AA') ? 'BB' : 'AA'}`;
  await assert.rejects(() => clientSession.decryptMessage(env2.iv, badCt));
  // Valid env2 still decrypts after tampered env2 failed.
  assert.deepEqual(await clientSession.decryptMessage(env2.iv, env2.ciphertext), {
    type: 'clipboard_write',
    text: 'two',
  });
});

test('optional #e2ee= PSK binding prevents MITM and strips cleanly from URL hashes', async () => {
  const pskStr = generateE2eePsk();
  const pskBytes = decodeE2eePsk(pskStr);
  assert.ok(pskBytes);
  const pskId = await deriveE2eePskId(pskBytes);
  assert.equal(pskId.length, 11);

  // Matching PSK succeeds.
  const matched = await createPairedSessions({ hostPsk: pskBytes, clientPsk: pskBytes });
  assert.equal(matched.hostSession.pskBound, true);
  assert.equal(matched.clientSession.pskBound, true);
  const enc = await matched.hostSession.encryptBinary(new TextEncoder().encode('bound-secret'));
  assert.equal(
    new TextDecoder().decode(await matched.clientSession.decryptBinary(enc)),
    'bound-secret',
  );

  // MITM / missing PSK fails decryption completely.
  const mismatched = await createPairedSessions({ hostPsk: null, clientPsk: pskBytes });
  const mitmFrame = await mismatched.hostSession.encryptBinary(new TextEncoder().encode('fake'));
  await assert.rejects(() => mismatched.clientSession.decryptBinary(mitmFrame));

  // Different PSK also fails decryption.
  const otherPsk = decodeE2eePsk(generateE2eePsk());
  const wrongPsk = await createPairedSessions({ hostPsk: otherPsk, clientPsk: pskBytes });
  const wrongFrame = await wrongPsk.hostSession.encryptBinary(new TextEncoder().encode('wrong'));
  await assert.rejects(() => wrongPsk.clientSession.decryptBinary(wrongFrame));

  // URL fragment helpers append, extract, preserve other hash entries, and strip invalid values.
  const url = appendE2eeFragment('https://relay.example.com/?pairCode=ABC123', pskStr);
  assert.equal(url, `https://relay.example.com/?pairCode=ABC123#e2ee=${pskStr}`);
  assert.deepEqual(extractE2eeFragment(`#e2ee=${pskStr}`), {
    key: pskStr,
    cleanHash: '',
    hadParam: true,
  });
  assert.deepEqual(extractE2eeFragment(`#admin&e2ee=${pskStr}`), {
    key: pskStr,
    cleanHash: '#admin',
    hadParam: true,
  });
  assert.deepEqual(extractE2eeFragment('#e2ee=invalid'), {
    key: null,
    cleanHash: '',
    hadParam: true,
  });
});

test('relay blindly forwards E2EE handshake, encrypted envelopes, and binary frames with strict isolation', async (t) => {
  const relay = await startRelay(t, { maxPayloadBytes: 64 * 1024 });
  const { ws: hostWs, ready: hostReady } = await connectHost(relay);
  t.onTestFinished(() => hostWs.close());
  assert.ok(hostReady.capabilities.includes(CAPABILITY.relayE2ee));

  const winA = await connectClient(relay, hostWs, { clientId: 'win-a' });
  const winB = await connectClient(relay, hostWs, { clientId: 'win-b' });
  t.onTestFinished(() => {
    winA.ws.close();
    winB.ws.close();
  });

  assert.equal(winA.sessionStart.e2ee, true);
  assert.equal(winA.ready.e2eeSupported, true);
  assert.equal(winB.sessionStart.e2ee, true);

  // Full ECDH handshake through the live relay for winA.
  const hostKeys = await generateE2eeKeyPair();
  const clientKeys = await generateE2eeKeyPair();
  const salt = generateE2eeSalt();
  const pskStr = generateE2eePsk();
  const pskBytes = decodeE2eePsk(pskStr);
  const pskId = await deriveE2eePskId(pskBytes);

  const clientInitPromise = nextJson(winA.ws, (msg) => msg.type === 'e2ee_init');
  hostWs.send(
    JSON.stringify({
      type: 'e2ee_init',
      clientId: winA.streamId,
      publicKey: hostKeys.publicKeyBase64Url,
      salt: encodeBase64Url(salt),
    }),
  );
  const clientInit = await clientInitPromise;
  assert.equal(clientInit.publicKey, hostKeys.publicKeyBase64Url);
  assert.equal(clientInit.salt, encodeBase64Url(salt));

  // winB must never receive winA's handshake.
  await assert.rejects(
    nextJson(winB.ws, (msg) => msg.type === 'e2ee_init', 120),
    /timed out/,
  );

  const hostAckPromise = nextJson(hostWs, (msg) => msg.type === 'e2ee_ack');
  winA.ws.send(
    JSON.stringify({
      type: 'e2ee_ack',
      publicKey: clientKeys.publicKeyBase64Url,
      pskId,
    }),
  );
  const hostAck = await hostAckPromise;
  assert.equal(hostAck.clientId, winA.streamId);
  assert.equal(hostAck.publicKey, clientKeys.publicKeyBase64Url);
  assert.equal(hostAck.pskId, pskId);

  const [hostSession, clientSession] = await Promise.all([
    deriveE2eeSession({
      role: 'host',
      localKeyPair: hostKeys.keyPair,
      localPublicKey: hostKeys.publicKeyBytes,
      remotePublicKey: clientKeys.publicKeyBytes,
      salt,
      psk: pskBytes,
    }),
    deriveE2eeSession({
      role: 'client',
      localKeyPair: clientKeys.keyPair,
      localPublicKey: clientKeys.publicKeyBytes,
      remotePublicKey: hostKeys.publicKeyBytes,
      salt,
      psk: pskBytes,
    }),
  ]);
  assert.equal(hostSession.fingerprint, clientSession.fingerprint);

  // Encrypted JSON control envelope (host -> client and client -> host) forwarded blindly.
  const secretHostPayload = { type: 'clipboard_write', text: 'super-secret-password' };
  const hostEnvelope = await hostSession.encryptMessage(secretHostPayload);
  const clientMsgPromise = nextJson(winA.ws, (msg) => msg.type === 'e2ee_msg');
  hostWs.send(
    JSON.stringify({
      type: 'e2ee_msg',
      clientId: winA.streamId,
      iv: hostEnvelope.iv,
      ciphertext: hostEnvelope.ciphertext,
    }),
  );
  const relayedToClient = await clientMsgPromise;
  assert.equal(relayedToClient.iv, hostEnvelope.iv);
  assert.equal(relayedToClient.ciphertext, hostEnvelope.ciphertext);
  assert.deepEqual(
    await clientSession.decryptMessage(relayedToClient.iv, relayedToClient.ciphertext),
    secretHostPayload,
  );

  const secretClientPayload = { type: 'fs_list_request', requestId: 'req-42' };
  const clientEnvelope = await clientSession.encryptMessage(secretClientPayload);
  const hostMsgPromise = nextJson(hostWs, (msg) => msg.type === 'e2ee_msg');
  winA.ws.send(
    JSON.stringify({
      type: 'e2ee_msg',
      iv: clientEnvelope.iv,
      ciphertext: clientEnvelope.ciphertext,
    }),
  );
  const relayedToHost = await hostMsgPromise;
  assert.equal(relayedToHost.clientId, winA.streamId);
  assert.deepEqual(
    await hostSession.decryptMessage(relayedToHost.iv, relayedToHost.ciphertext),
    secretClientPayload,
  );

  // Encrypted binary frames traverse v2 stream framing opaquely.
  const encOut = await hostSession.encryptBinary(new TextEncoder().encode('top-secret-pty'));
  const clientBinPromise = nextMessage(winA.ws, (_val, isBinary) => isBinary);
  hostWs.send(
    typeof winA.sessionStart.streamIndex === 'number'
      ? packStreamFrameV2(FRAME_TYPE_OUTPUT, winA.sessionStart.streamIndex, encOut)
      : packStreamFrame('output', winA.streamId, encOut),
  );
  const clientBin = await clientBinPromise;
  assert.equal(clientBin.value[0], E2EE_MAGIC_BYTE);
  assert.equal(
    new TextDecoder().decode(await clientSession.decryptBinary(new Uint8Array(clientBin.value))),
    'top-secret-pty',
  );

  const encIn = await clientSession.encryptBinary(new TextEncoder().encode('echo secret\n'));
  const hostBinPromise = nextMessage(hostWs, (_val, isBinary) => isBinary);
  winA.ws.send(encIn);
  const hostBin = await hostBinPromise;
  const unpacked = unpackStreamFrame(hostBin.value);
  assert.equal(unpacked.payload[0], E2EE_MAGIC_BYTE);
  assert.equal(
    new TextDecoder().decode(await hostSession.decryptBinary(new Uint8Array(unpacked.payload))),
    'echo secret\n',
  );

  // Malformed or oversized E2EE payloads are dropped by the relay.
  winA.ws.send(
    JSON.stringify({ type: 'e2ee_msg', iv: 'bad-iv', ciphertext: hostEnvelope.ciphertext }),
  );
  winA.ws.send(
    JSON.stringify({ type: 'e2ee_msg', iv: hostEnvelope.iv, ciphertext: 'A'.repeat(65 * 1024) }),
  );
  await assert.rejects(
    nextJson(hostWs, (msg) => msg.type === 'e2ee_msg', 120),
    /timed out/,
  );
});

test('relay stays backwards-compatible and rejects stray E2EE frames when one peer lacks relay_e2ee', async (t) => {
  const relay = await startRelay(t);
  const { ws: hostWs } = await connectHost(relay, {
    capabilities: [CAPABILITY.binaryFrameV2, CAPABILITY.relayE2ee],
  });
  t.onTestFinished(() => hostWs.close());

  // Legacy browser does NOT advertise relay_e2ee.
  const legacy = await connectClient(relay, hostWs, {
    clientId: 'legacy-browser',
    capabilities: [CAPABILITY.hostHandoff],
  });
  t.onTestFinished(() => legacy.ws.close());

  assert.equal(legacy.sessionStart.e2ee, undefined);
  assert.equal(legacy.ready.e2eeSupported, undefined);

  // Stray E2EE init/msg on non-E2EE session must be dropped.
  const hostKeys = await generateE2eeKeyPair();
  hostWs.send(
    JSON.stringify({
      type: 'e2ee_init',
      clientId: legacy.streamId,
      publicKey: hostKeys.publicKeyBase64Url,
      salt: encodeBase64Url(generateE2eeSalt()),
    }),
  );
  await assert.rejects(
    nextJson(legacy.ws, (msg) => msg.type === 'e2ee_init', 120),
    /timed out/,
  );

  // Plaintext binary frames continue working untouched.
  const clientBinPromise = nextMessage(legacy.ws, (_val, isBinary) => isBinary);
  hostWs.send(
    packStreamFrameV2(FRAME_TYPE_OUTPUT, legacy.sessionStart.streamIndex, Buffer.from('legacy-ok')),
  );
  const received = await clientBinPromise;
  assert.equal(Buffer.from(received.value).toString('utf8'), 'legacy-ok');
});

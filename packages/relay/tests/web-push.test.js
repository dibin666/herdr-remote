import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { loadRelayConfig } from '../src/relay-config';
import { RelayServer } from '../src/relay-server';
import { sweep } from '../src/server/maintenance';
import {
  PUSH_COOLDOWN_MS,
  WebPushService,
  detectAgentAttentionTransition,
  resolvePushEnabled,
  validatePushEndpoint,
} from '../src/server/web-push';
import {
  createVapidAuthHeader,
  createVapidJwt,
  encryptWebPushPayload,
  generateVapidKeyPair,
  validateVapidKeyPair,
} from '../src/server/web-push-crypto';
import { nextMessage, openWebSocket, postJson, relayConfig as baseConfig } from './helpers.js';

/** Generate a realistic browser PushSubscription keyset (P-256 keypair + 16-byte auth secret). */
function createDeviceSubscriptionKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    privateKey: ecdh.getPrivateKey(),
    publicKey: ecdh.getPublicKey(),
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: auth.toString('base64url'),
    authBytes: auth,
  };
}

/**
 * Independent RFC 8291 + RFC 8188 decryptor using raw HMAC-SHA256 HKDF-Extract/Expand
 * (deliberately not calling `crypto.hkdfSync`) to cross-check encryption byte-for-byte.
 */
function decryptAes128GcmPayload(body, uaPrivateKey, authSecret) {
  assert.ok(body.length >= 86 + 1 + 16, 'ciphertext shorter than RFC 8188 minimum');
  const salt = body.subarray(0, 16);
  const recordSize = body.readUInt32BE(16);
  const keyIdLen = body[20];
  assert.equal(keyIdLen, 65);
  const asPublicKey = body.subarray(21, 86);
  assert.equal(asPublicKey[0], 0x04);
  const encryptedRecord = body.subarray(86);
  assert.ok(encryptedRecord.length <= recordSize);

  const uaEcdh = crypto.createECDH('prime256v1');
  uaEcdh.setPrivateKey(uaPrivateKey);
  const uaPublicKey = uaEcdh.getPublicKey();
  const sharedSecret = uaEcdh.computeSecret(asPublicKey);

  // RFC 8291 Section 3.3
  const prkKey = crypto.createHmac('sha256', authSecret).update(sharedSecret).digest();
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'),
    uaPublicKey,
    asPublicKey,
    Buffer.from([0x01]),
  ]);
  const ikm = crypto.createHmac('sha256', prkKey).update(keyInfo).digest();

  // RFC 8291 Section 3.4
  const prk = crypto.createHmac('sha256', salt).update(ikm).digest();
  const cek = crypto
    .createHmac('sha256', prk)
    .update(
      Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), Buffer.from([0x01])]),
    )
    .digest()
    .subarray(0, 16);
  const nonce = crypto
    .createHmac('sha256', prk)
    .update(Buffer.concat([Buffer.from('Content-Encoding: nonce\0', 'utf8'), Buffer.from([0x01])]))
    .digest()
    .subarray(0, 12);

  const ciphertext = encryptedRecord.subarray(0, encryptedRecord.length - 16);
  const authTag = encryptedRecord.subarray(encryptedRecord.length - 16);
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(authTag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  // Strip trailing zero padding and verify 0x02 final-record delimiter.
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end -= 1;
  assert.equal(padded[end], 0x02, 'missing RFC 8188 final-record delimiter 0x02');
  return padded.subarray(0, end);
}

/** Verify an RFC 8292 ES256 VAPID JWT against its uncompressed P-256 public key. */
function verifyVapidJwt(jwt, publicKeyBase64Url) {
  const parts = jwt.split('.');
  assert.equal(parts.length, 3);
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  const sig = Buffer.from(sigB64, 'base64url');
  assert.equal(sig.length, 64, 'ES256 JWT signature must be 64-byte raw IEEE P1363');

  const pubBytes = Buffer.from(publicKeyBase64Url, 'base64url');
  assert.equal(pubBytes.length, 65);
  assert.equal(pubBytes[0], 0x04);
  const publicKey = crypto.createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: pubBytes.subarray(1, 33).toString('base64url'),
      y: pubBytes.subarray(33, 65).toString('base64url'),
    },
    format: 'jwk',
  });
  const valid = crypto.verify(
    'sha256',
    Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    sig,
  );
  return { valid, header, payload };
}

/** Pair a device with a connected host and return its host WS, device token, and deviceId. */
async function pairDevice(base, wsBase, hostId, hostToken, hostname = 'workstation-1') {
  const hostWs = await openWebSocket(`${wsBase}/ws/host`);
  hostWs.send(
    JSON.stringify({
      type: 'host_hello',
      protocol: 1,
      hostId,
      token: hostToken,
      hostname,
      platform: 'linux',
      arch: 'x64',
    }),
  );
  await nextMessage(hostWs, (msg) => msg.type === 'host_ready');

  const pairing = await postJson(`${base}/api/pair/start`, {
    'X-Herdr-Host-Id': hostId,
    'X-Herdr-Host-Token': hostToken,
  });
  const clientWs = await openWebSocket(`${wsBase}/ws/client`);
  const pairedPromise = nextMessage(clientWs, (msg) => msg.type === 'paired');
  const readyPromise = nextMessage(clientWs, (msg) => msg.type === 'ready');
  clientWs.send(
    JSON.stringify({
      type: 'hello',
      protocol: 1,
      pairCode: pairing.code,
      clientId: `client-${hostId}`,
      cols: 80,
      rows: 24,
    }),
  );
  const paired = (await pairedPromise).value;
  await readyPromise;
  clientWs.close();
  return { hostWs, token: paired.token, deviceId: paired.deviceId };
}

test('RFC 8292 VAPID JWT signs and verifies with ES256 IEEE P1363 encoding', () => {
  const keyPair = generateVapidKeyPair();
  assert.ok(validateVapidKeyPair(keyPair.publicKey, keyPair.privateKey));

  const otherPair = generateVapidKeyPair();
  assert.equal(validateVapidKeyPair(keyPair.publicKey, otherPair.privateKey), null);

  const nowSec = 1_750_000_000;
  const authHeader = createVapidAuthHeader({
    audience: 'https://fcm.googleapis.com',
    subject: 'mailto:ops@example.com',
    keyPair,
    ttlSec: 3_600,
    nowSec,
  });
  const match = /^vapid t=([^,\s]+), k=([^\s]+)$/.exec(authHeader);
  assert.ok(match, 'Authorization header must match RFC 8292 vapid scheme');
  const [, jwt, advertisedKey] = match;
  assert.equal(advertisedKey, keyPair.publicKey);

  const verified = verifyVapidJwt(jwt, advertisedKey);
  assert.equal(verified.valid, true);
  assert.deepEqual(verified.header, { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(verified.payload, {
    aud: 'https://fcm.googleapis.com',
    exp: nowSec + 3_600,
    sub: 'mailto:ops@example.com',
  });

  // Wrong public key or tampered payload fails verification.
  assert.equal(verifyVapidJwt(jwt, otherPair.publicKey).valid, false);
  const tampered = createVapidJwt({
    audience: 'https://fcm.googleapis.com',
    subject: 'https://relay.example.com',
    keyPair,
    nowSec,
  }).replace(/^([^.]+\.)([^.]+)/, '$1eyJhdWQiOiJodHRwczovL2V2aWwuZXhhbXBsZSJ9');
  assert.equal(verifyVapidJwt(tampered, keyPair.publicKey).valid, false);
});

test('RFC 8291 aes128gcm payload encryption round-trips cleanly with independent HMAC HKDF decryptor', () => {
  const device = createDeviceSubscriptionKeys();
  const message = JSON.stringify({
    title: 'Herdr Remote · devbox',
    body: 'claude is waiting for input (中文通知)',
    tag: 'herdr-agents-host-1',
    url: '/',
    hostId: 'host-1',
  });

  const encrypted = encryptWebPushPayload({
    plaintext: message,
    p256dh: device.p256dh,
    auth: device.auth,
  });

  const decrypted = decryptAes128GcmPayload(encrypted, device.privateKey, device.authBytes);
  assert.equal(decrypted.toString('utf8'), message);

  // Mutating a single ciphertext byte must fail AES-GCM authentication.
  const corrupted = Buffer.from(encrypted);
  corrupted[corrupted.length - 1] ^= 0x01;
  assert.throws(() => decryptAes128GcmPayload(corrupted, device.privateKey, device.authBytes));
});

test('push endpoint validator enforces HTTPS and blocks private, loopback, link-local and local SSRF targets', () => {
  const blocked = [
    'http://fcm.googleapis.com/fcm/send/abc',
    'ftp://fcm.googleapis.com/push',
    'https://user:pass@fcm.googleapis.com/push',
    'https://localhost/push',
    'https://sub.localhost/push',
    'https://workstation.local/push',
    'https://metadata.internal/push',
    'https://127.0.0.1/push',
    'https://127.1/push',
    'https://10.0.0.5/push',
    'https://172.16.0.1/push',
    'https://192.168.1.10/push',
    'https://169.254.169.254/latest/meta-data/',
    'https://100.64.0.1/push',
    'https://0.0.0.0/push',
    'https://224.0.0.1/push',
    'https://[::1]/push',
    'https://[::]/push',
    'https://[::ffff:127.0.0.1]/push',
    'https://[::ffff:169.254.169.254]/push',
    'https://[fe80::1]/push',
    'https://[fc00::1]/push',
    'https://[fd12:3456:789a::1]/push',
  ];
  for (const endpoint of blocked) {
    const result = validatePushEndpoint(endpoint);
    assert.equal(result.ok, false, `expected SSRF endpoint to be blocked: ${endpoint}`);
  }

  const allowed = [
    'https://fcm.googleapis.com/fcm/send/token-123',
    'https://updates.push.services.mozilla.com/wpush/v2/token-456',
    'https://web.push.apple.com/token-789',
    'https://203.0.113.42/push',
  ];
  for (const endpoint of allowed) {
    const result = validatePushEndpoint(endpoint);
    assert.equal(result.ok, true, `expected valid public HTTPS endpoint to pass: ${endpoint}`);
  }
});

test('relay config parses push settings and resolves default pushEnabled cleanly', () => {
  const customKeys = generateVapidKeyPair();
  const loaded = loadRelayConfig({
    env: {
      RELAY_PUSH_ENABLED: 'true',
      RELAY_VAPID_PUBLIC_KEY: customKeys.publicKey,
      RELAY_VAPID_PRIVATE_KEY: customKeys.privateKey,
      RELAY_VAPID_SUBJECT: 'mailto:admin@example.com',
    },
  });
  assert.equal(loaded.config.relay.pushEnabled, true);
  assert.equal(loaded.config.relay.vapidPublicKey, customKeys.publicKey);
  assert.equal(loaded.config.relay.vapidPrivateKey, customKeys.privateKey);
  assert.equal(loaded.config.relay.vapidSubject, 'mailto:admin@example.com');

  assert.equal(resolvePushEnabled('remote', 'https://relay.example.com', null), true);
  assert.equal(resolvePushEnabled('remote', 'http://127.0.0.1:8787', null), false);
  assert.equal(resolvePushEnabled('local', 'https://relay.example.com', null), false);
  assert.equal(resolvePushEnabled('local', 'http://127.0.0.1:8787', true), true);
  assert.equal(resolvePushEnabled('remote', 'https://relay.example.com', false), false);
});

test('VAPID keys persist across restarts and HTTP API enforces device auth, SSRF checks, unsubscribe and revocation cleanup', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-remote-push-api-'));
  const stateFile = path.join(dir, 'auth.json');
  const relayCfg = baseConfig();
  relayCfg.relay.pushEnabled = true;
  const adminToken = 'relay-admin-secret-token';
  const relay = new RelayServer(relayCfg, { stateFile, adminToken });
  const address = await relay.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;
  const wsBase = `ws://127.0.0.1:${address.port}`;
  t.onTestFinished(async () => {
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Unauthenticated callers are rejected.
  assert.equal((await fetch(`${base}/api/push/vapid-key`)).status, 401);
  assert.equal((await fetch(`${base}/api/push/subscribe`, { method: 'POST' })).status, 401);
  assert.equal((await fetch(`${base}/api/push/subscribe`, { method: 'DELETE' })).status, 401);

  const { hostWs, token, deviceId } = await pairDevice(
    base,
    wsBase,
    'host-push-1',
    'host-token-push-123456789',
  );
  t.onTestFinished(() => hostWs.close());

  // Host tokens alone are not device tokens and cannot access push endpoints.
  const hostOnly = await fetch(`${base}/api/push/vapid-key`, {
    headers: {
      'X-Herdr-Host-Id': 'host-push-1',
      'X-Herdr-Host-Token': 'host-token-push-123456789',
    },
  });
  assert.equal(hostOnly.status, 401);

  const keyRes = await fetch(`${base}/api/push/vapid-key`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(keyRes.status, 200);
  const keyBody = await keyRes.json();
  assert.equal(keyBody.ok, true);
  assert.equal(keyBody.enabled, true);
  assert.equal(Buffer.from(keyBody.publicKey, 'base64url').length, 65);

  // SSRF endpoint rejected with 400.
  const keys = createDeviceSubscriptionKeys();
  const ssrfRes = await fetch(`${base}/api/push/subscribe`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      endpoint: 'https://169.254.169.254/latest/meta-data/',
      keys: { p256dh: keys.p256dh, auth: keys.auth },
    }),
  });
  assert.equal(ssrfRes.status, 400);

  // Valid subscription succeeds.
  const subRes = await fetch(`${base}/api/push/subscribe`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      endpoint: 'https://fcm.googleapis.com/fcm/send/device-sub-1',
      keys: { p256dh: keys.p256dh, auth: keys.auth },
    }),
  });
  assert.equal(subRes.status, 200);
  assert.deepEqual(await subRes.json(), { ok: true, subscribed: true });
  assert.equal(relay.webPush.getHostSubscriptions('host-push-1').length, 1);

  // Restarting with the same state directory reuses the same VAPID public key and subscription.
  const reloaded = new WebPushService({
    enabled: true,
    stateFile: path.join(dir, 'relay-push.json'),
    publicUrl: 'https://relay.example.com',
  });
  assert.equal(reloaded.publicKey, keyBody.publicKey);
  assert.equal(reloaded.getHostSubscriptions('host-push-1').length, 1);

  // DELETE /api/push/subscribe removes the subscription.
  const delRes = await fetch(`${base}/api/push/subscribe`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(delRes.status, 200);
  assert.deepEqual(await delRes.json(), { ok: true, subscribed: false });
  assert.equal(relay.webPush.getHostSubscriptions('host-push-1').length, 0);

  // Re-subscribe, then revoke device via admin API -> subscription must be removed too.
  await fetch(`${base}/api/push/subscribe`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      endpoint: 'https://fcm.googleapis.com/fcm/send/device-sub-2',
      keys: { p256dh: keys.p256dh, auth: keys.auth },
    }),
  });
  assert.equal(relay.webPush.getHostSubscriptions('host-push-1').length, 1);

  const revokeRes = await fetch(`${base}/api/admin/devices/${encodeURIComponent(deviceId)}`, {
    method: 'DELETE',
    headers: { 'X-Relay-Admin-Token': adminToken },
  });
  assert.equal(revokeRes.status, 200);
  assert.equal(relay.webPush.getHostSubscriptions('host-push-1').length, 0);
});

test('agent_status transitions trigger encrypted Web Push, obey cooldown, isolate hosts, and auto-clean 410 endpoints', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-remote-push-trigger-'));
  const stateFile = path.join(dir, 'auth.json');

  // Local mock push service over HTTP (enabled via test-only allowPrivatePushForTest)
  const received = [];
  let nextPushStatus = 201;
  const mockPushServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks),
      });
      res.writeHead(nextPushStatus);
      res.end();
    });
  });
  await new Promise((resolve) => mockPushServer.listen(0, '127.0.0.1', resolve));
  const pushPort = mockPushServer.address().port;

  const relayCfg = baseConfig();
  relayCfg.relay.pushEnabled = true;
  const relay = new RelayServer(relayCfg, {
    stateFile,
    allowPrivatePushForTest: true,
    pushCooldownMs: PUSH_COOLDOWN_MS,
  });
  const address = await relay.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;
  const wsBase = `ws://127.0.0.1:${address.port}`;
  t.onTestFinished(async () => {
    await relay.close();
    await new Promise((resolve) => mockPushServer.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const host1 = await pairDevice(base, wsBase, 'host-1', 'host-1-token-123456789', 'devbox');
  const host2 = await pairDevice(base, wsBase, 'host-2', 'host-2-token-123456789', 'otherbox');
  t.onTestFinished(() => {
    host1.hostWs.close();
    host2.hostWs.close();
  });

  const deviceKeys = createDeviceSubscriptionKeys();
  const subRes = await fetch(`${base}/api/push/subscribe`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${host1.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      endpoint: `http://127.0.0.1:${pushPort}/push/dev1`,
      keys: { p256dh: deviceKeys.p256dh, auth: deviceKeys.auth },
    }),
  });
  assert.equal(subRes.status, 200);

  const sendAgentStatus = (ws, agents, counts) => {
    ws.send(
      JSON.stringify({
        type: 'agent_status',
        focusedPaneId: agents[0]?.paneId ?? null,
        focusedAgent: agents[0]?.agent ?? null,
        counts,
        total: agents.length,
        agents,
      }),
    );
  };

  // First report after host connects must not trigger a push.
  sendAgentStatus(
    host1.hostWs,
    [
      {
        paneId: 'p1',
        workspaceId: 'w1',
        agent: 'claude',
        title: 'claude',
        status: 'blocked',
        focused: true,
      },
    ],
    { blocked: 1 },
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(received.length, 0);

  // Transition to working does not trigger a push.
  sendAgentStatus(
    host1.hostWs,
    [
      {
        paneId: 'p1',
        workspaceId: 'w1',
        agent: 'claude',
        title: 'claude',
        status: 'working',
        focused: true,
      },
    ],
    { working: 1 },
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(received.length, 0);

  // Transition to host-2 must NOT notify host-1's device.
  sendAgentStatus(
    host2.hostWs,
    [
      {
        paneId: 'p9',
        workspaceId: 'w9',
        agent: 'codex',
        title: 'codex',
        status: 'working',
        focused: true,
      },
    ],
    { working: 1 },
  );
  sendAgentStatus(
    host2.hostWs,
    [
      {
        paneId: 'p9',
        workspaceId: 'w9',
        agent: 'codex',
        title: 'codex',
        status: 'blocked',
        focused: true,
      },
    ],
    { blocked: 1 },
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(received.length, 0);

  // Transition working -> blocked on host-1 triggers an encrypted VAPID Web Push!
  sendAgentStatus(
    host1.hostWs,
    [
      {
        paneId: 'p1',
        workspaceId: 'w1',
        agent: 'claude',
        title: 'claude',
        status: 'blocked',
        focused: true,
      },
    ],
    { blocked: 1 },
  );
  const deadline = Date.now() + 3_000;
  while (received.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(received.length, 1);

  const delivered = received[0];
  assert.equal(delivered.url, '/push/dev1');
  assert.equal(delivered.headers['content-encoding'], 'aes128gcm');
  assert.equal(delivered.headers['content-type'], 'application/octet-stream');
  assert.equal(delivered.headers.urgency, 'high');
  assert.ok(Number(delivered.headers.ttl) > 0);

  // Verify VAPID signature and decrypt payload end-to-end.
  const vapidMatch = /^vapid t=([^,\s]+), k=([^\s]+)$/.exec(delivered.headers.authorization || '');
  assert.ok(vapidMatch);
  assert.equal(vapidMatch[2], relay.webPush.publicKey);
  const jwtCheck = verifyVapidJwt(vapidMatch[1], relay.webPush.publicKey);
  assert.equal(jwtCheck.valid, true);
  assert.equal(jwtCheck.payload.aud, `http://127.0.0.1:${pushPort}`);

  const decrypted = JSON.parse(
    decryptAes128GcmPayload(delivered.body, deviceKeys.privateKey, deviceKeys.authBytes).toString(
      'utf8',
    ),
  );
  assert.equal(decrypted.title, 'Herdr Remote · devbox');
  assert.equal(decrypted.body, 'claude is waiting for input');
  assert.equal(decrypted.tag, 'herdr-agents-host-1');
  assert.equal(decrypted.url, '/');
  assert.equal(decrypted.hostId, 'host-1');

  // Immediate follow-up done transition is suppressed by the 15s per-host cooldown.
  sendAgentStatus(
    host1.hostWs,
    [
      {
        paneId: 'p1',
        workspaceId: 'w1',
        agent: 'claude',
        title: 'claude',
        status: 'blocked',
        focused: true,
      },
      {
        paneId: 'p2',
        workspaceId: 'w1',
        agent: 'codex',
        title: 'codex',
        status: 'done',
        focused: false,
      },
    ],
    { blocked: 1, done: 1 },
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(received.length, 1);

  // Once cooldown expires, a 410 Gone response removes the subscription automatically.
  nextPushStatus = 410;
  const previousStatus = {
    type: 'agent_status',
    counts: { working: 1 },
    total: 1,
    agents: [
      {
        paneId: 'p1',
        workspaceId: 'w1',
        agent: 'claude',
        title: 'claude',
        status: 'working',
        focused: true,
      },
    ],
  };
  const nextStatus = {
    type: 'agent_status',
    counts: { done: 1 },
    total: 1,
    agents: [
      {
        paneId: 'p1',
        workspaceId: 'w1',
        agent: 'claude',
        title: 'claude',
        status: 'done',
        focused: true,
      },
    ],
  };
  const result = await relay.webPush.notifyAgentStatus(
    { id: 'host-1', hostname: 'devbox' },
    previousStatus,
    nextStatus,
    Date.now() + PUSH_COOLDOWN_MS + 1_000,
  );
  assert.equal(result.attempted, 1);
  assert.equal(result.removed, 1);
  assert.equal(relay.webPush.getHostSubscriptions('host-1').length, 0);

  // Orphaned subscriptions whose devices expired are also pruned during sweep.
  relay.webPush.subscribe({
    deviceId: 'device-expired-ghost',
    hostId: 'host-1',
    endpoint: `http://127.0.0.1:${pushPort}/push/ghost`,
    keys: { p256dh: deviceKeys.p256dh, auth: deviceKeys.auth },
  });
  assert.equal(relay.webPush.getHostSubscriptions('host-1').length, 1);
  sweep(relay);
  assert.equal(relay.webPush.getHostSubscriptions('host-1').length, 0);
});

test('PWA manifest MIME type and CSP worker/manifest directives are served properly', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-remote-pwa-http-'));
  const publicDir = path.join(dir, 'public');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(
    path.join(publicDir, 'manifest.webmanifest'),
    JSON.stringify({ name: 'Herdr Remote' }),
  );
  fs.writeFileSync(path.join(publicDir, 'sw.js'), 'self.addEventListener("install", () => {});');

  const relay = new RelayServer(baseConfig(), {
    stateFile: path.join(dir, 'auth.json'),
    publicDir,
  });
  const address = await relay.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;
  t.onTestFinished(async () => {
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const manifestRes = await fetch(`${base}/manifest.webmanifest`);
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.headers.get('content-type'), 'application/manifest+json');
  const csp = manifestRes.headers.get('content-security-policy') || '';
  assert.match(csp, /manifest-src 'self'/);
  assert.match(csp, /worker-src 'self'/);

  const swRes = await fetch(`${base}/sw.js`);
  assert.equal(swRes.status, 200);
  assert.equal(swRes.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(swRes.headers.get('cache-control'), 'no-cache');
});

test('detectAgentAttentionTransition prioritizes blocked over done and stays silent on unchanged status', () => {
  const mk = (agents, counts) => ({ type: 'agent_status', agents, counts, total: agents.length });
  const initial = mk(
    [
      {
        paneId: 'p1',
        workspaceId: 'w1',
        agent: 'claude',
        title: null,
        status: 'blocked',
        focused: false,
      },
    ],
    { blocked: 1 },
  );
  assert.equal(detectAgentAttentionTransition(null, initial), null);
  assert.equal(detectAgentAttentionTransition(initial, initial), null);

  const both = mk(
    [
      {
        paneId: 'p1',
        workspaceId: 'w1',
        agent: 'claude',
        title: null,
        status: 'done',
        focused: false,
      },
      {
        paneId: 'p2',
        workspaceId: 'w1',
        agent: 'codex',
        title: null,
        status: 'blocked',
        focused: false,
      },
    ],
    { done: 1, blocked: 1 },
  );
  const transition = detectAgentAttentionTransition(
    mk(
      [
        {
          paneId: 'p1',
          workspaceId: 'w1',
          agent: 'claude',
          title: null,
          status: 'working',
          focused: false,
        },
        {
          paneId: 'p2',
          workspaceId: 'w1',
          agent: 'codex',
          title: null,
          status: 'working',
          focused: false,
        },
      ],
      { working: 2 },
    ),
    both,
  );
  assert.deepEqual(transition, { level: 'blocked', count: 1, agentName: 'codex' });
});

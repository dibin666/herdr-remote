import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { CAPABILITY, PANE_REPLY_MAX_CHARS, sanitizePaneReplyText } from '../dist/protocol/index.js';
import { RelayServer } from '../dist/relay-server.js';
import { nextMessage, openWebSocket, postJson, relayConfig } from './helpers.js';

test('sanitizePaneReplyText keeps printable text and newlines, strips controls, and clamps to 500 chars', () => {
  assert.equal(sanitizePaneReplyText('1'), '1');
  assert.equal(sanitizePaneReplyText('yes, run tests\nplease'), 'yes, run tests\nplease');
  assert.equal(sanitizePaneReplyText('line1\r\nline2'), 'line1\nline2');
  assert.equal(sanitizePaneReplyText('ok\x00\x03\x07\x1b[31m\x7f\u009b!'), 'ok[31m!');
  assert.equal(sanitizePaneReplyText('你好世界 🚀'), '你好世界 🚀');
  assert.equal(sanitizePaneReplyText(''), null);
  assert.equal(sanitizePaneReplyText('\x00\x03\x1b'), null);
  assert.equal(sanitizePaneReplyText(null), null);
  assert.equal(sanitizePaneReplyText(42), null);

  const clamped = sanitizePaneReplyText('a'.repeat(PANE_REPLY_MAX_CHARS + 100));
  assert.equal(clamped?.length, PANE_REPLY_MAX_CHARS);

  // Astral code points are never split mid-surrogate at the 500-char boundary.
  const withEmoji = `${'x'.repeat(PANE_REPLY_MAX_CHARS - 1)}🚀trailing`;
  const clampedEmoji = sanitizePaneReplyText(withEmoji);
  assert.equal([...clampedEmoji].length, PANE_REPLY_MAX_CHARS);
  assert.equal(clampedEmoji.endsWith('🚀'), true);
});

test('pane_action reply validates, sanitizes, and enforces pane_reply capability across ready and handoff', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-remote-relay-pane-reply-'));
  const relay = new RelayServer(relayConfig(), { stateFile: path.join(directory, 'auth.json') });
  const address = await relay.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;
  const wsBase = `ws://127.0.0.1:${address.port}`;
  t.onTestFinished(async () => {
    await relay.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function pairHost(hostId, capabilities) {
    const host = await openWebSocket(`${wsBase}/ws/host`);
    const received = [];
    host.on('message', (data, isBinary) => {
      if (!isBinary) received.push(JSON.parse(data.toString()));
    });
    const token = `${hostId}-token-123456789`;
    host.send(JSON.stringify({ type: 'host_hello', protocol: 1, hostId, token, capabilities }));
    await nextMessage(host, (message) => message.type === 'host_ready');

    const pairing = await postJson(`${base}/api/pair/start`, {
      'X-Herdr-Host-Id': hostId,
      'X-Herdr-Host-Token': token,
    });
    const sessionStart = nextMessage(host, (message) => message.type === 'session_start');
    const client = await openWebSocket(`${wsBase}/ws/client`);
    const ready = nextMessage(client, (message) => message.type === 'ready');
    client.send(
      JSON.stringify({
        type: 'hello',
        protocol: 1,
        pairCode: pairing.code,
        clientId: `${hostId}-device`,
        cols: 80,
        rows: 24,
        capabilities: [CAPABILITY.hostHandoff],
      }),
    );
    const { value: readyMessage } = await ready;
    const { value: started } = await sessionStart;
    t.onTestFinished(() => {
      client.close();
      host.close();
    });
    return { host, token, received, client, readyMessage, started };
  }

  // Modern host advertising both pane_actions and pane_reply.
  const modern = await pairHost('host-reply', [
    CAPABILITY.hostHandoff,
    CAPABILITY.paneActions,
    CAPABILITY.paneReply,
  ]);
  assert.equal(modern.readyMessage.paneActionsSupported, true);
  assert.equal(modern.readyMessage.paneReplySupported, true);

  const firstForward = nextMessage(modern.host, (message) => message.type === 'pane_action');
  modern.client.send(
    JSON.stringify({
      type: 'pane_action',
      streamId: 'spoofed-stream',
      paneId: 'w1:p3',
      action: 'reply',
      text: '2\x00\x1b',
    }),
  );
  const { value: firstAction } = await firstForward;
  assert.equal(firstAction.streamId, modern.started.streamId);
  assert.equal(firstAction.clientId, modern.started.streamId);
  assert.equal(firstAction.paneId, 'w1:p3');
  assert.equal(firstAction.action, 'reply');
  assert.equal(firstAction.text, '2');
  assert.equal(firstAction.submit, true);

  // Explicit submit: false and oversized text clamping.
  const secondForward = nextMessage(modern.host, (message) => message.type === 'pane_action');
  modern.client.send(
    JSON.stringify({
      type: 'pane_action',
      paneId: 'w1:p3',
      action: 'reply',
      text: `${'z'.repeat(PANE_REPLY_MAX_CHARS + 20)}`,
      submit: false,
    }),
  );
  const { value: secondAction } = await secondForward;
  assert.equal(secondAction.text.length, PANE_REPLY_MAX_CHARS);
  assert.equal(secondAction.submit, false);

  // Invalid reply payloads (empty, controls-only, non-string, missing paneId) are dropped.
  modern.client.send(JSON.stringify({ type: 'pane_action', paneId: 'w1:p3', action: 'reply' }));
  modern.client.send(
    JSON.stringify({ type: 'pane_action', paneId: 'w1:p3', action: 'reply', text: '' }),
  );
  modern.client.send(
    JSON.stringify({ type: 'pane_action', paneId: 'w1:p3', action: 'reply', text: '\x00\x1b' }),
  );
  modern.client.send(
    JSON.stringify({ type: 'pane_action', paneId: 99, action: 'reply', text: '1' }),
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(modern.received.filter((message) => message.type === 'pane_action').length, 2);

  // Host reconnect without pane_reply updates session_restarted.paneReplySupported to false.
  const replacement = await openWebSocket(`${wsBase}/ws/host`);
  t.onTestFinished(() => replacement.close());
  const restarted = nextMessage(modern.client, (message) => message.type === 'session_restarted');
  replacement.send(
    JSON.stringify({
      type: 'host_hello',
      protocol: 1,
      hostId: 'host-reply',
      token: modern.token,
      capabilities: [CAPABILITY.hostHandoff, CAPABILITY.paneActions],
    }),
  );
  const { value: restartedMsg } = await restarted;
  assert.equal(restartedMsg.paneActionsSupported, true);
  assert.equal(restartedMsg.paneReplySupported, false);

  // Older host supporting pane_actions but not pane_reply rejects reply with pane_actions_unsupported.
  const mid = await pairHost('host-mid', [CAPABILITY.paneActions]);
  assert.equal(mid.readyMessage.paneActionsSupported, true);
  assert.equal(mid.readyMessage.paneReplySupported, false);
  const refusedMid = nextMessage(mid.client, (message) => message.type === 'error');
  mid.client.send(
    JSON.stringify({ type: 'pane_action', paneId: 'w1:p1', action: 'reply', text: '1' }),
  );
  assert.equal((await refusedMid).value.code, 'pane_actions_unsupported');
  assert.equal(
    mid.received.some((message) => message.type === 'pane_action'),
    false,
  );

  // Viewer cannot send reply actions either.
  for (const client of relay.clients.values()) {
    if (client.browserClientId === 'host-mid-device') client.role = 'viewer';
  }
  const refusedViewer = nextMessage(mid.client, (message) => message.type === 'error');
  mid.client.send(
    JSON.stringify({ type: 'pane_action', paneId: 'w1:p1', action: 'reply', text: '1' }),
  );
  assert.equal((await refusedViewer).value.code, 'controller_required');
});

test('GET /api/status exposes sanitized host agentStatus counts scoped to the device host only', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-remote-relay-agent-http-'));
  const relay = new RelayServer(relayConfig(), { stateFile: path.join(directory, 'auth.json') });
  const address = await relay.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;
  const wsBase = `ws://127.0.0.1:${address.port}`;
  t.onTestFinished(async () => {
    await relay.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function connectAndPair(hostId) {
    const token = `${hostId}-token-123456789`;
    const host = await openWebSocket(`${wsBase}/ws/host`);
    host.send(JSON.stringify({ type: 'host_hello', protocol: 1, hostId, token }));
    await nextMessage(host, (message) => message.type === 'host_ready');
    const pairing = await postJson(`${base}/api/pair/start`, {
      'X-Herdr-Host-Id': hostId,
      'X-Herdr-Host-Token': token,
    });
    const client = await openWebSocket(`${wsBase}/ws/client`);
    const paired = nextMessage(client, (message) => message.type === 'paired');
    client.send(
      JSON.stringify({
        type: 'hello',
        protocol: 1,
        pairCode: pairing.code,
        clientId: `${hostId}-browser`,
        cols: 80,
        rows: 24,
      }),
    );
    const { value: pairedMsg } = await paired;
    t.onTestFinished(() => {
      client.close();
      host.close();
    });
    return { host, client, deviceToken: pairedMsg.token };
  }

  const hostA = await connectAndPair('host-alpha');
  const hostB = await connectAndPair('host-beta');

  // Before reporting any agent_status, agentStatus is absent.
  const initialRes = await fetch(`${base}/api/status`, {
    headers: { Authorization: `Bearer ${hostA.deviceToken}` },
  });
  assert.equal(initialRes.status, 200);
  const initialBody = await initialRes.json();
  assert.equal(initialBody.hosts.length, 1);
  assert.equal(initialBody.hosts[0].id, 'host-alpha');
  assert.equal(initialBody.hosts[0].agentStatus, undefined);

  // Each host reports its own agent status; arbitrary keys and raw pane details are stripped.
  const aSeen = nextMessage(hostA.client, (message) => message.type === 'agent_status');
  hostA.host.send(
    JSON.stringify({
      type: 'agent_status',
      counts: { blocked: 2, done: 1, working: 3, bogusKey: 99 },
      total: 6,
      agents: [
        {
          paneId: 'w1:p1',
          workspaceId: 'secret-repo',
          agent: 'claude',
          title: 'Private terminal title',
          status: 'blocked',
          focused: true,
        },
      ],
    }),
  );
  await aSeen;

  const bSeen = nextMessage(hostB.client, (message) => message.type === 'agent_status');
  hostB.host.send(
    JSON.stringify({
      type: 'agent_status',
      counts: { blocked: 0, done: 4 },
      total: 4,
      agents: [],
    }),
  );
  await bSeen;

  // Device token for host-alpha sees only host-alpha's summary, never host-beta or pane titles.
  const statusARes = await fetch(`${base}/api/status`, {
    headers: { Authorization: `Bearer ${hostA.deviceToken}` },
  });
  const statusA = await statusARes.json();
  assert.equal(statusA.hosts.length, 1);
  assert.equal(statusA.hosts[0].id, 'host-alpha');
  assert.deepEqual(statusA.hosts[0].agentStatus, {
    counts: { blocked: 2, done: 1, working: 3 },
    total: 6,
  });
  assert.equal(Object.hasOwn(statusA.hosts[0].agentStatus, 'agents'), false);

  // Device token for host-beta sees only host-beta's summary.
  const statusBRes = await fetch(`${base}/api/status`, {
    headers: { Authorization: `Bearer ${hostB.deviceToken}` },
  });
  const statusB = await statusBRes.json();
  assert.equal(statusB.hosts.length, 1);
  assert.equal(statusB.hosts[0].id, 'host-beta');
  assert.deepEqual(statusB.hosts[0].agentStatus, {
    counts: { blocked: 0, done: 4 },
    total: 4,
  });
});

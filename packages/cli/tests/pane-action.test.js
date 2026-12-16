import assert from 'node:assert/strict';
import { test } from 'vitest';
import { CAPABILITY, PANE_REPLY_MAX_CHARS } from 'herdr-remote-relay/protocol';
import { hostHello } from '../src/connector/host-hello.js';
import { P2pClientDispatcher } from '../src/connector/p2p-client-dispatch.js';
import { runPaneAction, runPaneActionFor } from '../src/connector/pane-action.js';

function fakeHerdr(failAt = null) {
  const calls = [];
  const request = async (_socketPath, method, params) => {
    calls.push({ method, params });
    if (method === failAt) throw new Error('socket gone');
    return {};
  };
  return { calls, request };
}

test('every action focuses the pane first, and focus alone sends no keys', async () => {
  const herdr = fakeHerdr();
  await runPaneAction({
    socketPath: 'herdr.sock',
    paneId: 'w1:p9',
    action: 'focus',
    request: herdr.request,
  });
  assert.deepEqual(herdr.calls, [{ method: 'pane.focus', params: { pane_id: 'w1:p9' } }]);
});

test('approve, reject and interrupt press their canned key after the focus', async () => {
  const keys = { approve: ['enter'], reject: ['escape'], interrupt: ['ctrl+c'] };
  for (const [action, expected] of Object.entries(keys)) {
    const herdr = fakeHerdr();
    await runPaneAction({
      socketPath: 'herdr.sock',
      paneId: 'w1:p9',
      action,
      request: herdr.request,
    });
    assert.deepEqual(
      herdr.calls.map((call) => call.method),
      ['pane.focus', 'pane.send_keys'],
      action,
    );
    assert.deepEqual(herdr.calls[1].params, { pane_id: 'w1:p9', keys: expected }, action);
  }
});

test('a failed action is reported back to the window that asked', async () => {
  const sent = [];
  await runPaneActionFor(
    'stream-1',
    { type: 'pane_action', paneId: 'w1:p9', action: 'approve' },
    {
      socketPath: 'herdr.sock',
      send: (payload) => sent.push(payload),
      // The focus itself failing still reaches the window; nothing silently
      // looks like the pane answered.
      request: async () => {
        throw new Error('socket gone');
      },
    },
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'error');
  assert.equal(sent[0].clientId, 'stream-1');
  assert.equal(sent[0].code, 'pane_action_failed');
  assert.match(sent[0].message, /socket gone/);
});

test('a successful action sends nothing back', async () => {
  const herdr = fakeHerdr();
  const sent = [];
  await runPaneActionFor(
    'stream-1',
    { type: 'pane_action', paneId: 'w1:p9', action: 'reject' },
    {
      socketPath: 'herdr.sock',
      send: (payload) => sent.push(payload),
      request: herdr.request,
    },
  );
  assert.equal(sent.length, 0);
});

test('reply focuses the pane, sends sanitized text, and presses Enter unless submit is false', async () => {
  const herdr = fakeHerdr();
  await runPaneAction({
    socketPath: 'herdr.sock',
    paneId: 'w1:p9',
    action: 'reply',
    text: '2\x00\x1b',
    request: herdr.request,
  });
  assert.deepEqual(herdr.calls, [
    { method: 'pane.focus', params: { pane_id: 'w1:p9' } },
    { method: 'pane.send_text', params: { pane_id: 'w1:p9', text: '2' } },
    { method: 'pane.send_keys', params: { pane_id: 'w1:p9', keys: ['enter'] } },
  ]);

  const noSubmit = fakeHerdr();
  await runPaneAction({
    socketPath: 'herdr.sock',
    paneId: 'w1:p9',
    action: 'reply',
    text: 'a'.repeat(PANE_REPLY_MAX_CHARS + 50),
    submit: false,
    request: noSubmit.request,
  });
  assert.equal(noSubmit.calls.length, 2);
  assert.equal(noSubmit.calls[1].method, 'pane.send_text');
  assert.equal(noSubmit.calls[1].params.text.length, PANE_REPLY_MAX_CHARS);
});

test('reply rejects empty or control-only text before focusing the pane', async () => {
  const herdr = fakeHerdr();
  const sent = [];
  await runPaneActionFor(
    'stream-2',
    { type: 'pane_action', paneId: 'w1:p9', action: 'reply', text: '\x00\x1b' },
    {
      socketPath: 'herdr.sock',
      send: (payload) => sent.push(payload),
      request: herdr.request,
    },
  );
  assert.equal(herdr.calls.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].code, 'pane_action_failed');
});

test('hostHello advertises pane_reply and P2pClientDispatcher forwards sanitized replies', () => {
  const hello = hostHello({
    hostId: 'host-1',
    token: 'tok',
    password: '',
    version: '0.4.0',
    terminalPalette: null,
    terminalFont: null,
  });
  assert.ok(hello.capabilities.includes(CAPABILITY.paneActions));
  assert.ok(hello.capabilities.includes(CAPABILITY.paneReply));

  const actions = [];
  const dispatcher = new P2pClientDispatcher({
    sessions: { resize() {}, startHerdrFor() {} },
    font: { refresh() {}, sendChunk() {}, sendSubset() {} },
    files: { handle() {} },
    pasteUploads: { handle() {} },
    tools: { resolveClipboardReadReply() {} },
    openAdminTab() {},
    runPaneAction(streamId, msg) {
      actions.push({ streamId, msg });
    },
    sendDirectJson() {},
  });

  dispatcher.dispatch(
    'stream-p2p',
    JSON.stringify({ type: 'pane_action', paneId: 'w2:p4', action: 'reply', text: 'yes\x00' }),
  );
  dispatcher.dispatch(
    'stream-p2p',
    JSON.stringify({ type: 'pane_action', paneId: 'w2:p4', action: 'reply', text: '\x00' }),
  );

  assert.deepEqual(actions, [
    {
      streamId: 'stream-p2p',
      msg: { paneId: 'w2:p4', action: 'reply', text: 'yes', submit: true },
    },
  ]);
});

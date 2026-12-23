// No test here may ask npm whether a newer herdr-remote exists.
process.env.HERDR_REMOTE_UPDATE_CHECK = '0';

import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { WebSocket } from 'ws';
import { unpackStreamFrame } from 'herdr-remote-relay/protocol';
import { HostConnector } from '../src/connector/host-connector.js';

test('host connector coalesces multiple onData chunks emitted in the same tick into one frame', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-remote-host-coalesce-'));
  const lockPath = path.join(directory, 'connector.lock');
  const socketPath = path.join(directory, 'herdr.sock');

  const socketServer = net.createServer();
  await new Promise((resolve) => socketServer.listen(socketPath, resolve));

  let capturedOnData = null;
  class MockPty {
    constructor() {
      this.terminal = { pid: 9999 };
    }
    start({ onData }) {
      capturedOnData = onData;
      return this;
    }
    kill() {}
  }

  const connector = new HostConnector({
    relayUrl: 'ws://127.0.0.1:1/ws/host',
    hostId: 'host-test',
    hostToken: 'host-token-123456789',
    lockPath,
    socketPath,
    herdrCommand: process.execPath,
    terminalPalette: null,
    terminalFont: null,
    PtySession: MockPty,
    config: {
      herdr: { args: [], cwd: process.cwd(), socketPath: null },
      cleanup: { heartbeatIntervalMs: 60_000 },
    },
  });

  t.onTestFinished(() => {
    connector.stop();
    socketServer.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const sentRaw = [];
  connector.ws = {
    readyState: WebSocket.OPEN,
    send(payload) {
      sentRaw.push(payload);
    },
    close() {},
  };

  await connector.startSession({
    type: 'session_start',
    streamId: 'session-batch-1',
    cols: 80,
    rows: 24,
  });
  assert.ok(capturedOnData, 'PtySession onData callback should be registered');

  // Emit two onData chunks in the exact same event loop tick
  capturedOnData(Buffer.from('first-chunk-', 'utf8'));
  capturedOnData(Buffer.from('second-chunk', 'utf8'));

  // Before setImmediate executes, no output frame has been dispatched to the socket
  const sentFramesBeforeFlush = sentRaw.filter((p) => Buffer.isBuffer(p));
  assert.equal(sentFramesBeforeFlush.length, 0);

  // Wait for setImmediate to execute
  await new Promise((resolve) => setImmediate(resolve));

  // Exactly one binary stream frame should have been sent, containing the concatenation
  const binaryFrames = sentRaw.filter((p) => Buffer.isBuffer(p));
  assert.equal(binaryFrames.length, 1);

  const unpacked = unpackStreamFrame(binaryFrames[0]);
  assert.equal(unpacked.type, 'output');
  assert.equal(unpacked.streamId, 'session-batch-1');
  assert.equal(unpacked.payload.toString('utf8'), 'first-chunk-second-chunk');
});

test('stopping a session clears pending output and scheduled flush', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-remote-host-stop-'));
  const lockPath = path.join(directory, 'connector.lock');
  const socketPath = path.join(directory, 'herdr.sock');

  const socketServer = net.createServer();
  await new Promise((resolve) => socketServer.listen(socketPath, resolve));

  let capturedOnData = null;
  class MockPty {
    constructor() {
      this.terminal = { pid: 9999 };
    }
    start({ onData }) {
      capturedOnData = onData;
      return this;
    }
    kill() {}
  }

  const connector = new HostConnector({
    relayUrl: 'ws://127.0.0.1:1/ws/host',
    hostId: 'host-test',
    hostToken: 'host-token-123456789',
    lockPath,
    socketPath,
    herdrCommand: process.execPath,
    terminalPalette: null,
    terminalFont: null,
    PtySession: MockPty,
    config: {
      herdr: { args: [], cwd: process.cwd(), socketPath: null },
      cleanup: { heartbeatIntervalMs: 60_000 },
    },
  });

  t.onTestFinished(() => {
    connector.stop();
    socketServer.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const sentRaw = [];
  connector.ws = {
    readyState: WebSocket.OPEN,
    send(payload) {
      sentRaw.push(payload);
    },
    close() {},
  };

  await connector.startSession({
    type: 'session_start',
    streamId: 'session-cancel-1',
    cols: 80,
    rows: 24,
  });
  capturedOnData(Buffer.from('abandoned-output', 'utf8'));

  // Stop session before flush executes
  connector.sessions.stop('session-cancel-1');

  await new Promise((resolve) => setImmediate(resolve));

  const binaryFrames = sentRaw.filter((p) => Buffer.isBuffer(p));
  assert.equal(binaryFrames.length, 0);
});

test('host connector slices large coalesced bursts to <= 256 KiB per frame in byte order', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-remote-host-slice-'));
  const lockPath = path.join(directory, 'connector.lock');
  const socketPath = path.join(directory, 'herdr.sock');

  const socketServer = net.createServer();
  await new Promise((resolve) => socketServer.listen(socketPath, resolve));

  let capturedOnData = null;
  class MockPty {
    constructor() {
      this.terminal = { pid: 9999 };
    }
    start({ onData }) {
      capturedOnData = onData;
      return this;
    }
    kill() {}
  }

  const connector = new HostConnector({
    relayUrl: 'ws://127.0.0.1:1/ws/host',
    hostId: 'host-test',
    hostToken: 'host-token-123456789',
    lockPath,
    socketPath,
    herdrCommand: process.execPath,
    terminalPalette: null,
    terminalFont: null,
    PtySession: MockPty,
    config: {
      herdr: { args: [], cwd: process.cwd(), socketPath: null },
      cleanup: { heartbeatIntervalMs: 60_000 },
    },
  });

  t.onTestFinished(() => {
    connector.stop();
    socketServer.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const sentRaw = [];
  connector.ws = {
    readyState: WebSocket.OPEN,
    send(payload) {
      sentRaw.push(payload);
    },
    close() {},
  };

  await connector.startSession({
    type: 'session_start',
    streamId: 'session-slice-1',
    cols: 80,
    rows: 24,
  });

  // 700 KiB emitted in one tick -> must slice into 256 + 256 + 188 KiB frames.
  const payload = Buffer.alloc(700 * 1024);
  for (let i = 0; i < payload.length; i += 4096) payload[i] = (i >> 12) & 0xff;
  capturedOnData(payload.subarray(0, 350 * 1024));
  capturedOnData(payload.subarray(350 * 1024));

  await new Promise((resolve) => setImmediate(resolve));

  const binaryFrames = sentRaw.filter((p) => Buffer.isBuffer(p));
  assert.equal(binaryFrames.length, 3);
  const unpacked = binaryFrames.map((frame) => unpackStreamFrame(frame));
  for (const frame of unpacked) {
    assert.ok(frame.payload.byteLength <= 256 * 1024);
  }
  assert.ok(Buffer.concat(unpacked.map((frame) => frame.payload)).equals(payload));
});

test('session pause/resume ref-counts multiple backpressure reasons and honors relay flow control', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-remote-host-pause-'));
  const lockPath = path.join(directory, 'connector.lock');
  const socketPath = path.join(directory, 'herdr.sock');

  const socketServer = net.createServer();
  await new Promise((resolve) => socketServer.listen(socketPath, resolve));

  const events = [];
  class MockPty {
    constructor() {
      this.terminal = { pid: 9999 };
    }
    start() {
      return this;
    }
    pause() {
      events.push('pause');
    }
    resume() {
      events.push('resume');
    }
    kill() {}
  }

  const connector = new HostConnector({
    relayUrl: 'ws://127.0.0.1:1/ws/host',
    hostId: 'host-test',
    hostToken: 'host-token-123456789',
    lockPath,
    socketPath,
    herdrCommand: process.execPath,
    terminalPalette: null,
    terminalFont: null,
    PtySession: MockPty,
    config: {
      herdr: { args: [], cwd: process.cwd(), socketPath: null },
      cleanup: { heartbeatIntervalMs: 60_000 },
    },
  });

  t.onTestFinished(() => {
    connector.stop();
    socketServer.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  connector.ws = { readyState: WebSocket.OPEN, send() {}, close() {} };
  await connector.startSession({
    type: 'session_start',
    streamId: 'session-pause-1',
    cols: 80,
    rows: 24,
  });

  // Two distinct backpressure reasons pause once; clearing only one keeps PTY paused.
  connector.handleMessage(JSON.stringify({ type: 'session_pause', streamId: 'session-pause-1' }));
  connector.sessions.setOutputPaused('session-pause-1', 'e2ee', true);
  assert.deepEqual(events, ['pause']);

  connector.handleMessage(JSON.stringify({ type: 'session_resume', streamId: 'session-pause-1' }));
  assert.deepEqual(events, ['pause']);

  connector.sessions.setOutputPaused('session-pause-1', 'e2ee', false);
  assert.deepEqual(events, ['pause', 'resume']);
});

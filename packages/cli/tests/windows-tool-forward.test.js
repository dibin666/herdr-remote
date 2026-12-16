import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'vitest';
import { runClipboardShim } from '../src/connector/clipboard-shim.js';
import { escapeCmdStartArg, runLinkShim } from '../src/connector/link-shim.js';
import { findRealExecutable } from '../src/connector/shim-runner.js';
import {
  TOOL_ENDPOINT_ENV,
  TOOL_SOCKET_ENV,
  TOOL_STREAM_ENV,
  readToolEndpoint,
  toolTokenMatches,
} from '../src/connector/tool-endpoint.js';
import { ToolForward, shimScript, windowsShimScript } from '../src/connector/tool-forward.js';
import { tempDir } from './helpers.js';

const WIN_NODE = 'C:\\Program Files\\nodejs\\node.exe';
const WIN_ENTRY = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\herdr-remote.js';

async function windowsForwarder(
  t,
  { streams = ['session-1'], capabilities = ['open_link', 'clipboard_forward'] } = {},
) {
  const directory = tempDir(t, 'herdr-remote-win-tools-');
  const sent = [];
  const tools = new ToolForward(
    { directory, node: WIN_NODE, entry: WIN_ENTRY, platform: 'win32' },
    (payload) => sent.push(payload),
    (streamId) => streams.includes(streamId),
  );
  t.onTestFinished(() => tools.stop());
  tools.setRelayCapabilities(capabilities);
  if (capabilities) {
    for (let i = 0; i < 50 && !fs.existsSync(tools.endpointPath); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  return { tools, sent };
}

async function rawTcpRequest(port, payload) {
  const socket = net.createConnection({ host: '127.0.0.1', port });
  socket.setEncoding('utf8');
  await once(socket, 'connect');
  socket.write(`${JSON.stringify(payload)}\n`);
  let reply = '';
  socket.on('data', (chunk) => {
    reply += chunk;
  });
  await once(socket, 'close');
  return JSON.parse(reply.trim());
}

function fakeWinBinary(t, name) {
  const directory = tempDir(t, 'herdr-remote-win-bin-');
  const file = path.join(directory, name);
  fs.writeFileSync(file, 'fake', { mode: 0o644 });
  return { directory, file };
}

function recordRuns() {
  const runs = [];
  const run = (command, args, env, input) => {
    runs.push({ command, args, env, input });
    return 0;
  };
  return { runs, run };
}

test('windowsShimScript and escapeCmdStartArg quote safely and reject injection payloads', () => {
  assert.equal(
    windowsShimScript(WIN_NODE, 'C:\\Users\\100%dev\\herdr-remote.js', 'clipboard'),
    `@echo off\r\n"${WIN_NODE}" "C:\\Users\\100%%dev\\herdr-remote.js" "clipboard" "%~f0" %*\r\nexit /b %ERRORLEVEL%\r\n`,
  );
  assert.throws(() => windowsShimScript('node.exe\r\ncalc', WIN_ENTRY, 'open-link'));
  assert.throws(() => windowsShimScript(WIN_NODE, 'bad"path', 'open-link'));

  assert.equal(escapeCmdStartArg('https://example.com/?a=1&b=2'), 'https://example.com/?a=1^&b=2');
  assert.equal(escapeCmdStartArg('C:\\My Docs\\file.pdf'), 'C:\\My Docs\\file.pdf');
  assert.equal(escapeCmdStartArg('https://example.com/"&calc'), null);
  assert.equal(escapeCmdStartArg('https://example.com/\ncalc'), null);
});

test('Windows ToolForward writes .cmd and Git Bash shims, prepends PATH with semicolon, and keeps token out of env', async (t) => {
  const { tools } = await windowsForwarder(t);

  const env = tools.env('session-1', 'C:\\Windows\\System32;C:\\Windows');
  assert.equal(env.PATH, `${tools.shimDir};C:\\Windows\\System32;C:\\Windows`);
  assert.equal(env[TOOL_STREAM_ENV], 'session-1');
  assert.equal(env[TOOL_ENDPOINT_ENV], tools.endpointPath);
  assert.equal(env[TOOL_SOCKET_ENV], undefined);
  assert.equal(fs.existsSync(tools.socketPath), false);

  const endpoint = readToolEndpoint(tools.endpointPath);
  assert.ok(endpoint && Number.isInteger(endpoint.port) && endpoint.port > 0);
  assert.match(endpoint.token, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(env).includes(endpoint.token), false);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(tools.endpointPath).mode & 0o777, 0o600);
  }

  for (const name of ['open-link', 'xdg-open', 'open']) {
    assert.equal(
      fs.readFileSync(path.join(tools.shimDir, `${name}.cmd`), 'utf8'),
      windowsShimScript(WIN_NODE, WIN_ENTRY, 'open-link'),
    );
    assert.equal(
      fs.readFileSync(path.join(tools.shimDir, name), 'utf8'),
      shimScript(WIN_NODE.replaceAll('\\', '/'), WIN_ENTRY.replaceAll('\\', '/'), 'open-link'),
    );
  }
  for (const name of ['clip', 'pbcopy', 'pbpaste', 'get-clipboard', 'set-clipboard', 'win32yank']) {
    assert.equal(
      fs.readFileSync(path.join(tools.shimDir, `${name}.cmd`), 'utf8'),
      windowsShimScript(WIN_NODE, WIN_ENTRY, 'clipboard'),
    );
  }

  // Narrowing capabilities prunes removed shims while keeping the listener endpoint intact.
  tools.setRelayCapabilities(['open_link']);
  assert.equal(fs.existsSync(path.join(tools.shimDir, 'clip.cmd')), false);
  assert.deepEqual(readToolEndpoint(tools.endpointPath), endpoint);
});

test('Windows loopback TCP server validates token in constant time and rejects invalid tokens', async (t) => {
  const { tools, sent } = await windowsForwarder(t);
  const endpoint = readToolEndpoint(tools.endpointPath);
  assert.ok(endpoint);

  const wrongSameLength = `${endpoint.token[0] === 'a' ? 'b' : 'a'}${endpoint.token.slice(1)}`;
  for (const token of [undefined, '', 'short', wrongSameLength, 12345]) {
    assert.deepEqual(
      await rawTcpRequest(endpoint.port, {
        ...(token === undefined ? {} : { token }),
        stream: 'session-1',
        kind: 'link',
        url: 'https://example.com/unauth',
      }),
      { ok: false },
    );
  }
  assert.deepEqual(sent, []);

  assert.deepEqual(
    await rawTcpRequest(endpoint.port, {
      token: endpoint.token,
      stream: 'session-1',
      kind: 'link',
      url: 'https://example.com/auth',
    }),
    { ok: true },
  );
  assert.deepEqual(sent, [
    { type: 'open_link', clientId: 'session-1', url: 'https://example.com/auth' },
  ]);

  assert.equal(toolTokenMatches('abcdef', 'abcdef'), true);
  assert.equal(toolTokenMatches('abcdef', 'abcdeg'), false);
  assert.equal(toolTokenMatches(null, 'abcdef'), false);
  assert.equal(readToolEndpoint(path.join(tempDir(t, 'herdr-ep-'), 'missing.json')), null);
});

test('Windows shims forward links and bidirectional clipboard reads/writes over loopback TCP', async (t) => {
  const { tools, sent } = await windowsForwarder(t);
  const env = tools.env('session-1', 'C:\\Windows\\System32');
  const { runs, run } = recordRuns();

  assert.equal(
    await runLinkShim([path.join(tools.shimDir, 'open-link.cmd'), 'https://example.com/win'], {
      env,
      run,
      platform: 'win32',
    }),
    0,
  );
  assert.equal(
    await runClipboardShim([path.join(tools.shimDir, 'clip.cmd')], {
      env,
      run,
      platform: 'win32',
      stdin: Readable.from(['copied via clip']),
      stdout: { write() {} },
    }),
    0,
  );

  const output = [];
  const before = sent.length;
  const pending = runClipboardShim([path.join(tools.shimDir, 'pbpaste.cmd')], {
    env,
    run,
    platform: 'win32',
    stdin: Readable.from(['']),
    stdout: { write: (chunk) => output.push(chunk) },
  });
  for (let i = 0; i < 50 && sent.length === before; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(sent[before].type, 'clipboard_read');
  tools.resolveClipboardReadReply(sent[before].requestId, 'browser clipboard text');
  assert.equal(await pending, 0);
  assert.deepEqual(output, ['browser clipboard text']);
  assert.deepEqual(sent.slice(0, 2), [
    { type: 'open_link', clientId: 'session-1', url: 'https://example.com/win' },
    { type: 'clipboard_write', clientId: 'session-1', text: 'copied via clip' },
  ]);
  assert.deepEqual(runs, []);
});

test('stop() closes Windows TCP server and removes tools-endpoint.json', async (t) => {
  const { tools } = await windowsForwarder(t);
  const endpoint = readToolEndpoint(tools.endpointPath);
  assert.ok(endpoint);

  tools.stop();
  assert.equal(fs.existsSync(tools.endpointPath), false);
  await assert.rejects(() =>
    rawTcpRequest(endpoint.port, {
      token: endpoint.token,
      stream: 'session-1',
      kind: 'link',
      url: 'https://example.com/',
    }),
  );

  // Stopping immediately before the listen callback fires must not leave an endpoint file.
  const quick = new ToolForward(
    { directory: tempDir(t, 'herdr-win-race-'), platform: 'win32' },
    () => {},
    () => true,
  );
  quick.setRelayCapabilities(['open_link']);
  quick.stop();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(fs.existsSync(quick.endpointPath), false);
});

test('Windows clipboard fallbacks skip shimDir, honor PATHEXT, and fall back to clip.exe or PowerShell', async (t) => {
  const { tools } = await windowsForwarder(t);
  const realClip = fakeWinBinary(t, 'clip.exe');
  const env = {
    Path: `"${tools.shimDir}";${realClip.directory}`,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    SystemRoot: 'C:\\Windows',
    [TOOL_STREAM_ENV]: 'session-gone',
    [TOOL_ENDPOINT_ENV]: tools.endpointPath,
  };

  // clip.cmd skips shimDir and resolves real clip.exe with clean env.
  const clipRuns = recordRuns();
  assert.equal(
    await runClipboardShim([path.join(tools.shimDir, 'clip.cmd')], {
      env,
      run: clipRuns.run,
      platform: 'win32',
      stdin: Readable.from(['fallback text']),
      stdout: { write() {} },
    }),
    0,
  );
  assert.equal(clipRuns.runs.length, 1);
  assert.equal(clipRuns.runs[0].command, realClip.file);
  assert.equal(clipRuns.runs[0].input, 'fallback text');
  assert.equal(clipRuns.runs[0].env.PATH, realClip.directory);
  assert.equal(Object.hasOwn(clipRuns.runs[0].env, 'Path'), false);
  assert.equal(clipRuns.runs[0].env[TOOL_ENDPOINT_ENV], undefined);

  // pbpaste.cmd falls back to PowerShell Get-Clipboard -Raw when no pbpaste binary exists.
  const pasteRuns = recordRuns();
  assert.equal(
    await runClipboardShim([path.join(tools.shimDir, 'pbpaste.cmd')], {
      env,
      run: pasteRuns.run,
      platform: 'win32',
      stdin: Readable.from(['']),
      stdout: { write() {} },
    }),
    0,
  );
  assert.equal(
    pasteRuns.runs[0].command,
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
  assert.deepEqual(pasteRuns.runs[0].args, [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    'Get-Clipboard -Raw',
  ]);

  // PATHEXT priority order controls .cmd vs .exe selection.
  const extDir = tempDir(t, 'herdr-pathext-');
  const cmdFile = path.join(extDir, 'tool.cmd');
  const exeFile = path.join(extDir, 'tool.exe');
  fs.writeFileSync(cmdFile, '@echo off\r\n');
  fs.writeFileSync(exeFile, 'exe');
  assert.equal(findRealExecutable('tool.cmd', extDir, { PATHEXT: '.CMD;.EXE' }, 'win32'), cmdFile);
  assert.equal(findRealExecutable('tool.cmd', extDir, { PATHEXT: '.EXE;.CMD' }, 'win32'), exeFile);
});

test('Windows link opener falls back to real executable or cmd /d /c start with safe escaping', async (t) => {
  const { tools } = await windowsForwarder(t);
  const emptyDir = tempDir(t, 'herdr-win-empty-');
  const envNoOpener = {
    PATH: `${tools.shimDir};${emptyDir}`,
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    [TOOL_STREAM_ENV]: 'session-gone',
    [TOOL_ENDPOINT_ENV]: tools.endpointPath,
  };

  const startRuns = recordRuns();
  assert.equal(
    await runLinkShim([path.join(tools.shimDir, 'open-link.cmd'), 'https://example.com/?a=1&b=2'], {
      env: envNoOpener,
      run: startRuns.run,
      platform: 'win32',
    }),
    0,
  );
  assert.equal(startRuns.runs[0].command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(startRuns.runs[0].args, [
    '/d',
    '/c',
    'start',
    '',
    'https://example.com/?a=1^&b=2',
  ]);

  // Unsafe targets and flags are rejected when no real opener exists.
  const rejectedRuns = recordRuns();
  assert.equal(
    await runLinkShim([path.join(tools.shimDir, 'open-link.cmd'), '--version'], {
      env: envNoOpener,
      run: rejectedRuns.run,
      platform: 'win32',
    }),
    127,
  );
  assert.deepEqual(rejectedRuns.runs, []);

  // A real opener binary on PATH takes precedence over cmd /c start.
  const realOpener = fakeWinBinary(t, 'xdg-open.exe');
  const openerRuns = recordRuns();
  assert.equal(
    await runLinkShim([path.join(tools.shimDir, 'xdg-open.cmd'), 'file:///C:/notes.txt'], {
      env: tools.env('session-1', realOpener.directory),
      run: openerRuns.run,
      platform: 'win32',
    }),
    0,
  );
  assert.equal(openerRuns.runs[0].command, realOpener.file);
  assert.deepEqual(openerRuns.runs[0].args, ['file:///C:/notes.txt']);
});

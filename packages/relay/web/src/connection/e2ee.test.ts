import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  E2EE_MAGIC_BYTE,
  decodeE2eePsk,
  decodeE2eePublicKey,
  deriveE2eePskId,
  deriveE2eeSession,
  encodeBase64Url,
  generateE2eeKeyPair,
  generateE2eePsk,
  generateE2eeSalt,
} from '@protocol/e2ee';
import { encodeP2pJson } from '@protocol/p2p';
import { MockRTCPeerConnection, type MockWebSocket } from '@/test/setup';
import { HerdrClientAdapter } from './clientAdapter';
import type { ConnectionConfig } from './types';

function latestSocket(): MockWebSocket {
  const list = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
    .__webSocketInstances;
  return list[list.length - 1];
}

function latestRtc(): MockRTCPeerConnection {
  const list = (globalThis as unknown as { __rtcPeerConnectionInstances: MockRTCPeerConnection[] })
    .__rtcPeerConnectionInstances;
  return list[list.length - 1];
}

async function flushAsync(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe('Browser Relay E2EE transport', () => {
  const baseConfig: ConnectionConfig = {
    wsUrl: 'ws://127.0.0.1:8787/ws/client',
    token: 'tok-e2ee',
    clientId: 'client-e2ee-1',
    autoReconnect: false,
    reconnectIntervalMs: 1000,
    maxReconnectAttempts: 1,
    pingIntervalMs: 10_000,
  };

  beforeEach(() => {
    const list = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
      .__webSocketInstances;
    list.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('completes ECDH handshake, encrypts/decrypts binary & sensitive JSON, and rejects tampered/plaintext frames', async () => {
    const adapter = new HerdrClientAdapter(baseConfig);
    const binaryReceived: string[] = [];
    const clipboards: string[] = [];
    const links: string[] = [];
    const statuses: Array<{ active: boolean; fingerprint?: string; pskBound?: boolean }> = [];

    adapter.on('binaryData', (bytes) => binaryReceived.push(new TextDecoder().decode(bytes)));
    adapter.on('clipboardWrite', (text) => clipboards.push(text));
    adapter.on('openLink', (url) => links.push(url));
    adapter.on('e2eeChange', (status) => statuses.push(status));

    adapter.connect();
    const ws = latestSocket();
    ws.simulateOpen();

    // Server advertises e2eeSupported -> browser queues input until e2ee_init completes.
    ws.simulateMessage(
      JSON.stringify({
        type: 'ready',
        role: 'controller',
        hostId: 'host-1',
        clientId: 'c-1',
        relayMode: 'remote',
        e2eeSupported: true,
      }),
    );

    // Send input and sensitive JSON BEFORE e2ee_init arrives; neither may leak plaintext.
    adapter.sendBinary(new TextEncoder().encode('early-keystroke'));
    adapter.sendFsListRequest('req-early');
    expect(ws.sent.length).toBe(1); // Only initial `hello` has been sent so far.

    const hostKeys = await generateE2eeKeyPair();
    const salt = generateE2eeSalt();
    ws.simulateMessage(
      JSON.stringify({
        type: 'e2ee_init',
        publicKey: hostKeys.publicKeyBase64Url,
        salt: encodeBase64Url(salt),
      }),
    );
    await flushAsync();

    // Browser sent e2ee_ack, followed by encrypted early binary input and encrypted e2ee_msg.
    const ackRaw = ws.sent.find(
      (item): item is string => typeof item === 'string' && JSON.parse(item).type === 'e2ee_ack',
    );
    expect(ackRaw).toBeDefined();
    const ack = JSON.parse(ackRaw as string) as { type: string; publicKey: string; pskId?: string };
    expect(ack.pskId).toBeUndefined();

    const hostSession = await deriveE2eeSession({
      role: 'host',
      localKeyPair: hostKeys.keyPair,
      localPublicKey: hostKeys.publicKeyBytes,
      remotePublicKey: decodeE2eePublicKey(ack.publicKey)!,
      salt,
    });

    expect(statuses.at(-1)).toEqual({
      active: true,
      fingerprint: hostSession.fingerprint,
      pskBound: false,
    });
    expect(adapter.getE2eeStatus()).toEqual({
      active: true,
      fingerprint: hostSession.fingerprint,
      pskBound: false,
    });

    // Verify queued binary input arrived encrypted with 0xEE magic.
    const encryptedBins = ws.sent.filter((item): item is Uint8Array => item instanceof Uint8Array);
    expect(encryptedBins.length).toBe(1);
    expect(encryptedBins[0][0]).toBe(E2EE_MAGIC_BYTE);
    expect(new TextDecoder().decode(await hostSession.decryptBinary(encryptedBins[0]))).toBe(
      'early-keystroke',
    );

    // Verify queued fs_list_request arrived inside `e2ee_msg` (never plaintext).
    const e2eeMsgs = ws.sent
      .filter((item): item is string => typeof item === 'string')
      .map((s) => JSON.parse(s) as { type: string; iv?: string; ciphertext?: string })
      .filter((m) => m.type === 'e2ee_msg');
    expect(e2eeMsgs).toHaveLength(1);
    expect(await hostSession.decryptMessage(e2eeMsgs[0].iv!, e2eeMsgs[0].ciphertext!)).toEqual({
      type: 'fs_list_request',
      requestId: 'req-early',
    });

    // Host -> Browser encrypted binary and sensitive JSON envelopes decrypt transparently.
    const encOut = await hostSession.encryptBinary(
      new TextEncoder().encode('\x1b[36msecret\x1b[0m'),
    );
    ws.simulateMessage(
      encOut.buffer.slice(encOut.byteOffset, encOut.byteOffset + encOut.byteLength),
    );
    const clipEnv = await hostSession.encryptMessage({ type: 'clipboard_write', text: 'pwd-123' });
    ws.simulateMessage(JSON.stringify({ type: 'e2ee_msg', ...clipEnv }));
    const linkEnv = await hostSession.encryptMessage({
      type: 'open_link',
      url: 'https://example.org/private',
    });
    ws.simulateMessage(JSON.stringify({ type: 'e2ee_msg', ...linkEnv }));

    // Injected plaintext binary & replayed e2ee_msg are dropped silently.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const injectedPlain = new TextEncoder().encode('injected-plaintext-bytes-01234567890');
    ws.simulateMessage(injectedPlain.buffer);
    ws.simulateMessage(
      JSON.stringify({ type: 'e2ee_msg', iv: clipEnv.iv, ciphertext: clipEnv.ciphertext }),
    );
    await flushAsync();

    expect(binaryReceived).toEqual(['\x1b[36msecret\x1b[0m']);
    expect(clipboards).toEqual(['pwd-123']);
    expect(links).toEqual(['https://example.org/private']);
    expect(warnSpy).toHaveBeenCalled();

    // Non-sensitive messages like resize stay unencrypted so the relay can track geometry.
    adapter.sendResize(120, 40);
    const lastJson = JSON.parse(ws.sent[ws.sent.length - 1] as string);
    expect(lastJson).toEqual({ type: 'resize', cols: 120, rows: 40 });
  });

  it('binds pre-shared e2eeKey into HKDF and sends only one-way pskId in e2ee_ack', async () => {
    const psk = generateE2eePsk();
    const pskBytes = decodeE2eePsk(psk)!;
    const pskId = await deriveE2eePskId(pskBytes);
    const adapter = new HerdrClientAdapter({ ...baseConfig, e2eeKey: psk });
    const received: string[] = [];
    adapter.on('binaryData', (bytes) => received.push(new TextDecoder().decode(bytes)));

    adapter.connect();
    const ws = latestSocket();
    ws.simulateOpen();
    const hostKeys = await generateE2eeKeyPair();
    const salt = generateE2eeSalt();
    ws.simulateMessage(
      JSON.stringify({
        type: 'e2ee_init',
        publicKey: hostKeys.publicKeyBase64Url,
        salt: encodeBase64Url(salt),
      }),
    );
    await flushAsync();

    const ackStr = ws.sent.find(
      (item): item is string => typeof item === 'string' && JSON.parse(item).type === 'e2ee_ack',
    );
    expect(ackStr).toBeDefined();
    expect(ackStr).not.toContain(psk);
    const ack = JSON.parse(ackStr as string) as { publicKey: string; pskId?: string };
    expect(ack.pskId).toBe(pskId);

    const hostSession = await deriveE2eeSession({
      role: 'host',
      localKeyPair: hostKeys.keyPair,
      localPublicKey: hostKeys.publicKeyBytes,
      remotePublicKey: decodeE2eePublicKey(ack.publicKey)!,
      salt,
      psk: pskBytes,
    });
    expect(adapter.getE2eeStatus()).toEqual({
      active: true,
      fingerprint: hostSession.fingerprint,
      pskBound: true,
    });

    const enc = await hostSession.encryptBinary(new TextEncoder().encode('psk-protected'));
    ws.simulateMessage(enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength));
    await flushAsync();
    expect(received).toEqual(['psk-protected']);
  });

  it('skips double-encrypting when switched to DTLS WebRTC direct and resumes E2EE on fallback', async () => {
    const origRtc = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = MockRTCPeerConnection;
    try {
      const adapter = new HerdrClientAdapter(baseConfig);
      adapter.connect();
      const ws = latestSocket();
      ws.simulateOpen();

      const hostKeys = await generateE2eeKeyPair();
      const salt = generateE2eeSalt();
      ws.simulateMessage(
        JSON.stringify({
          type: 'ready',
          role: 'controller',
          hostId: 'host-p2p',
          clientId: 'client-p2p',
          relayMode: 'remote',
          e2eeSupported: true,
          p2p: {
            enabled: true,
            sessionId: 'p2p_cut_1',
            attemptId: 'att_cut_1',
            token: 'tok_cut_0123456789abcdef',
            iceServers: [],
            strategy: 'standard',
            relayFirst: true,
          },
        }),
      );
      ws.simulateMessage(
        JSON.stringify({
          type: 'e2ee_init',
          publicKey: hostKeys.publicKeyBase64Url,
          salt: encodeBase64Url(salt),
        }),
      );
      await flushAsync();

      const pc = latestRtc();
      pc.dataChannel!.simulateOpen();
      pc.dataChannel!.simulateMessage(
        encodeP2pJson({ type: 'p2p_ready', sessionId: 'p2p_cut_1', attemptId: 'att_cut_1' }),
      );
      ws.simulateMessage(
        JSON.stringify({ type: 'p2p_cutover', sessionId: 'p2p_cut_1', attemptId: 'att_cut_1' }),
      );
      await flushAsync();

      expect(adapter.getTransportMode()).toBe('direct');
      const dcCountBefore = pc.dataChannel!.sentChunks.length;
      const wsCountBefore = ws.sent.length;

      // Binary input over direct WebRTC goes to DataChannel (DTLS-encrypted, NOT 0xEE-wrapped).
      adapter.sendBinary(new TextEncoder().encode('direct-key'));
      await flushAsync();
      expect(pc.dataChannel!.sentChunks.length).toBe(dcCountBefore + 1);
      expect(ws.sent.length).toBe(wsCountBefore);
      const dcPayload = pc.dataChannel!.sentChunks.at(-1)!;
      expect(new TextDecoder().decode(dcPayload)).toContain('direct-key');

      // Direct DataChannel drops -> fallback seamlessly resumes E2EE encryption over relay WS.
      pc.dataChannel!.simulateClose();
      adapter.sendBinary(new TextEncoder().encode('fallback-key'));
      await flushAsync();
      const wsBins = ws.sent.filter((item): item is Uint8Array => item instanceof Uint8Array);
      expect(wsBins.length).toBeGreaterThan(0);
      expect(wsBins.at(-1)![0]).toBe(E2EE_MAGIC_BYTE);
    } finally {
      if (origRtc === undefined) {
        delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
      } else {
        (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = origRtc;
      }
    }
  });

  it('omits relay_e2ee and stays unencrypted when Web Crypto subtle is unavailable (plain HTTP LAN)', async () => {
    const origCrypto = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: { getRandomValues: origCrypto.getRandomValues.bind(origCrypto) },
    });
    try {
      const adapter = new HerdrClientAdapter(baseConfig);
      adapter.connect();
      const ws = latestSocket();
      ws.simulateOpen();

      const hello = JSON.parse(ws.sent[0] as string) as { capabilities: string[] };
      expect(hello.capabilities).not.toContain('relay_e2ee');

      const received: string[] = [];
      adapter.on('binaryData', (bytes) => received.push(new TextDecoder().decode(bytes)));
      const sample = new TextEncoder().encode('plain-lan-output');
      ws.simulateMessage(sample);
      await flushAsync(2);
      expect(received).toEqual(['plain-lan-output']);
    } finally {
      Object.defineProperty(globalThis, 'crypto', {
        configurable: true,
        value: origCrypto,
      });
    }
  });
});

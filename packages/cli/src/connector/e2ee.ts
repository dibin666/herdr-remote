// Per-stream Relay End-to-End Encryption (E2EE) manager on the host connector.
//
// Coordinates ephemeral ECDH P-256 + HKDF-SHA256 handshakes on `session_start`,
// holds early PTY output / sensitive JSON during the 1-RTT handshake so no
// plaintext ever crosses an untrusted relay, serializes async Web Crypto calls
// to preserve strict FIFO ordering and monotonic nonces, and skips encryption
// whenever traffic travels over a DTLS-encrypted WebRTC direct channel.

import {
  type E2eeCryptoKeyPair,
  type E2eeSession,
  type RelayE2eeAckMessage,
  type RelayE2eeMsgMessage,
  decodeE2eePublicKey,
  deriveE2eeSession,
  encodeBase64Url,
  generateE2eeKeyPair,
  generateE2eeSalt,
  isE2eeSensitiveClientMessage,
  isE2eeSensitiveHostMessage,
  isValidE2eePskId,
  unpackStreamFrame,
} from 'herdr-remote-relay/protocol';
import { lookupPairingE2eeKey } from './e2ee-store.js';
import { packRelayOutput, toBrowserJsonPayload } from './p2p-loader.js';
import { streamOf } from './wire.js';

const E2EE_HANDSHAKE_TIMEOUT_MS = 15_000;
const MAX_E2EE_HOLD_BYTES = 32 * 1024 * 1024;
/** Pause PTY reads once held handshake output reaches this mark so image bursts cannot overflow it. */
const E2EE_HANDSHAKE_PAUSE_BYTES = 256 * 1024;
/** Pause PTY reads while async encryption work piles up beyond this mark. */
const E2EE_OUTBOUND_HIGH_BYTES = 2 * 1024 * 1024;
const E2EE_OUTBOUND_LOW_BYTES = 512 * 1024;

export type HostE2eeState = 'handshaking' | 'active' | 'failed';

type PendingOutboundItem =
  | { kind: 'binary'; payload: Buffer; streamIndex: number | null }
  | { kind: 'json'; payload: Record<string, unknown>; sizeBytes: number }
  | { kind: 'raw_json'; payload: unknown };

interface HostE2eeStream {
  streamId: string;
  state: HostE2eeState;
  localKeyPair: E2eeCryptoKeyPair | null;
  localPublicKey: Uint8Array<ArrayBuffer> | null;
  salt: Uint8Array<ArrayBuffer> | null;
  session: E2eeSession | null;
  pendingOutbound: PendingOutboundItem[];
  pendingOutboundBytes: number;
  inFlightOutboundBytes: number;
  backpressured: boolean;
  outboundChain: Promise<void>;
  inboundChain: Promise<void>;
  handshakeTimer: NodeJS.Timeout | null;
}

export interface HostE2eeLink {
  sendRawRelayJson(payload: unknown): void;
  sendRawRelayFrame(frame: Buffer): void;
  resolveStreamIndex(streamIndex: number): string | undefined;
  onDecryptedBinary(streamId: string, bytes: Buffer): void;
  onDecryptedJson(streamId: string, rawText: string): void;
  onBackpressureChange?(streamId: string, paused: boolean): void;
}

export interface HostE2eeOptions {
  handshakeTimeoutMs?: number;
  maxHoldBytes?: number;
  lookupPsk?: (pskId: string) => Uint8Array | null | Promise<Uint8Array | null>;
  debug?: boolean;
}

export class HostE2eeManager {
  private readonly streams = new Map<string, HostE2eeStream>();
  private readonly handshakeTimeoutMs: number;
  private readonly maxHoldBytes: number;
  private readonly lookupPsk: (pskId: string) => Uint8Array | null | Promise<Uint8Array | null>;
  private readonly debugEnabled: boolean;

  constructor(
    private readonly link: HostE2eeLink,
    options: HostE2eeOptions = {},
  ) {
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? E2EE_HANDSHAKE_TIMEOUT_MS;
    this.maxHoldBytes = options.maxHoldBytes ?? MAX_E2EE_HOLD_BYTES;
    this.lookupPsk = options.lookupPsk ?? ((pskId) => lookupPairingE2eeKey(pskId));
    this.debugEnabled = options.debug ?? process.env.HERDR_REMOTE_E2EE_DEBUG === '1';
  }

  /** Begin an E2EE handshake for a newly started stream when both peers support `relay_e2ee`. */
  initSession(streamId: string): void {
    this.drop(streamId);
    const stream: HostE2eeStream = {
      streamId,
      state: 'handshaking',
      localKeyPair: null,
      localPublicKey: null,
      salt: null,
      session: null,
      pendingOutbound: [],
      pendingOutboundBytes: 0,
      inFlightOutboundBytes: 0,
      backpressured: false,
      outboundChain: Promise.resolve(),
      inboundChain: Promise.resolve(),
      handshakeTimer: null,
    };
    this.streams.set(streamId, stream);

    stream.handshakeTimer = setTimeout(() => {
      stream.handshakeTimer = null;
      if (this.streams.get(streamId) === stream && stream.state === 'handshaking') {
        this.failStream(stream, 'e2ee_handshake_timeout', 'E2EE handshake timed out');
      }
    }, this.handshakeTimeoutMs);
    stream.handshakeTimer.unref?.();

    // Run key generation at the head of inboundChain so any fast `e2ee_ack`
    // is guaranteed to observe the initialized local keypair and salt.
    this.enqueueInbound(stream, async () => {
      const { keyPair, publicKeyBytes, publicKeyBase64Url } = await generateE2eeKeyPair();
      const salt = generateE2eeSalt();
      if (!this.isLive(stream) || stream.state !== 'handshaking') return;
      stream.localKeyPair = keyPair;
      stream.localPublicKey = publicKeyBytes;
      stream.salt = salt;
      this.link.sendRawRelayJson({
        type: 'e2ee_init',
        clientId: streamId,
        streamId,
        publicKey: publicKeyBase64Url,
        salt: encodeBase64Url(salt),
      });
    });
  }

  /** Complete the E2EE handshake upon receiving the browser's `e2ee_ack`. */
  handleAck(message: RelayE2eeAckMessage): void {
    const streamId = streamOf(message);
    if (!streamId) return;
    const stream = this.streams.get(streamId);
    if (!stream) return;

    this.enqueueInbound(stream, async () => {
      if (!this.isLive(stream) || stream.state !== 'handshaking') return;
      if (!stream.localKeyPair || !stream.localPublicKey || !stream.salt) {
        this.failStream(stream, 'e2ee_handshake_failed', 'E2EE host state was not initialized');
        return;
      }
      const remotePublicKey = decodeE2eePublicKey(message.publicKey);
      if (!remotePublicKey) {
        this.failStream(stream, 'e2ee_handshake_failed', 'Invalid browser E2EE public key');
        return;
      }
      let psk: Uint8Array | null = null;
      if (message.pskId !== undefined) {
        if (!isValidE2eePskId(message.pskId)) {
          this.failStream(stream, 'e2ee_psk_mismatch', 'Invalid E2EE pairing key identifier');
          return;
        }
        psk = await this.lookupPsk(message.pskId);
        if (!psk) {
          this.failStream(
            stream,
            'e2ee_psk_mismatch',
            'E2EE pairing key expired or not recognized on host',
          );
          return;
        }
      }
      let session: E2eeSession;
      try {
        session = await deriveE2eeSession({
          role: 'host',
          localKeyPair: stream.localKeyPair,
          localPublicKey: stream.localPublicKey,
          remotePublicKey,
          salt: stream.salt,
          psk,
        });
      } catch (error) {
        this.failStream(
          stream,
          'e2ee_handshake_failed',
          `E2EE key derivation failed: ${(error as Error).message}`,
        );
        return;
      }
      if (!this.isLive(stream) || stream.state !== 'handshaking') return;
      this.clearTimer(stream);
      stream.session = session;
      stream.state = 'active';
      // Release ephemeral handshake material once derived keys are installed.
      stream.localKeyPair = null;
      this.log(
        `stream ${streamId} E2EE active (verify: ${session.fingerprint}${session.pskBound ? ', psk-bound' : ''})`,
      );
      this.flushPendingOutbound(stream);
    });
  }

  /** Encrypt and send relayed binary PTY output (or pass through untouched when E2EE is off). */
  sendRelayOutput(streamId: string, payload: Buffer, streamIndex: number | null): void {
    const stream = this.streams.get(streamId);
    if (!stream) {
      this.link.sendRawRelayFrame(packRelayOutput(streamId, payload, streamIndex));
      return;
    }
    if (stream.state === 'failed') return;
    const copy = Buffer.from(payload);
    if (stream.state === 'handshaking') {
      if (stream.pendingOutboundBytes + copy.length > this.maxHoldBytes) {
        this.failStream(stream, 'e2ee_handshake_failed', 'E2EE handshake buffer overflow');
        return;
      }
      stream.pendingOutbound.push({ kind: 'binary', payload: copy, streamIndex });
      stream.pendingOutboundBytes += copy.length;
      this.syncBackpressure(stream);
      return;
    }
    this.enqueueEncryptedBinary(stream, copy, streamIndex);
  }

  /**
   * Encrypt sensitive per-stream host JSON into `e2ee_msg` envelopes when E2EE
   * is enabled for that stream, while keeping ordering barriers before cutover.
   */
  sendRelayJson(payload: unknown): void {
    if (payload && typeof payload === 'object') {
      const record = payload as Record<string, unknown>;
      const streamId = streamOf(record as { clientId?: unknown; streamId?: unknown });
      const stream = streamId ? this.streams.get(streamId) : undefined;
      if (stream) {
        if (isE2eeSensitiveHostMessage(record)) {
          if (stream.state === 'failed') return;
          const browserPayload = toBrowserJsonPayload(record);
          if (!browserPayload) return;
          if (stream.state === 'handshaking') {
            const sizeBytes = Buffer.byteLength(JSON.stringify(browserPayload), 'utf8');
            if (stream.pendingOutboundBytes + sizeBytes > this.maxHoldBytes) {
              this.failStream(stream, 'e2ee_handshake_failed', 'E2EE handshake buffer overflow');
              return;
            }
            stream.pendingOutbound.push({ kind: 'json', payload: browserPayload, sizeBytes });
            stream.pendingOutboundBytes += sizeBytes;
            this.syncBackpressure(stream);
            return;
          }
          this.enqueueEncryptedJson(stream, browserPayload);
          return;
        }
        // Keep cutover and exit ordered strictly after earlier held/encrypted relay frames.
        if (record.type === 'p2p_cutover' || record.type === 'session_exit') {
          if (stream.state === 'failed' && record.type === 'p2p_cutover') return;
          if (stream.state === 'handshaking') {
            stream.pendingOutbound.push({ kind: 'raw_json', payload });
            return;
          }
          this.enqueueOutbound(stream, () => {
            if (this.isLive(stream)) this.link.sendRawRelayJson(payload);
          });
          return;
        }
      }
    }
    this.link.sendRawRelayJson(payload);
  }

  /** Unpack a relayed binary input frame, decrypting it when E2EE is enabled for the stream. */
  handleRelayBinaryFrame(raw: Buffer): void {
    let frame: ReturnType<typeof unpackStreamFrame>;
    try {
      frame = unpackStreamFrame(raw);
    } catch (error) {
      process.stderr.write(
        `herdr-remote host connector: invalid relay frame: ${(error as Error).message}\n`,
      );
      return;
    }
    if (frame.type !== 'input') return;
    const streamId =
      frame.version === 2 ? this.link.resolveStreamIndex(frame.streamIndex) : frame.streamId;
    if (!streamId) return;

    const stream = this.streams.get(streamId);
    if (!stream) {
      this.link.onDecryptedBinary(streamId, frame.payload);
      return;
    }
    const encrypted = Uint8Array.from(frame.payload);
    this.enqueueInbound(stream, async () => {
      if (!this.isLive(stream) || stream.state !== 'active' || !stream.session) return;
      try {
        const plain = await stream.session.decryptBinary(encrypted);
        if (this.isLive(stream)) {
          this.link.onDecryptedBinary(streamId, Buffer.from(plain));
        }
      } catch (error) {
        this.log(`dropped invalid E2EE input frame for ${streamId}: ${(error as Error).message}`);
      }
    });
  }

  /** Decrypt a browser-sent `e2ee_msg` envelope and pass the inner message to the dispatcher. */
  handleRelayMsg(message: RelayE2eeMsgMessage): void {
    const streamId = streamOf(message);
    if (!streamId) return;
    const stream = this.streams.get(streamId);
    if (!stream) return;

    this.enqueueInbound(stream, async () => {
      if (!this.isLive(stream) || stream.state !== 'active' || !stream.session) return;
      try {
        const inner = await stream.session.decryptMessage<Record<string, unknown>>(
          message.iv,
          message.ciphertext,
        );
        if (!isE2eeSensitiveClientMessage(inner)) {
          this.log(`dropped unexpected E2EE client message type for ${streamId}`);
          return;
        }
        if (this.isLive(stream)) {
          this.link.onDecryptedJson(streamId, JSON.stringify(inner));
        }
      } catch (error) {
        this.log(`dropped invalid E2EE message for ${streamId}: ${(error as Error).message}`);
      }
    });
  }

  getStreamInfo(streamId: string): {
    state: HostE2eeState;
    fingerprint: string | null;
    pskBound: boolean;
  } | null {
    const stream = this.streams.get(streamId);
    if (!stream) return null;
    return {
      state: stream.state,
      fingerprint: stream.session?.fingerprint ?? null,
      pskBound: stream.session?.pskBound ?? false,
    };
  }

  drop(streamId: string): void {
    const stream = this.streams.get(streamId);
    if (!stream) return;
    this.streams.delete(streamId);
    this.clearTimer(stream);
    stream.pendingOutbound = [];
    stream.pendingOutboundBytes = 0;
    stream.inFlightOutboundBytes = 0;
    if (stream.backpressured) {
      stream.backpressured = false;
      this.link.onBackpressureChange?.(streamId, false);
    }
    stream.session = null;
    stream.localKeyPair = null;
  }

  stopAll(): void {
    for (const streamId of [...this.streams.keys()]) this.drop(streamId);
  }

  private flushPendingOutbound(stream: HostE2eeStream): void {
    const items = stream.pendingOutbound.splice(0);
    stream.pendingOutboundBytes = 0;
    for (const item of items) {
      if (item.kind === 'binary') {
        this.enqueueEncryptedBinary(stream, item.payload, item.streamIndex);
      } else if (item.kind === 'json') {
        this.enqueueEncryptedJson(stream, item.payload);
      } else {
        this.enqueueOutbound(stream, () => {
          if (this.isLive(stream)) this.link.sendRawRelayJson(item.payload);
        });
      }
    }
    this.syncBackpressure(stream);
  }

  private enqueueEncryptedBinary(
    stream: HostE2eeStream,
    payload: Buffer,
    streamIndex: number | null,
  ): void {
    stream.inFlightOutboundBytes += payload.length;
    this.syncBackpressure(stream);
    this.enqueueOutbound(stream, async () => {
      try {
        if (!this.isLive(stream) || stream.state !== 'active' || !stream.session) return;
        const encrypted = await stream.session.encryptBinary(payload);
        if (!this.isLive(stream)) return;
        this.link.sendRawRelayFrame(
          packRelayOutput(stream.streamId, Buffer.from(encrypted), streamIndex),
        );
      } finally {
        stream.inFlightOutboundBytes = Math.max(0, stream.inFlightOutboundBytes - payload.length);
        if (this.isLive(stream)) this.syncBackpressure(stream);
      }
    });
  }

  private enqueueEncryptedJson(
    stream: HostE2eeStream,
    browserPayload: Record<string, unknown>,
  ): void {
    this.enqueueOutbound(stream, async () => {
      if (!this.isLive(stream) || stream.state !== 'active' || !stream.session) return;
      const envelope = await stream.session.encryptMessage(browserPayload);
      if (!this.isLive(stream)) return;
      this.link.sendRawRelayJson({
        type: 'e2ee_msg',
        clientId: stream.streamId,
        streamId: stream.streamId,
        iv: envelope.iv,
        ciphertext: envelope.ciphertext,
      });
    });
  }

  private enqueueOutbound(stream: HostE2eeStream, task: () => void | Promise<void>): void {
    stream.outboundChain = stream.outboundChain.then(task).catch((error) => {
      this.log(`outbound E2EE error on ${stream.streamId}: ${(error as Error).message}`);
    });
  }

  private enqueueInbound(stream: HostE2eeStream, task: () => void | Promise<void>): void {
    stream.inboundChain = stream.inboundChain.then(task).catch((error) => {
      this.log(`inbound E2EE error on ${stream.streamId}: ${(error as Error).message}`);
    });
  }

  private failStream(stream: HostE2eeStream, code: string, message: string): void {
    this.clearTimer(stream);
    stream.state = 'failed';
    stream.session = null;
    stream.localKeyPair = null;
    stream.pendingOutbound = [];
    stream.pendingOutboundBytes = 0;
    stream.inFlightOutboundBytes = 0;
    if (stream.backpressured) {
      stream.backpressured = false;
      this.link.onBackpressureChange?.(stream.streamId, false);
    }
    this.link.sendRawRelayJson({
      type: 'error',
      clientId: stream.streamId,
      streamId: stream.streamId,
      code,
      message,
    });
  }

  private syncBackpressure(stream: HostE2eeStream): void {
    const shouldPause =
      (stream.state === 'handshaking' &&
        stream.pendingOutboundBytes >= Math.min(E2EE_HANDSHAKE_PAUSE_BYTES, this.maxHoldBytes)) ||
      (stream.state === 'active' &&
        (stream.backpressured
          ? stream.inFlightOutboundBytes > E2EE_OUTBOUND_LOW_BYTES
          : stream.inFlightOutboundBytes >= E2EE_OUTBOUND_HIGH_BYTES));
    if (shouldPause === stream.backpressured) return;
    stream.backpressured = shouldPause;
    this.link.onBackpressureChange?.(stream.streamId, shouldPause);
  }

  private isLive(stream: HostE2eeStream): boolean {
    return this.streams.get(stream.streamId) === stream;
  }

  private clearTimer(stream: HostE2eeStream): void {
    if (stream.handshakeTimer) clearTimeout(stream.handshakeTimer);
    stream.handshakeTimer = null;
  }

  private log(message: string): void {
    if (this.debugEnabled) process.stderr.write(`herdr-remote e2ee: ${message}\n`);
  }
}

// Browser-side Relay End-to-End Encryption (E2EE) session handler.
//
// Runs ephemeral ECDH P-256 + HKDF-SHA256 upon `e2ee_init`, optionally mixing
// in the `#e2ee=` pairing PSK, encrypts/decrypts relayed binary PTY frames and
// sensitive JSON control messages (`e2ee_msg`), and stays 100% synchronous and
// zero-overhead when talking to a host or relay that does not advertise E2EE.

import {
  type E2eeSession,
  type ServerE2eeInitMessage,
  type ServerE2eeMsgMessage,
  decodeE2eePsk,
  decodeE2eePublicKey,
  decodeE2eeSalt,
  deriveE2eePskId,
  deriveE2eeSession,
  generateE2eeKeyPair,
  isE2eeCryptoSupported,
  isE2eeSensitiveClientMessage,
  isE2eeSensitiveHostMessage,
} from '@protocol/e2ee';
import type { ClientJsonMessage, ServerJsonMessage } from '@protocol/messages';
import type { E2eeStatus } from './types';

const MAX_PENDING_OUTBOUND_BYTES = 4 * 1024 * 1024;

type ClientE2eeState = 'idle' | 'handshaking' | 'active' | 'failed';

type PendingOutbound =
  | { kind: 'binary'; bytes: Uint8Array }
  | { kind: 'json'; msg: ClientJsonMessage; sizeBytes: number };

export interface ClientE2eeCallbacks {
  getPsk(): string | undefined;
  sendRawJson(msg: ClientJsonMessage): void;
  sendRawBinary(bytes: Uint8Array): void;
  onDecryptedBinary(bytes: Uint8Array): void;
  onDecryptedJson(msg: ServerJsonMessage): void;
  onStatusChange(status: E2eeStatus): void;
}

export class ClientE2eeTransport {
  private state: ClientE2eeState = 'idle';
  private session: E2eeSession | null = null;
  private generation = 0;
  private pendingOutbound: PendingOutbound[] = [];
  private pendingOutboundBytes = 0;
  private outboundChain: Promise<void> = Promise.resolve();
  private inboundChain: Promise<void> = Promise.resolve();

  constructor(private readonly callbacks: ClientE2eeCallbacks) {}

  public static isBrowserSupported(): boolean {
    return isE2eeCryptoSupported();
  }

  public isActive(): boolean {
    return this.state === 'active' && this.session !== null;
  }

  public getStatus(): E2eeStatus {
    if (!this.isActive() || !this.session) return { active: false };
    return {
      active: true,
      fingerprint: this.session.fingerprint,
      pskBound: this.session.pskBound,
    };
  }

  /** Enter handshaking state when `ready` / `session_restarted` advertises E2EE. */
  public expectHandshake(): void {
    if (this.state === 'idle' && ClientE2eeTransport.isBrowserSupported()) {
      this.state = 'handshaking';
    }
  }

  /** Reset all E2EE state on disconnect, reconnect, or host handoff. */
  public reset(): void {
    const wasActive = this.isActive();
    this.generation += 1;
    this.state = 'idle';
    this.session = null;
    this.pendingOutbound = [];
    this.pendingOutboundBytes = 0;
    this.outboundChain = Promise.resolve();
    this.inboundChain = Promise.resolve();
    if (wasActive) this.callbacks.onStatusChange({ active: false });
  }

  /** Handle host `e2ee_init`: derive directional keys, send `e2ee_ack`, flush queued input. */
  public handleInit(msg: ServerE2eeInitMessage): void {
    if (!ClientE2eeTransport.isBrowserSupported()) {
      this.state = 'failed';
      return;
    }
    const gen = ++this.generation;
    this.state = 'handshaking';
    this.session = null;

    this.inboundChain = this.inboundChain.then(async () => {
      if (this.generation !== gen) return;
      const remotePublicKey = decodeE2eePublicKey(msg.publicKey);
      const salt = decodeE2eeSalt(msg.salt);
      if (!remotePublicKey || !salt) {
        this.fail(gen, 'Invalid E2EE init parameters from host');
        return;
      }
      const rawPsk = this.callbacks.getPsk();
      const psk = rawPsk ? decodeE2eePsk(rawPsk) : null;
      try {
        const [{ keyPair, publicKeyBytes, publicKeyBase64Url }, pskId] = await Promise.all([
          generateE2eeKeyPair(),
          psk ? deriveE2eePskId(psk) : Promise.resolve(undefined),
        ]);
        const session = await deriveE2eeSession({
          role: 'client',
          localKeyPair: keyPair,
          localPublicKey: publicKeyBytes,
          remotePublicKey,
          salt,
          psk,
        });
        if (this.generation !== gen) return;
        this.callbacks.sendRawJson({
          type: 'e2ee_ack',
          publicKey: publicKeyBase64Url,
          ...(pskId ? { pskId } : {}),
        });
        this.session = session;
        this.state = 'active';
        this.callbacks.onStatusChange({
          active: true,
          fingerprint: session.fingerprint,
          pskBound: session.pskBound,
        });
        this.flushPendingOutbound(gen);
      } catch (err) {
        this.fail(gen, err instanceof Error ? err.message : 'E2EE handshake failed');
      }
    });
  }

  /** Encrypt and send a relayed binary terminal input frame (synchronous pass-through when idle). */
  public sendRelayBinary(bytes: Uint8Array): void {
    if (this.state === 'idle') {
      this.callbacks.sendRawBinary(bytes);
      return;
    }
    if (this.state === 'failed') return;
    const copy = bytes.slice();
    if (this.state === 'handshaking') {
      if (this.pendingOutboundBytes + copy.byteLength > MAX_PENDING_OUTBOUND_BYTES) return;
      this.pendingOutbound.push({ kind: 'binary', bytes: copy });
      this.pendingOutboundBytes += copy.byteLength;
      return;
    }
    this.enqueueEncryptedBinary(this.generation, copy);
  }

  /** Encrypt sensitive browser -> host JSON messages over relay; pass non-sensitive through. */
  public sendRelayJson(msg: ClientJsonMessage): void {
    if (this.state === 'idle' || !isE2eeSensitiveClientMessage(msg)) {
      this.callbacks.sendRawJson(msg);
      return;
    }
    if (this.state === 'failed') return;
    if (this.state === 'handshaking') {
      const sizeBytes = JSON.stringify(msg).length;
      if (this.pendingOutboundBytes + sizeBytes > MAX_PENDING_OUTBOUND_BYTES) return;
      this.pendingOutbound.push({ kind: 'json', msg, sizeBytes });
      this.pendingOutboundBytes += sizeBytes;
      return;
    }
    this.enqueueEncryptedJson(this.generation, msg);
  }

  /** Decrypt a relayed binary terminal output frame (synchronous pass-through when idle). */
  public handleRelayBinary(bytes: Uint8Array): void {
    if (this.state === 'idle') {
      this.callbacks.onDecryptedBinary(bytes);
      return;
    }
    const gen = this.generation;
    const copy = bytes.slice();
    this.inboundChain = this.inboundChain.then(async () => {
      if (this.generation !== gen || this.state !== 'active' || !this.session) return;
      try {
        const plain = await this.session.decryptBinary(copy);
        if (this.generation === gen) this.callbacks.onDecryptedBinary(plain);
      } catch (err) {
        console.warn('Dropped invalid E2EE binary frame from relay:', err);
      }
    });
  }

  /** Decrypt a host-encrypted `e2ee_msg` JSON envelope and dispatch the inner message. */
  public handleRelayMsg(msg: ServerE2eeMsgMessage): void {
    const gen = this.generation;
    this.inboundChain = this.inboundChain.then(async () => {
      if (this.generation !== gen || this.state !== 'active' || !this.session) return;
      try {
        const inner = await this.session.decryptMessage<ServerJsonMessage>(msg.iv, msg.ciphertext);
        if (!isE2eeSensitiveHostMessage(inner)) {
          console.warn('Dropped unexpected message type inside E2EE envelope');
          return;
        }
        if (this.generation === gen) this.callbacks.onDecryptedJson(inner);
      } catch (err) {
        console.warn('Dropped invalid E2EE JSON envelope from relay:', err);
      }
    });
  }

  /** Run `fn` synchronously when idle, or after all queued inbound decryptions finish. */
  public runAfterInbound(fn: () => void): void {
    if (this.state === 'idle') {
      fn();
      return;
    }
    const gen = this.generation;
    this.inboundChain = this.inboundChain.then(() => {
      if (this.generation === gen) fn();
    });
  }

  private flushPendingOutbound(gen: number): void {
    const items = this.pendingOutbound.splice(0);
    this.pendingOutboundBytes = 0;
    for (const item of items) {
      if (item.kind === 'binary') this.enqueueEncryptedBinary(gen, item.bytes);
      else this.enqueueEncryptedJson(gen, item.msg);
    }
  }

  private enqueueEncryptedBinary(gen: number, bytes: Uint8Array): void {
    this.outboundChain = this.outboundChain
      .then(async () => {
        if (this.generation !== gen || this.state !== 'active' || !this.session) return;
        const encrypted = await this.session.encryptBinary(bytes);
        if (this.generation === gen) this.callbacks.sendRawBinary(encrypted);
      })
      .catch((err) => {
        console.warn('Failed to encrypt outbound E2EE binary frame:', err);
      });
  }

  private enqueueEncryptedJson(gen: number, msg: ClientJsonMessage): void {
    this.outboundChain = this.outboundChain
      .then(async () => {
        if (this.generation !== gen || this.state !== 'active' || !this.session) return;
        const envelope = await this.session.encryptMessage(msg);
        if (this.generation === gen) {
          this.callbacks.sendRawJson({
            type: 'e2ee_msg',
            iv: envelope.iv,
            ciphertext: envelope.ciphertext,
          });
        }
      })
      .catch((err) => {
        console.warn('Failed to encrypt outbound E2EE control message:', err);
      });
  }

  private fail(gen: number, reason: string): void {
    if (this.generation !== gen) return;
    const wasActive = this.isActive();
    this.state = 'failed';
    this.session = null;
    this.pendingOutbound = [];
    this.pendingOutboundBytes = 0;
    console.warn(`E2EE handshake failed: ${reason}`);
    if (wasActive) this.callbacks.onStatusChange({ active: false });
  }
}

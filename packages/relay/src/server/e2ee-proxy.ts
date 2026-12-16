// Zero-knowledge blind forwarding for Relay End-to-End Encryption (E2EE).
//
// The relay validates stream ownership, negotiation state, and payload size
// caps, then forwards `e2ee_init`, `e2ee_ack`, and `e2ee_msg` envelopes
// untouched without ever decrypting or inspecting the ciphertext.

import {
  type ClientE2eeAckMessage,
  type ClientE2eeMsgMessage,
  type HostE2eeInitMessage,
  type HostE2eeMsgMessage,
  isValidE2eeCiphertext,
  isValidE2eeIv,
  isValidE2eePskId,
  isValidE2eePublicKey,
  isValidE2eeSalt,
} from '../protocol/index.js';
import { isOpen, jsonSend } from './sockets.js';
import type { RelayClient, RelayContext, RelayHost } from './types.js';

function ownsE2eeStream(host: RelayHost, client: RelayClient, streamId?: string): boolean {
  if (client.hostId !== host.id || !client.session?.e2ee) return false;
  if (streamId !== undefined && client.session.streamId !== streamId) return false;
  return true;
}

/** Forward host `e2ee_init` handshake parameters to the owning browser window. */
export function forwardHostE2eeInit(
  host: RelayHost,
  client: RelayClient,
  streamId: string | undefined,
  message: HostE2eeInitMessage,
): void {
  if (!ownsE2eeStream(host, client, streamId) || !isOpen(client.ws)) return;
  if (!isValidE2eePublicKey(message.publicKey) || !isValidE2eeSalt(message.salt)) return;
  jsonSend(client.ws, {
    type: 'e2ee_init',
    publicKey: message.publicKey,
    salt: message.salt,
  });
}

/** Forward browser `e2ee_ack` handshake response to the owning host stream. */
export function forwardClientE2eeAck(
  host: RelayHost,
  client: RelayClient,
  message: ClientE2eeAckMessage,
): void {
  if (!ownsE2eeStream(host, client) || !client.session || !isOpen(host.ws)) return;
  if (!isValidE2eePublicKey(message.publicKey)) return;
  if (message.pskId !== undefined && !isValidE2eePskId(message.pskId)) return;
  jsonSend(host.ws, {
    type: 'e2ee_ack',
    clientId: client.session.streamId,
    streamId: client.session.streamId,
    publicKey: message.publicKey,
    ...(message.pskId ? { pskId: message.pskId } : {}),
  });
}

/** Blindly forward a host-encrypted `e2ee_msg` envelope to the owning browser. */
export function forwardHostE2eeMsg(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient,
  streamId: string | undefined,
  message: HostE2eeMsgMessage,
): void {
  if (!ownsE2eeStream(host, client, streamId) || !isOpen(client.ws)) return;
  if (
    !isValidE2eeIv(message.iv) ||
    !isValidE2eeCiphertext(message.ciphertext, relay.config.relay.maxPayloadBytes)
  ) {
    return;
  }
  jsonSend(client.ws, {
    type: 'e2ee_msg',
    iv: message.iv,
    ciphertext: message.ciphertext,
  });
}

/** Blindly forward a browser-encrypted `e2ee_msg` envelope to the owning host stream. */
export function forwardClientE2eeMsg(
  relay: RelayContext,
  host: RelayHost,
  client: RelayClient,
  message: ClientE2eeMsgMessage,
): void {
  if (!ownsE2eeStream(host, client) || !client.session || !isOpen(host.ws)) return;
  if (
    !isValidE2eeIv(message.iv) ||
    !isValidE2eeCiphertext(message.ciphertext, relay.config.relay.maxPayloadBytes)
  ) {
    return;
  }
  jsonSend(host.ws, {
    type: 'e2ee_msg',
    clientId: client.session.streamId,
    streamId: client.session.streamId,
    iv: message.iv,
    ciphertext: message.ciphertext,
  });
}

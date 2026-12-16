// The first message a workstation sends the relay: who it is, what it runs,
// and the facts about its terminal and Herdr that a browser cannot learn itself.

import os from 'node:os';
import { CAPABILITY, PROTOCOL_VERSION } from 'herdr-remote-relay/protocol';
import { readHerdrPrefixKeys } from './herdr-prefix-keys.js';

export interface HostHelloIdentity {
  hostId: string;
  token: string;
  password: string;
  version: string;
  terminalPalette: unknown;
  terminalFont: unknown;
  p2pAvailable?: boolean;
}

/** Built afresh for each connection, so a reconnect reports the config as it is now. */
export function hostHello(identity: HostHelloIdentity) {
  return {
    type: 'host_hello',
    protocol: PROTOCOL_VERSION,
    hostId: identity.hostId,
    token: identity.token,
    password: identity.password || null,
    hostname: os.hostname(),
    platform: process.platform,
    ...(process.platform === 'win32' &&
    (process.env.MSYSTEM || /(?:^|[\\/])(?:bash|sh)(?:\.exe)?$/i.test(process.env.SHELL || ''))
      ? { shellProfile: 'git-bash' }
      : {}),
    arch: process.arch,
    version: identity.version,
    terminalPalette: identity.terminalPalette || null,
    terminalFont: identity.terminalFont,
    herdrPrefixKeys: readHerdrPrefixKeys(),
    capabilities: [
      CAPABILITY.hostHandoff,
      CAPABILITY.idleHeartbeat,
      CAPABILITY.binaryFrameV2,
      CAPABILITY.pasteAnyFile,
      CAPABILITY.pasteStream,
      CAPABILITY.fsBrowse,
      CAPABILITY.fsWrite,
      CAPABILITY.paneActions,
      CAPABILITY.paneReply,
      CAPABILITY.relayE2ee,
      ...(identity.p2pAvailable ? [CAPABILITY.p2pWebrtc] : []),
      ...(process.platform === 'win32' ? [CAPABILITY.adminTabs] : []),
    ],
  };
}

#!/usr/bin/env node

// Standalone entry point for the Herdr Remote relay.
//
// This binary has no knowledge of the herdr-remote plugin: it can be installed
// and run on its own host (`npm i -g herdr-remote-relay`) with nothing but
// environment variables for configuration.

import fs from 'node:fs';
import path from 'node:path';
import { loadRelayConfig, PACKAGE_ROOT } from '../dist/relay-config.js';
import { RelayServer, VERSION, PROTOCOL_VERSION } from '../dist/relay-server.js';

const USAGE = `herdr-remote-relay ${VERSION} — standalone relay for Herdr Remote

Usage: herdr-remote-relay [options]

Options:
  --password <password>      Workstation password (RELAY_PASSWORD, empty for public)
  --admin-token <token>      Admin dashboard token (RELAY_ADMIN_TOKEN)
  --deployment-mode <mode>   Deployment mode: local or remote (default remote)
  --public-url <url>         Public URL for browsers (RELAY_PUBLIC_URL)
  --bind <address>           Listen address (default 127.0.0.1, RELAY_BIND)
  --port <number>            Listen port (default 8787, RELAY_PORT)
  --trust-proxy              Trust X-Forwarded-For headers (RELAY_TRUST_PROXY)
  --state-file <file>        Auth state file path (RELAY_AUTH_STATE_FILE)
  --allowed-origins <list>   Allowed browser origins, comma-separated
  --max-clients <number>     Max clients per workstation (default 16)
  --max-hosts <number>       Max workstations on this relay (default 1024)
  --max-pending-handshakes <n> Max unauthenticated WebSockets (default 1024)
  --max-buffered-bytes <n>   Max queued bytes per browser (default 4194304)
  --host-reconnect-grace-ms <n> Grace period for host handoff (default 30000)
  --p2p-enabled <bool>       Enable direct WebRTC P2P coordination (RELAY_P2P_ENABLED)
  --ice-servers <list|json>  Companion STUN/ICE servers (RELAY_ICE_SERVERS)
  --stun-port <number>       Built-in UDP STUN port, 0 disables (RELAY_STUN_PORT)
  --stun-bind <address>      Built-in STUN bind address (RELAY_STUN_BIND)
  --stun-host <host>         Public host advertised for built-in STUN (RELAY_STUN_HOST)
  --stun-alt-port <number>   Secondary STUN port, 0 disables, empty=auto (RELAY_STUN_ALT_PORT)
  --stun-alt-bind <address>  Secondary STUN bind IP for 2-IP RFC 5780 (RELAY_STUN_ALT_BIND)
  --stun-alt-host <host>     Secondary public STUN host/IP (RELAY_STUN_ALT_HOST)
  --turn-urls <list|json>    External TURN URLs, max 4 (RELAY_TURN_URLS)
  --turn-secret <secret>     HMAC shared secret for coturn REST auth (RELAY_TURN_SECRET)
  --turn-ttl-sec <number>    TURN credential TTL in seconds, 60..86400 (RELAY_TURN_TTL_SEC)
  --metrics-enabled          Expose Prometheus /metrics endpoint (RELAY_METRICS_ENABLED)
  --push-enabled <bool>      Enable VAPID Web Push alerts (RELAY_PUSH_ENABLED)
  --vapid-public-key <key>   VAPID P-256 public key in base64url (RELAY_VAPID_PUBLIC_KEY)
  --vapid-private-key <key>  VAPID P-256 private key in base64url (RELAY_VAPID_PRIVATE_KEY)
  --vapid-subject <uri>      VAPID mailto: or https: contact URI (RELAY_VAPID_SUBJECT)
  --config <file>            JSON config file (HERDR_RELAY_CONFIG)
  -h, --help                 Show help
  -v, --version              Show version

Guide: docs/self-hosted-relay.md
`;

function webUiBuilt() {
  return fs.existsSync(path.join(PACKAGE_ROOT, 'web', 'dist', 'index.html'));
}

async function main(argv = process.argv.slice(2)) {
  let loaded;
  try {
    loaded = loadRelayConfig({ argv });
  } catch (error) {
    process.stderr.write(`herdr-remote-relay: ${error.message}\n`);
    process.exitCode = 1;
    return;
  }
  const { config, help, version, errors, warnings, configFile } = loaded;

  if (help) {
    process.stdout.write(USAGE);
    return;
  }
  if (version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (errors.length > 0) {
    for (const message of errors) process.stderr.write(`herdr-remote-relay: ${message}\n`);
    process.stderr.write(USAGE);
    process.exitCode = 2;
    return;
  }

  const server = new RelayServer(config);
  let address;
  try {
    address = await server.listen(config.relay.port, config.relay.host);
  } catch (error) {
    const hint =
      error.code === 'EADDRINUSE'
        ? ` (port ${config.relay.port} is already in use)`
        : error.code === 'EACCES'
          ? ` (no permission to bind port ${config.relay.port})`
          : '';
    process.stderr.write(`herdr-remote-relay: failed to listen${hint}: ${error.message}\n`);
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`herdr-remote-relay ${VERSION} (protocol ${PROTOCOL_VERSION})\n`);
  process.stdout.write(`  listening   http://${config.relay.host}:${address.port}\n`);
  process.stdout.write(`  public url  ${config.relay.publicUrl}\n`);
  process.stdout.write(
    `  password    ${config.auth.password ? 'set' : 'not set (public relay)'}\n`,
  );
  process.stdout.write(
    `  admin       ${config.auth.adminToken ? 'set (/admin)' : 'not configured'}\n`,
  );
  process.stdout.write(`  state file  ${server.stateFile}\n`);
  const stunAddr = server.stunServer?.address();
  const stunPorts = server.stunServer?.getPorts();
  process.stdout.write(
    `  p2p direct  ${server.p2pEnabled ? 'enabled (WebRTC DataChannel + WSS relay)' : 'disabled'}\n`,
  );
  if (stunAddr && stunPorts) {
    const altSuffix = stunPorts.altPort > 0 ? ` + alt udp:${stunPorts.altPort}` : '';
    process.stdout.write(`  stun server udp://${stunAddr.host}:${stunPorts.port}${altSuffix}\n`);
  }
  if (config.relay.turnUrls.length > 0 && config.relay.turnSecret) {
    process.stdout.write(`  turn relay  enabled (${config.relay.turnUrls.length} URL(s))\n`);
  }
  if (server.metricsEnabled) {
    process.stdout.write(
      `  metrics     enabled (/metrics${config.auth.adminToken ? ', admin auth required' : ''})\n`,
    );
  }
  if (server.webPush.enabled) {
    process.stdout.write('  web push    enabled (VAPID)\n');
  }
  if (configFile) process.stdout.write(`  config file ${configFile}\n`);
  if (!webUiBuilt()) {
    process.stdout.write('  web ui      NOT BUILT (run "npm run build" in this package)\n');
  }
  for (const warning of warnings) process.stdout.write(`  warning: ${warning}\n`);

  let closing = false;
  const stop = (signal) => {
    if (closing) return;
    closing = true;
    process.stdout.write(`herdr-remote-relay: ${signal} received, shutting down\n`);
    server.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

main().catch((error) => {
  process.stderr.write(`herdr-remote-relay: ${error.stack || error.message}\n`);
  process.exitCode = 1;
});

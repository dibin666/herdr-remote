// Manages the workstation's shared direct WebTransport server lifecycle:
// lazy startup, external endpoint discovery (NAT-PMP + TUN-safe STUN),
// periodic NAT keepalive, 10-day certificate rotation, and pinhole poking.

import {
  DEFAULT_ICE_SERVERS,
  type IceServerConfig,
  type P2pDirectEndpoint,
  sanitizeIceServers,
} from 'herdr-remote-relay/protocol';
import {
  type StunEndpoint,
  buildDirectEndpoint,
  collectInterfaceEndpoints,
  mergeEndpoints,
  pickFastestStunServer,
  queryStunOnSocket,
  sendNatPinhole,
  tryNatPmpMapping,
} from './p2p-discovery.js';
import type {
  DirectServerFactory,
  DirectTransportServer,
  DirectTransportStream,
} from './p2p-loader.js';

/** Refresh STUN NAT binding periodically so mappings do not expire. */
const STUN_KEEPALIVE_INTERVAL_MS = 25_000;
/** Rotate the 10-day self-signed cert well before Chrome's 14-day ceiling. */
const CERT_ROTATE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

export interface DirectEndpointHostOptions {
  serverFactory: DirectServerFactory | null;
  directPort?: number;
  customDirectUrls?: string;
  disableDiscovery?: boolean;
  staticEndpoints?: P2pDirectEndpoint[];
  onPublish(certHash: string, endpoints: P2pDirectEndpoint[]): void;
  onStream(stream: DirectTransportStream): void;
  log(message: string): void;
}

export class DirectEndpointHost {
  private stunServers: IceServerConfig[] = [...DEFAULT_ICE_SERVERS];
  private server: DirectTransportServer | null = null;
  private startingPromise: Promise<void> | null = null;
  private selectedStun: StunEndpoint | null = null;
  private natPmpEndpoint: P2pDirectEndpoint | null = null;
  private stunEndpoint: P2pDirectEndpoint | null = null;
  private lastPublishedSignature = '';
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private certRotateTimer: NodeJS.Timeout | null = null;
  private generation = 0;

  constructor(private readonly options: DirectEndpointHostOptions) {}

  get available(): boolean {
    return this.options.serverFactory !== null;
  }

  get serverInfo(): { port: number; certHash: string } | null {
    return this.server ? { port: this.server.port, certHash: this.server.certHash } : null;
  }

  setStunServers(servers: unknown): void {
    const sanitized = sanitizeIceServers(servers);
    if (sanitized.length > 0 || Array.isArray(servers)) this.stunServers = sanitized;
  }

  startOrPublish(iceServers?: unknown): Promise<void> {
    if (iceServers !== undefined) this.setStunServers(iceServers);
    if (!this.options.serverFactory) return Promise.resolve();
    this.lastPublishedSignature = '';
    if (this.server) {
      this.publishEndpoints();
      return Promise.resolve();
    }
    if (this.startingPromise) return this.startingPromise;

    const gen = ++this.generation;
    this.startingPromise = (async () => {
      const server = await this.options.serverFactory?.({ port: this.options.directPort });
      if (gen !== this.generation) {
        server?.close();
        return;
      }
      if (!server) return;
      this.server = server;
      server.onStream((stream) => this.options.onStream(stream));
      this.options.log(`WebTransport listening on UDP port ${server.port} (${server.family})`);
      this.publishEndpoints();
      this.scheduleCertRotation(gen);
      if (!this.options.disableDiscovery) void this.discoverExternalEndpoints(gen);
    })()
      .catch((error) => {
        this.options.log(`failed to start WebTransport server: ${(error as Error).message}`);
      })
      .finally(() => {
        this.startingPromise = null;
      });
    return this.startingPromise;
  }

  pokeClient(clientIp: string | undefined): void {
    if (!this.server || !clientIp || this.options.disableDiscovery) return;
    sendNatPinhole(this.server.socket, this.server.family, clientIp);
  }

  stop(): void {
    this.generation += 1;
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    if (this.certRotateTimer) {
      clearInterval(this.certRotateTimer);
      this.certRotateTimer = null;
    }
    this.selectedStun = null;
    this.natPmpEndpoint = null;
    this.stunEndpoint = null;
    this.lastPublishedSignature = '';
    const srv = this.server;
    this.server = null;
    srv?.close();
  }

  private collectCurrentEndpoints(): P2pDirectEndpoint[] {
    if (this.options.staticEndpoints) return mergeEndpoints(this.options.staticEndpoints);
    if (!this.server) return [];
    const base = collectInterfaceEndpoints(this.server.port, {
      customUrls: this.options.customDirectUrls,
      ipv4Only: this.server.family === 'IPv4',
    });
    const extras: P2pDirectEndpoint[] = [];
    if (this.natPmpEndpoint) extras.push(this.natPmpEndpoint);
    if (this.stunEndpoint) extras.push(this.stunEndpoint);
    return mergeEndpoints([...base, ...extras]);
  }

  private publishEndpoints(): void {
    if (!this.server) return;
    const endpoints = this.collectCurrentEndpoints();
    const signature = `${this.server.certHash}|${endpoints.map((e) => e.url).join(',')}`;
    if (signature === this.lastPublishedSignature) return;
    this.lastPublishedSignature = signature;
    this.options.log(
      `advertising ${endpoints.length} direct endpoints: ${endpoints.map((e) => `${e.scope}:${e.url}`).join(', ')}`,
    );
    this.options.onPublish(this.server.certHash, endpoints);
  }

  private async discoverExternalEndpoints(gen: number): Promise<void> {
    const server = this.server;
    if (!server) return;

    const [pmp, fastestStun] = await Promise.all([
      tryNatPmpMapping(server.port),
      pickFastestStunServer(this.stunServers),
    ]);
    if (gen !== this.generation || this.server !== server) return;

    if (pmp) {
      this.natPmpEndpoint = buildDirectEndpoint(pmp.externalIp, pmp.externalPort, 'upnp');
      this.options.log(`NAT-PMP mapped ${pmp.externalIp}:${pmp.externalPort} via ${pmp.gateway}`);
    }
    if (fastestStun && server.socket) {
      this.selectedStun = fastestStun;
      this.options.log(
        `selected fastest STUN ${fastestStun.host}:${fastestStun.port} (${fastestStun.rttMs}ms)`,
      );
      const mapped = await queryStunOnSocket(
        server.socket,
        server.family,
        fastestStun.ip,
        fastestStun.port,
      );
      if (gen !== this.generation || this.server !== server) return;
      if (mapped) {
        this.stunEndpoint = buildDirectEndpoint(mapped.ip, mapped.port, 'stun');
        this.options.log(`STUN mapped direct socket to ${mapped.ip}:${mapped.port}`);
      }
      this.scheduleStunKeepalive(gen);
    }
    this.publishEndpoints();
  }

  private scheduleStunKeepalive(gen: number): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = setInterval(() => {
      if (gen !== this.generation || !this.server?.socket || !this.selectedStun) return;
      void queryStunOnSocket(
        this.server.socket,
        this.server.family,
        this.selectedStun.ip,
        this.selectedStun.port,
      ).then((mapped) => {
        if (gen !== this.generation || !mapped) return;
        const next = buildDirectEndpoint(mapped.ip, mapped.port, 'stun');
        if (next.url !== this.stunEndpoint?.url) {
          this.stunEndpoint = next;
          this.publishEndpoints();
        }
      });
    }, STUN_KEEPALIVE_INTERVAL_MS);
    this.keepaliveTimer.unref?.();
  }

  private scheduleCertRotation(gen: number): void {
    if (this.certRotateTimer) clearInterval(this.certRotateTimer);
    this.certRotateTimer = setInterval(() => {
      if (gen !== this.generation || !this.server) return;
      this.server.rotateCert();
      this.publishEndpoints();
    }, CERT_ROTATE_INTERVAL_MS);
    this.certRotateTimer.unref?.();
  }
}

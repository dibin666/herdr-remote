// Pure-Node UPnP IGD v1/v2 client: SSDP M-SEARCH discovery, root device XML
// inspection, and SOAP WANIPConnection / WANPPPConnection port mapping for both
// UDP and TCP.

import dgram from 'node:dgram';
import http from 'node:http';
import net from 'node:net';
import {
  isBlockedCandidateIp,
  isPrivateIpv4,
  isPublicIpv4,
  normalizeIp,
} from './interface-filter.js';

export const SSDP_MULTICAST_HOST = '239.255.255.250';
export const SSDP_MULTICAST_PORT = 1900;

const DEFAULT_SSDP_TIMEOUT_MS = 1_500;
const DEFAULT_SSDP_SETTLE_MS = 120;
const DEFAULT_HTTP_TIMEOUT_MS = 2_000;
const MAX_XML_RESPONSE_BYTES = 256 * 1024;
const UPNP_ERR_CONFLICT_IN_MAPPING = 718;
const UPNP_ERR_ONLY_PERMANENT_LEASES = 725;

const SSDP_SEARCH_TARGETS = [
  'urn:schemas-upnp-org:device:InternetGatewayDevice:2',
  'urn:schemas-upnp-org:device:InternetGatewayDevice:1',
  'urn:schemas-upnp-org:service:WANIPConnection:2',
  'urn:schemas-upnp-org:service:WANIPConnection:1',
  'urn:schemas-upnp-org:service:WANPPPConnection:1',
] as const;

const SERVICE_PRIORITY: ReadonlyArray<string> = [
  'urn:schemas-upnp-org:service:WANIPConnection:2',
  'urn:schemas-upnp-org:service:WANIPConnection:1',
  'urn:schemas-upnp-org:service:WANPPPConnection:1',
];

export type UpnpProtocol = 'udp' | 'tcp';

export interface UpnpIgdService {
  locationUrl: string;
  controlUrl: string;
  serviceType: string;
  localIp: string | null;
}

export interface UpnpDiscoverOptions {
  ssdpHost?: string;
  ssdpPort?: number;
  timeoutMs?: number;
  settleMs?: number;
  httpTimeoutMs?: number;
  allowLoopbackForTest?: boolean;
}

export interface UpnpAddMappingOptions {
  service: UpnpIgdService;
  internalPort: number;
  externalPort?: number;
  internalClient: string;
  protocol: UpnpProtocol;
  description?: string;
  leaseDurationSec: number;
  httpTimeoutMs?: number;
  allowPrivateExternalIp?: boolean;
}

export interface UpnpAddMappingResult {
  externalIp: string;
  externalPort: number;
  internalPort: number;
  leaseDurationSec: number;
  protocol: UpnpProtocol;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isAllowedDescriptionUrl(rawUrl: string, allowLoopback: boolean): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  const host = normalizeIp(parsed.hostname);
  if (net.isIP(host) !== 4) return null;
  // SSRF guard: router XML descriptions only live on local LAN (or loopback in unit tests).
  if (isPrivateIpv4(host)) return parsed;
  if (allowLoopback && (host === '127.0.0.1' || host.startsWith('127.'))) return parsed;
  return null;
}

function parseSsdpLocation(packet: string): string | null {
  for (const line of packet.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    if (key === 'location') {
      const value = line.slice(colon + 1).trim();
      return value || null;
    }
  }
  return null;
}

function buildSsdpSearchPacket(host: string, port: number, st: string): Buffer {
  return Buffer.from(
    [
      'M-SEARCH * HTTP/1.1',
      `HOST: ${host}:${port}`,
      'MAN: "ssdp:discover"',
      'MX: 1',
      `ST: ${st}`,
      '',
      '',
    ].join('\r\n'),
    'ascii',
  );
}

/** Discover unique UPnP IGD root device description URLs via SSDP M-SEARCH. */
export async function discoverSsdpLocations(options: UpnpDiscoverOptions = {}): Promise<string[]> {
  const ssdpHost = options.ssdpHost ?? SSDP_MULTICAST_HOST;
  const ssdpPort = options.ssdpPort ?? SSDP_MULTICAST_PORT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SSDP_TIMEOUT_MS;
  const settleMs = options.settleMs ?? DEFAULT_SSDP_SETTLE_MS;
  const allowLoopback = Boolean(options.allowLoopbackForTest);

  const socket = dgram.createSocket('udp4');
  const locations = new Set<string>();

  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, () => {
        socket.off('error', reject);
        resolve();
      });
    });

    await new Promise<void>((resolve) => {
      let settled = false;
      let settleTimer: NodeJS.Timeout | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        if (settleTimer) clearTimeout(settleTimer);
        socket.off('message', onMessage);
        resolve();
      };

      const onMessage = (msg: Buffer) => {
        const location = parseSsdpLocation(msg.toString('utf8'));
        if (!location) return;
        const parsed = isAllowedDescriptionUrl(location, allowLoopback);
        if (!parsed) return;
        locations.add(parsed.toString());
        if (!settleTimer) {
          settleTimer = setTimeout(finish, Math.min(settleMs, timeoutMs));
          settleTimer.unref?.();
        }
      };

      const hardTimer = setTimeout(finish, timeoutMs);
      hardTimer.unref?.();
      socket.on('message', onMessage);
      socket.on('error', () => {
        // Ignore transient multicast/interface errors during SSDP sweep.
      });

      for (const st of SSDP_SEARCH_TARGETS) {
        const packet = buildSsdpSearchPacket(ssdpHost, ssdpPort, st);
        socket.send(packet, ssdpPort, ssdpHost, () => {
          // Best-effort SSDP probe; other search targets or fallback protocols remain available.
        });
      }
    });
  } catch {
    return [];
  } finally {
    try {
      socket.close();
    } catch {
      // Socket already closed.
    }
  }

  return [...locations];
}

function httpRequestText(
  url: string,
  options: {
    method: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
    timeoutMs: number;
  },
): Promise<{ statusCode: number; body: string; localIp: string | null }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: options.method,
        headers: options.headers,
        timeout: options.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const localIp = res.socket?.localAddress ? normalizeIp(res.socket.localAddress) : null;
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_XML_RESPONSE_BYTES) {
            req.destroy(new Error('UPnP XML response too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            localIp,
          });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('UPnP HTTP request timed out')));
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function extractXmlTag(xml: string, tagName: string): string | null {
  const re = new RegExp(
    `<(?:[\\w-]+:)?${tagName}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${tagName}>`,
    'i',
  );
  const match = re.exec(xml);
  return match ? match[1].trim() : null;
}

/** Parse a UPnP root device XML document and return the highest-priority IGD service. */
function parseIgdRootXml(
  xml: string,
  locationUrl: string,
): { serviceType: string; controlUrl: string } | null {
  const urlBase = extractXmlTag(xml, 'URLBase') || locationUrl;
  const serviceBlocks =
    xml.match(/<(?:[\w-]+:)?service\b[^>]*>[\s\S]*?<\/(?:[\w-]+:)?service>/gi) ?? [];

  let best: { serviceType: string; controlUrl: string; rank: number } | null = null;
  for (const block of serviceBlocks) {
    const serviceType = extractXmlTag(block, 'serviceType');
    const rawControlUrl = extractXmlTag(block, 'controlURL');
    if (!serviceType || !rawControlUrl) continue;
    const rank = SERVICE_PRIORITY.indexOf(serviceType);
    if (rank === -1) continue;
    let controlUrl: string;
    try {
      controlUrl = new URL(rawControlUrl, urlBase).toString();
    } catch {
      continue;
    }
    if (!best || rank < best.rank) {
      best = { serviceType, controlUrl, rank };
    }
  }
  return best ? { serviceType: best.serviceType, controlUrl: best.controlUrl } : null;
}

/** Discover the first usable UPnP IGD control service on the local network. */
export async function discoverUpnpIgdService(
  options: UpnpDiscoverOptions = {},
): Promise<UpnpIgdService | null> {
  const httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const allowLoopback = Boolean(options.allowLoopbackForTest);
  const locations = await discoverSsdpLocations(options);

  let best: { service: UpnpIgdService; rank: number } | null = null;
  for (const locationUrl of locations) {
    try {
      const res = await httpRequestText(locationUrl, {
        method: 'GET',
        timeoutMs: httpTimeoutMs,
      });
      if (res.statusCode < 200 || res.statusCode >= 300) continue;
      const parsed = parseIgdRootXml(res.body, locationUrl);
      if (!parsed) continue;
      // Enforce same SSRF locality guard on the resolved controlURL.
      if (!isAllowedDescriptionUrl(parsed.controlUrl, allowLoopback)) continue;
      const rank = SERVICE_PRIORITY.indexOf(parsed.serviceType);
      const service: UpnpIgdService = {
        locationUrl,
        controlUrl: parsed.controlUrl,
        serviceType: parsed.serviceType,
        localIp: res.localIp,
      };
      if (!best || rank < best.rank) {
        best = { service, rank };
        if (rank === 0) break;
      }
    } catch {
      // Try next discovered location if one device failed to serve XML.
    }
  }
  return best?.service ?? null;
}

function buildSoapEnvelope(
  serviceType: string,
  action: string,
  args: Record<string, string | number>,
): string {
  const fields = Object.entries(args)
    .map(([key, value]) => `<${key}>${escapeXml(String(value))}</${key}>`)
    .join('');
  return [
    '<?xml version="1.0"?>',
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">',
    '<s:Body>',
    `<u:${action} xmlns:u="${serviceType}">${fields}</u:${action}>`,
    '</s:Body>',
    '</s:Envelope>',
  ].join('');
}

async function sendSoapAction(
  service: UpnpIgdService,
  action: string,
  args: Record<string, string | number>,
  timeoutMs: number,
): Promise<{ ok: boolean; body: string; errorCode?: number }> {
  const envelope = buildSoapEnvelope(service.serviceType, action, args);
  const res = await httpRequestText(service.controlUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset="utf-8"',
      'Content-Length': String(Buffer.byteLength(envelope, 'utf8')),
      SOAPAction: `"${service.serviceType}#${action}"`,
    },
    body: envelope,
    timeoutMs,
  });
  if (res.statusCode >= 200 && res.statusCode < 300) {
    return { ok: true, body: res.body };
  }
  const codeText = extractXmlTag(res.body, 'errorCode');
  const errorCode = codeText ? Number.parseInt(codeText, 10) : undefined;
  return {
    ok: false,
    body: res.body,
    errorCode: Number.isFinite(errorCode) ? errorCode : undefined,
  };
}

/** Query the IGD router's external IPv4 address via SOAP `GetExternalIPAddress`. */
async function getUpnpExternalIp(
  service: UpnpIgdService,
  options: { httpTimeoutMs?: number; allowPrivateExternalIp?: boolean } = {},
): Promise<string | null> {
  try {
    const res = await sendSoapAction(
      service,
      'GetExternalIPAddress',
      {},
      options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
    );
    if (!res.ok) return null;
    const rawIp = extractXmlTag(res.body, 'NewExternalIPAddress');
    if (!rawIp) return null;
    const ip = normalizeIp(rawIp);
    if (net.isIP(ip) !== 4) return null;
    if (options.allowPrivateExternalIp) {
      return isBlockedCandidateIp(ip) ? null : ip;
    }
    return isPublicIpv4(ip) ? ip : null;
  } catch {
    return null;
  }
}

/** Create or renew a UPnP IGD port mapping via SOAP `AddPortMapping`. */
export async function addUpnpPortMapping(
  options: UpnpAddMappingOptions,
): Promise<UpnpAddMappingResult | null> {
  const timeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const externalIp = await getUpnpExternalIp(options.service, {
    httpTimeoutMs: timeoutMs,
    allowPrivateExternalIp: options.allowPrivateExternalIp,
  });
  if (!externalIp) return null;

  const proto = options.protocol.toUpperCase();
  const description = options.description || 'herdr-remote';
  let externalPort = options.externalPort ?? options.internalPort;
  let leaseDurationSec = Math.max(0, Math.floor(options.leaseDurationSec));

  const tryAdd = () =>
    sendSoapAction(
      options.service,
      'AddPortMapping',
      {
        NewRemoteHost: '',
        NewExternalPort: externalPort,
        NewProtocol: proto,
        NewInternalPort: options.internalPort,
        NewInternalClient: options.internalClient,
        NewEnabled: 1,
        NewPortMappingDescription: description,
        NewLeaseDuration: leaseDurationSec,
      },
      timeoutMs,
    );

  try {
    let res = await tryAdd();
    if (!res.ok && res.errorCode === UPNP_ERR_ONLY_PERMANENT_LEASES && leaseDurationSec > 0) {
      leaseDurationSec = 0;
      res = await tryAdd();
    }
    if (!res.ok && res.errorCode === UPNP_ERR_CONFLICT_IN_MAPPING) {
      externalPort = ((externalPort - 1024 + 17) % 64511) + 1024;
      res = await tryAdd();
    }
    if (!res.ok) return null;
    return {
      externalIp,
      externalPort,
      internalPort: options.internalPort,
      leaseDurationSec,
      protocol: options.protocol,
    };
  } catch {
    return null;
  }
}

/** Remove a UPnP IGD port mapping via SOAP `DeletePortMapping`. */
export async function deleteUpnpPortMapping(options: {
  service: UpnpIgdService;
  externalPort: number;
  protocol: UpnpProtocol;
  httpTimeoutMs?: number;
}): Promise<boolean> {
  try {
    const res = await sendSoapAction(
      options.service,
      'DeletePortMapping',
      {
        NewRemoteHost: '',
        NewExternalPort: options.externalPort,
        NewProtocol: options.protocol.toUpperCase(),
      },
      options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
    );
    return res.ok;
  } catch {
    return false;
  }
}

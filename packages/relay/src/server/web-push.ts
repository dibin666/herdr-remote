// Zero-dependency VAPID Web Push manager for the relay: persists VAPID keys and
// per-device subscriptions, and sends collapsed push alerts when a workstation's
// agents become blocked or done.

import path from 'node:path';
import type { ServerAgentStatusMessage } from '../protocol/messages.js';
import type { RelayMode } from '../relay-config.js';
import { readJson, writeJsonAtomic } from '../state.js';
import type { RelayHost } from './types.js';
import {
  type VapidKeyPair,
  createVapidAuthHeader,
  encryptWebPushPayload,
  generateVapidKeyPair,
  isValidVapidSubject,
  validateSubscriptionKeys,
  validateVapidKeyPair,
} from './web-push-crypto.js';
import {
  type PushRequestSender,
  sendHttpPushRequest,
  validatePushEndpoint,
} from './web-push-transport.js';

export type { PushRequestSender };
export { validatePushEndpoint };

export const PUSH_COOLDOWN_MS = 15_000;
const PUSH_REQUEST_TIMEOUT_MS = 10_000;
const PUSH_TTL_SEC = 300;
const MAX_SUBSCRIPTIONS = 4_096;
const DEFAULT_VAPID_SUBJECT = 'mailto:noreply@herdr.local';

export interface PushSubscriptionRecord {
  deviceId: string;
  hostId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: string;
  updatedAt: string;
}

interface PersistedPushState {
  version: 1;
  vapid?: VapidKeyPair;
  subscriptions: Record<string, PushSubscriptionRecord>;
}

export interface WebPushServiceOptions {
  enabled: boolean;
  stateFile: string;
  publicUrl: string;
  vapidPublicKey?: string | null;
  vapidPrivateKey?: string | null;
  vapidSubject?: string | null;
  cooldownMs?: number;
  /** Test-only override allowing loopback/HTTP push endpoints; never enable in production. */
  allowPrivateForTest?: boolean;
  /** Test-only transport hook to inspect outbound encrypted push requests directly. */
  sendRequest?: PushRequestSender;
}

export interface AgentAttentionTransition {
  level: 'blocked' | 'done';
  count: number;
  agentName: string | null;
}

/**
 * Determine whether Web Push is enabled for this relay.
 * `null` (auto) enables push in remote mode when `publicUrl` uses HTTPS.
 */
export function resolvePushEnabled(
  mode: RelayMode,
  publicUrl: string,
  pushEnabled: boolean | null | undefined,
): boolean {
  if (typeof pushEnabled === 'boolean') return pushEnabled;
  if (mode !== 'remote') return false;
  try {
    return new URL(publicUrl).protocol === 'https:';
  } catch {
    return false;
  }
}

function resolveVapidSubject(
  configuredSubject: string | null | undefined,
  publicUrl: string,
): string {
  if (isValidVapidSubject(configuredSubject)) return configuredSubject.trim();
  try {
    const parsed = new URL(publicUrl);
    if (parsed.protocol === 'https:' && parsed.hostname) return parsed.origin;
  } catch {
    // Invalid publicUrl falls back to a compliant mailto subject.
  }
  return DEFAULT_VAPID_SUBJECT;
}

/** Detect newly blocked or finished agents between two host status reports. */
export function detectAgentAttentionTransition(
  previous: ServerAgentStatusMessage | null,
  next: ServerAgentStatusMessage | null,
): AgentAttentionTransition | null {
  if (!previous || !next) return null;
  const before = new Map<string, string | null>();
  for (const agent of previous.agents) {
    if (agent.paneId) before.set(agent.paneId, agent.status);
  }

  let doneCandidate: AgentAttentionTransition | null = null;
  for (const agent of next.agents) {
    if (agent.status !== 'blocked' && agent.status !== 'done') continue;
    if (agent.paneId && before.get(agent.paneId) === agent.status) continue;
    const agentName = agent.agent || agent.title || null;
    if (agent.status === 'blocked') {
      return {
        level: 'blocked',
        count: Math.max(1, next.counts.blocked ?? 0),
        agentName,
      };
    }
    if (!doneCandidate) {
      doneCandidate = {
        level: 'done',
        count: Math.max(1, next.counts.done ?? 0),
        agentName,
      };
    }
  }

  // The host caps the agent list; a count rise beyond the list cap is still a transition.
  const prevBlocked = previous.counts.blocked ?? 0;
  const nextBlocked = next.counts.blocked ?? 0;
  if (nextBlocked > prevBlocked) {
    return { level: 'blocked', count: nextBlocked, agentName: null };
  }
  const prevDone = previous.counts.done ?? 0;
  const nextDone = next.counts.done ?? 0;
  if (!doneCandidate && nextDone > prevDone) {
    return { level: 'done', count: nextDone, agentName: null };
  }
  return doneCandidate;
}

function formatPushBody(transition: AgentAttentionTransition): string {
  if (transition.level === 'blocked') {
    if (transition.count === 1 && transition.agentName) {
      return `${transition.agentName} is waiting for input`;
    }
    return transition.count === 1
      ? '1 agent waiting for input'
      : `${transition.count} agents waiting for input`;
  }
  if (transition.count === 1 && transition.agentName) {
    return `${transition.agentName} finished`;
  }
  return transition.count === 1 ? '1 agent finished' : `${transition.count} agents finished`;
}

export class WebPushService {
  readonly enabled: boolean;
  readonly stateFile: string;
  readonly vapidSubject: string;
  private readonly cooldownMs: number;
  private readonly allowPrivateForTest: boolean;
  private readonly sendRequest: PushRequestSender;
  private readonly vapidKeys: VapidKeyPair | null;
  private readonly persistedVapid: VapidKeyPair | undefined;
  private readonly subscriptions = new Map<string, PushSubscriptionRecord>();
  private readonly lastPushAtByHost = new Map<string, number>();

  constructor(options: WebPushServiceOptions) {
    this.stateFile = options.stateFile;
    this.vapidSubject = resolveVapidSubject(options.vapidSubject, options.publicUrl);
    this.cooldownMs = options.cooldownMs ?? PUSH_COOLDOWN_MS;
    this.allowPrivateForTest = Boolean(options.allowPrivateForTest);
    this.sendRequest =
      options.sendRequest ?? ((request) => sendHttpPushRequest(request, this.allowPrivateForTest));

    const loaded = readJson<PersistedPushState>(this.stateFile, {
      version: 1,
      subscriptions: {},
    });
    this.loadSubscriptions(loaded.subscriptions);

    if (!options.enabled) {
      this.enabled = false;
      this.vapidKeys = null;
      this.persistedVapid = loaded.vapid;
      return;
    }

    const configuredPair =
      options.vapidPublicKey || options.vapidPrivateKey
        ? validateVapidKeyPair(options.vapidPublicKey, options.vapidPrivateKey)
        : null;

    if (options.vapidPublicKey || options.vapidPrivateKey) {
      if (!configuredPair) {
        process.stderr.write(
          'herdr-remote-relay: invalid VAPID keypair configured; web push disabled\n',
        );
        this.enabled = false;
        this.vapidKeys = null;
        this.persistedVapid = loaded.vapid;
        return;
      }
      this.enabled = true;
      this.vapidKeys = configuredPair;
      this.persistedVapid = loaded.vapid;
      return;
    }

    const storedPair = loaded.vapid
      ? validateVapidKeyPair(loaded.vapid.publicKey, loaded.vapid.privateKey)
      : null;
    if (storedPair) {
      this.enabled = true;
      this.vapidKeys = storedPair;
      this.persistedVapid = storedPair;
      return;
    }

    const generated = generateVapidKeyPair();
    this.enabled = true;
    this.vapidKeys = generated;
    this.persistedVapid = generated;
    this.save();
  }

  get publicKey(): string | null {
    return this.enabled && this.vapidKeys ? this.vapidKeys.publicKey : null;
  }

  private loadSubscriptions(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    for (const entry of Object.values(raw as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Partial<PushSubscriptionRecord>;
      if (
        typeof record.deviceId !== 'string' ||
        !record.deviceId ||
        typeof record.hostId !== 'string' ||
        !record.hostId ||
        typeof record.endpoint !== 'string' ||
        typeof record.p256dh !== 'string' ||
        typeof record.auth !== 'string'
      ) {
        continue;
      }
      const endpointCheck = validatePushEndpoint(record.endpoint, {
        allowPrivateForTest: this.allowPrivateForTest,
      });
      const keysCheck = validateSubscriptionKeys(record.p256dh, record.auth);
      if (!endpointCheck.ok || !keysCheck) continue;
      this.subscriptions.set(record.deviceId, {
        deviceId: record.deviceId,
        hostId: record.hostId,
        endpoint: endpointCheck.url.href,
        p256dh: keysCheck.p256dh,
        auth: keysCheck.auth,
        createdAt:
          typeof record.createdAt === 'string' ? record.createdAt : new Date().toISOString(),
        updatedAt:
          typeof record.updatedAt === 'string' ? record.updatedAt : new Date().toISOString(),
      });
    }
  }

  private save(): void {
    const subscriptions: Record<string, PushSubscriptionRecord> = {};
    for (const [deviceId, record] of this.subscriptions.entries()) {
      subscriptions[deviceId] = record;
    }
    const payload: PersistedPushState = {
      version: 1,
      ...(this.persistedVapid ? { vapid: this.persistedVapid } : {}),
      subscriptions,
    };
    writeJsonAtomic(this.stateFile, payload);
  }

  subscribe({
    deviceId,
    hostId,
    endpoint,
    keys,
  }: {
    deviceId: string;
    hostId: string;
    endpoint: unknown;
    keys: { p256dh?: unknown; auth?: unknown } | undefined;
  }): { ok: true } | { ok: false; reason: string } {
    const endpointCheck = validatePushEndpoint(endpoint, {
      allowPrivateForTest: this.allowPrivateForTest,
    });
    if (!endpointCheck.ok) return endpointCheck;
    const keysCheck = validateSubscriptionKeys(keys?.p256dh, keys?.auth);
    if (!keysCheck) return { ok: false, reason: 'invalid subscription encryption keys' };

    if (!this.subscriptions.has(deviceId) && this.subscriptions.size >= MAX_SUBSCRIPTIONS) {
      const oldest = this.subscriptions.keys().next().value;
      if (oldest !== undefined) this.subscriptions.delete(oldest);
    }

    const nowIso = new Date().toISOString();
    const existing = this.subscriptions.get(deviceId);
    this.subscriptions.set(deviceId, {
      deviceId,
      hostId,
      endpoint: endpointCheck.url.href,
      p256dh: keysCheck.p256dh,
      auth: keysCheck.auth,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    });
    this.save();
    return { ok: true };
  }

  unsubscribe(deviceId: string): boolean {
    if (!deviceId || !this.subscriptions.has(deviceId)) return false;
    this.subscriptions.delete(deviceId);
    this.save();
    return true;
  }

  pruneOrphanedDevices(hasDevice: (deviceId: string) => boolean): number {
    let removed = 0;
    for (const deviceId of [...this.subscriptions.keys()]) {
      if (!hasDevice(deviceId)) {
        this.subscriptions.delete(deviceId);
        removed += 1;
      }
    }
    if (removed > 0) this.save();
    return removed;
  }

  getHostSubscriptions(hostId: string): PushSubscriptionRecord[] {
    const matches: PushSubscriptionRecord[] = [];
    for (const record of this.subscriptions.values()) {
      if (record.hostId === hostId) matches.push(record);
    }
    return matches;
  }

  async notifyAgentStatus(
    host: Pick<RelayHost, 'id' | 'hostname'>,
    previous: ServerAgentStatusMessage | null,
    next: ServerAgentStatusMessage,
    now = Date.now(),
  ): Promise<{ attempted: number; sent: number; removed: number }> {
    if (!this.enabled || !this.vapidKeys) return { attempted: 0, sent: 0, removed: 0 };
    const transition = detectAgentAttentionTransition(previous, next);
    if (!transition) return { attempted: 0, sent: 0, removed: 0 };

    const targets = this.getHostSubscriptions(host.id);
    if (targets.length === 0) return { attempted: 0, sent: 0, removed: 0 };

    const lastSentAt = this.lastPushAtByHost.get(host.id) ?? Number.NEGATIVE_INFINITY;
    if (now - lastSentAt < this.cooldownMs) return { attempted: 0, sent: 0, removed: 0 };
    this.lastPushAtByHost.set(host.id, now);

    const payloadJson = JSON.stringify({
      title: host.hostname ? `Herdr Remote · ${host.hostname}` : 'Herdr Remote',
      body: formatPushBody(transition),
      tag: `herdr-agents-${host.id}`,
      url: '/',
      hostId: host.id,
    });

    const vapidKeys = this.vapidKeys;
    let sent = 0;
    let removed = 0;

    await Promise.all(
      targets.map(async (sub) => {
        try {
          const audience = new URL(sub.endpoint).origin;
          const body = encryptWebPushPayload({
            plaintext: payloadJson,
            p256dh: sub.p256dh,
            auth: sub.auth,
          });
          const authorization = createVapidAuthHeader({
            audience,
            subject: this.vapidSubject,
            keyPair: vapidKeys,
          });
          const response = await this.sendRequest({
            endpoint: sub.endpoint,
            body,
            timeoutMs: PUSH_REQUEST_TIMEOUT_MS,
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Encoding': 'aes128gcm',
              TTL: String(PUSH_TTL_SEC),
              Urgency: 'high',
              Authorization: authorization,
            },
          });
          if (response.statusCode === 404 || response.statusCode === 410) {
            if (this.unsubscribe(sub.deviceId)) removed += 1;
          } else if (response.statusCode >= 200 && response.statusCode < 300) {
            sent += 1;
          }
        } catch {
          // Network or push-service errors are non-fatal; never disrupt host broadcasts.
        }
      }),
    );

    return { attempted: targets.length, sent, removed };
  }

  close(): void {
    this.lastPushAtByHost.clear();
  }
}

export function pushStatePath(authStateFile: string): string {
  return path.join(path.dirname(authStateFile), 'relay-push.json');
}

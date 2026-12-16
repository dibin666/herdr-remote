// Workstation-side agent notification dispatcher: detects genuine transitions
// into `blocked` or `done`, enforces per-event cooldowns, and delivers alerts
// to configured webhook providers and an optional shell-free command hook.

import { spawn } from 'node:child_process';
import os from 'node:os';
import type { AgentStatus, AgentStatusEntry } from 'herdr-remote-relay/protocol';
import type { AgentSummary } from '../agent-status.js';
import {
  NOTIFICATION_EVENTS,
  type NotificationEvent,
  type NotificationsConfig,
  type WebhookTarget,
  hasActiveNotifications,
  validateNotificationsConfig,
} from '../notifications-config.js';
import {
  type NotificationPayload,
  buildWebhookRequest,
  formatNotificationMessage,
  sanitizeSingleLine,
  splitCommandLine,
} from './agent-webhook-format.js';

const WEBHOOK_TIMEOUT_MS = 10_000;
const COMMAND_TIMEOUT_MS = 10_000;

export interface DeliveryResult {
  targetId: string;
  targetName: string;
  ok: boolean;
  status?: number;
  error?: string;
}

export interface AgentWebhookDispatcherOptions {
  config: NotificationsConfig | undefined;
  hostId: string;
  hostname?: string;
  getClientCount?: () => number;
  now?: () => number;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  log?: (line: string) => void;
}

async function deliverWebhook(
  target: WebhookTarget,
  payload: NotificationPayload,
  fetchFn: typeof fetch,
  timeoutMs: number,
  log: (line: string) => void,
): Promise<DeliveryResult> {
  const request = buildWebhookRequest(target, payload);
  try {
    const response = await fetchFn(request.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Drain/cancel body so keep-alive connections are not leaked.
    await response.body?.cancel().catch(() => {
      // Ignoring body cancel failure keeps notification cleanup non-fatal.
    });
    if (!response.ok) {
      const error = `HTTP ${response.status}`;
      log(`herdr-remote: notification "${target.name}" failed: ${error}\n`);
      return {
        targetId: target.id,
        targetName: target.name,
        ok: false,
        status: response.status,
        error,
      };
    }
    return { targetId: target.id, targetName: target.name, ok: true, status: response.status };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`herdr-remote: notification "${target.name}" failed: ${message}\n`);
    return { targetId: target.id, targetName: target.name, ok: false, error: message };
  }
}

function deliverCommand(
  command: string,
  payload: NotificationPayload,
  timeoutMs: number,
  log: (line: string) => void,
): Promise<DeliveryResult> {
  const parts = splitCommandLine(command);
  if (parts.length === 0) {
    return Promise.resolve({
      targetId: 'command',
      targetName: 'command',
      ok: false,
      error: 'empty command',
    });
  }
  const [executable, ...args] = parts;
  const primary = payload.agents[0];
  const count = payload.counts[payload.event] || payload.agents.length;

  // Pass untrusted agent metadata strictly via sanitized environment variables,
  // never interpolated into a shell command line.
  const hookEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HERDR_AGENT_EVENT: payload.event,
    HERDR_AGENT_NAME: sanitizeSingleLine(primary?.agent || ''),
    HERDR_AGENT_TITLE: sanitizeSingleLine(primary?.title || ''),
    HERDR_AGENT_COUNT: String(count),
    HERDR_HOST_NAME: sanitizeSingleLine(payload.hostname),
    HERDR_AGENT_WORKSPACE: sanitizeSingleLine(primary?.workspaceId || ''),
  };

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: DeliveryResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!result.ok && result.error) {
        log(`herdr-remote: notification command failed: ${result.error}\n`);
      }
      resolve(result);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, args, {
        shell: false,
        env: hookEnv,
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      finish({ targetId: 'command', targetName: 'command', ok: false, error });
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Child may already be gone when the timeout fires.
      }
      finish({
        targetId: 'command',
        targetName: 'command',
        ok: false,
        error: `timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);
    timer.unref?.();

    child.once('error', (err) => {
      finish({ targetId: 'command', targetName: 'command', ok: false, error: err.message });
    });
    child.once('close', (code, signal) => {
      if (code === 0) {
        finish({ targetId: 'command', targetName: 'command', ok: true });
      } else {
        const detail = signal ? `signal ${signal}` : `exit code ${code ?? 'unknown'}`;
        finish({ targetId: 'command', targetName: 'command', ok: false, error: detail });
      }
    });
  });
}

async function dispatchToTargets(
  config: NotificationsConfig,
  payload: NotificationPayload,
  fetchFn: typeof fetch,
  webhookTimeoutMs: number,
  commandTimeoutMs: number,
  log: (line: string) => void,
): Promise<DeliveryResult[]> {
  const tasks: Promise<DeliveryResult>[] = [];
  for (const target of config.webhooks) {
    if (!target.enabled) continue;
    tasks.push(deliverWebhook(target, payload, fetchFn, webhookTimeoutMs, log));
  }
  if (config.command) {
    tasks.push(deliverCommand(config.command, payload, commandTimeoutMs, log));
  }
  if (tasks.length === 0) return [];
  return Promise.all(tasks);
}

/**
 * Watches agent summaries from AgentWatch and delivers notifications on genuine
 * transitions into `blocked` or `done`, silencing the initial snapshot and
 * respecting per-event cooldowns.
 */
export class AgentWebhookDispatcher {
  private readonly config: NotificationsConfig;
  private readonly hostId: string;
  private readonly hostname: string;
  private readonly getClientCount: () => number;
  private readonly now: () => number;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly log: (line: string) => void;
  private initialized = false;
  private previousStatuses = new Map<string, AgentStatus>();
  private lastDispatchedAt = new Map<NotificationEvent, number>();

  constructor(options: AgentWebhookDispatcherOptions) {
    this.config = validateNotificationsConfig(options.config);
    this.hostId = options.hostId;
    this.hostname = options.hostname || os.hostname();
    this.getClientCount = options.getClientCount || (() => 0);
    this.now = options.now || Date.now;
    this.fetchFn = options.fetchFn || globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
    this.log = options.log || ((line) => process.stderr.write(line));
  }

  get active(): boolean {
    return hasActiveNotifications(this.config);
  }

  async handleSummary(summary: AgentSummary): Promise<DeliveryResult[]> {
    const nextStatuses = new Map<string, AgentStatus>();
    for (const agent of summary.agents) {
      if (agent.paneId) nextStatuses.set(agent.paneId, agent.status);
    }

    // Record the startup snapshot as baseline without spamming pre-existing states.
    if (!this.initialized) {
      this.previousStatuses = nextStatuses;
      this.initialized = true;
      return [];
    }

    const transitions: Record<NotificationEvent, (AgentStatusEntry & { status: AgentStatus })[]> = {
      blocked: [],
      done: [],
    };
    for (const agent of summary.agents) {
      if (!agent.paneId) continue;
      if (agent.status !== 'blocked' && agent.status !== 'done') continue;
      const previous = this.previousStatuses.get(agent.paneId);
      if (previous !== agent.status) {
        transitions[agent.status].push(agent);
      }
    }

    // Always advance baseline even when suppressed so disconnecting later does
    // not replay transitions that happened while a browser was actively watching.
    this.previousStatuses = nextStatuses;

    if (!this.active) return [];
    if (this.config.onlyWhenNoClient && this.getClientCount() > 0) return [];

    const results: DeliveryResult[] = [];
    for (const event of NOTIFICATION_EVENTS) {
      if (!this.config.events.includes(event)) continue;
      const matched = transitions[event];
      if (matched.length === 0) continue;

      const currentTime = this.now();
      const previousTime = this.lastDispatchedAt.get(event);
      if (previousTime !== undefined && currentTime - previousTime < this.config.cooldownMs) {
        continue;
      }
      this.lastDispatchedAt.set(event, currentTime);

      const { title, body } = formatNotificationMessage(event, this.hostname, matched);
      const payload: NotificationPayload = {
        event,
        hostId: this.hostId,
        hostname: this.hostname,
        timestamp: new Date(currentTime).toISOString(),
        counts: summary.counts,
        agents: matched,
        title,
        body,
      };
      const delivered = await dispatchToTargets(
        this.config,
        payload,
        this.fetchFn,
        this.timeoutMs,
        this.timeoutMs,
        this.log,
      );
      results.push(...delivered);
    }
    return results;
  }
}

/** Send an immediate test alert to all enabled webhook targets and command hook. */
export async function sendTestNotification(
  rawConfig: NotificationsConfig | undefined,
  options: {
    hostId?: string;
    hostname?: string;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
    log?: (line: string) => void;
  } = {},
): Promise<DeliveryResult[]> {
  const config = validateNotificationsConfig(rawConfig);
  const hostname = sanitizeSingleLine(options.hostname || os.hostname()) || 'workstation';
  const payload: NotificationPayload = {
    event: 'blocked',
    hostId: options.hostId || 'test-host',
    hostname,
    timestamp: new Date().toISOString(),
    counts: { blocked: 1, done: 0, working: 0, idle: 0, unknown: 0 },
    agents: [
      {
        paneId: 'test:1',
        workspaceId: 'default',
        agent: 'herdr-test',
        title: 'Test notification',
        status: 'blocked',
        focused: false,
      },
    ],
    title: `[${hostname}] Herdr Remote test notification`,
    body: 'Notification delivery is working.\nOpen Herdr Remote to manage notification settings.',
  };
  return dispatchToTargets(
    config,
    payload,
    options.fetchFn || globalThis.fetch,
    options.timeoutMs ?? WEBHOOK_TIMEOUT_MS,
    options.timeoutMs ?? COMMAND_TIMEOUT_MS,
    options.log || ((line) => process.stderr.write(line)),
  );
}

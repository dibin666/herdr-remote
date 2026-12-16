// Background agent status polling for saved non-active workstations.
//
// Each non-active profile with a device token is polled via its relay's
// `GET /api/status` endpoint — zero extra WebSockets or PTY sessions. Polling
// pauses while the tab is hidden and silently ignores offline, CORS, or 401
// responses so an unreachable workstation never disrupts the active terminal.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AdminStatusResponse, HostAgentStatusSummary } from '@protocol/http';
import type { AgentStatus } from '@protocol/messages';
import { relayEndpoint } from '@/features/admin/relayApi';
import type { ConnectionProfile } from './connectionProfiles';

/** How often non-active workstations are polled while the tab is visible. */
export const MULTI_HOST_AGENT_POLL_MS = 20_000;

/** Avoid re-polling on menu open when a fresh poll just ran. */
const MULTI_HOST_REFRESH_COOLDOWN_MS = 5_000;

/** Cap a hung background request so an offline LAN relay does not stall polling. */
const MULTI_HOST_FETCH_TIMEOUT_MS = 5_000;

const AGENT_STATUS_KEYS: readonly AgentStatus[] = ['blocked', 'done', 'working', 'idle', 'unknown'];

function sanitizeSummary(raw: unknown): HostAgentStatusSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as { counts?: unknown; total?: unknown };
  const counts: Partial<Record<AgentStatus, number>> = {};
  if (source.counts && typeof source.counts === 'object') {
    for (const key of AGENT_STATUS_KEYS) {
      const value = (source.counts as Record<string, unknown>)[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        counts[key] = Math.min(9999, Math.trunc(value));
      }
    }
  }
  const total =
    typeof source.total === 'number' && Number.isFinite(source.total) && source.total >= 0
      ? Math.min(9999, Math.trunc(source.total))
      : 0;
  return { counts, total };
}

function sameSummary(
  a: HostAgentStatusSummary | undefined,
  b: HostAgentStatusSummary | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.total !== b.total) return false;
  for (const key of AGENT_STATUS_KEYS) {
    if ((a.counts[key] ?? 0) !== (b.counts[key] ?? 0)) return false;
  }
  return true;
}

function sameSummaryMap(
  a: Record<string, HostAgentStatusSummary>,
  b: Record<string, HostAgentStatusSummary>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => sameSummary(a[key], b[key]));
}

async function fetchProfileAgentStatus(
  profile: ConnectionProfile,
  parentSignal: AbortSignal,
): Promise<HostAgentStatusSummary | null> {
  if (parentSignal.aborted) return null;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  parentSignal.addEventListener('abort', onParentAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(), MULTI_HOST_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(relayEndpoint(profile.wsUrl, '/api/status'), {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${profile.token}`,
      },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const data = (await response.json()) as Partial<AdminStatusResponse> | null;
    const hosts = Array.isArray(data?.hosts) ? data.hosts : [];
    const host =
      (profile.hostId ? hosts.find((candidate) => candidate.id === profile.hostId) : undefined) ??
      hosts[0];
    if (!host || host.status === 'offline') return null;
    return sanitizeSummary(host.agentStatus);
  } catch {
    // Background host may be offline, unreachable, revoked (401), or blocked by CORS; ignore.
    return null;
  } finally {
    clearTimeout(timeout);
    parentSignal.removeEventListener('abort', onParentAbort);
  }
}

export interface MultiHostAgentsState {
  /** Latest sanitized agent summaries for non-active profiles, keyed by profile ID. */
  byProfileId: Record<string, HostAgentStatusSummary>;
  /** Total blocked agents across all background (non-active) workstations. */
  backgroundBlockedCount: number;
  /** Trigger an immediate refresh when the user opens the switcher menu. */
  refresh: () => void;
}

export function useMultiHostAgents(
  profiles: ConnectionProfile[],
  activeProfileId: string,
  pollIntervalMs = MULTI_HOST_AGENT_POLL_MS,
): MultiHostAgentsState {
  const tokenProfileCount = profiles.filter((profile) => Boolean(profile.token)).length;
  const targets = useMemo(
    () =>
      tokenProfileCount > 1
        ? profiles.filter((profile) => profile.id !== activeProfileId && Boolean(profile.token))
        : [],
    [profiles, activeProfileId, tokenProfileCount],
  );
  // Key only on fields that change what gets polled so renaming a profile does not re-poll.
  const targetsKey = targets
    .map((profile) => `${profile.id}\0${profile.wsUrl}\0${profile.token}\0${profile.hostId ?? ''}`)
    .join('\n');

  const targetsRef = useRef(targets);
  targetsRef.current = targets;

  const [byProfileId, setByProfileId] = useState<Record<string, HostAgentStatusSummary>>({});
  const pollRef = useRef<(() => void) | null>(null);
  const lastPollAtRef = useRef(0);

  useEffect(() => {
    if (!targetsKey) {
      pollRef.current = null;
      lastPollAtRef.current = 0;
      setByProfileId((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }

    let disposed = false;
    let activeController: AbortController | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;

    const runPoll = async () => {
      if (disposed) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      lastPollAtRef.current = Date.now();
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      const snapshot = targetsRef.current;
      const entries = await Promise.all(
        snapshot.map(
          async (profile) =>
            [profile.id, await fetchProfileAgentStatus(profile, controller.signal)] as const,
        ),
      );
      if (disposed || controller.signal.aborted) return;
      const next: Record<string, HostAgentStatusSummary> = {};
      for (const [id, summary] of entries) {
        if (summary) next[id] = summary;
      }
      setByProfileId((prev) => (sameSummaryMap(prev, next) ? prev : next));
    };

    const stopPolling = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      activeController?.abort();
      activeController = null;
    };

    const startPolling = () => {
      if (timer !== null) return;
      void runPoll();
      timer = setInterval(() => {
        void runPoll();
      }, pollIntervalMs);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') stopPolling();
      else startPolling();
    };

    pollRef.current = () => {
      void runPoll();
    };

    // Drop any stale entry for a profile that just became active or was removed.
    const activeTargetIds = new Set(targetsRef.current.map((profile) => profile.id));
    setByProfileId((prev) => {
      const pruned: Record<string, HostAgentStatusSummary> = {};
      for (const [id, summary] of Object.entries(prev)) {
        if (activeTargetIds.has(id)) pruned[id] = summary;
      }
      return sameSummaryMap(prev, pruned) ? prev : pruned;
    });

    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      startPolling();
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      disposed = true;
      pollRef.current = null;
      stopPolling();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [targetsKey, pollIntervalMs]);

  const refresh = useCallback(() => {
    if (Date.now() - lastPollAtRef.current < MULTI_HOST_REFRESH_COOLDOWN_MS) return;
    pollRef.current?.();
  }, []);

  const backgroundBlockedCount = useMemo(
    () =>
      Object.values(byProfileId).reduce((sum, summary) => sum + (summary.counts.blocked ?? 0), 0),
    [byProfileId],
  );

  return { byProfileId, backgroundBlockedCount, refresh };
}

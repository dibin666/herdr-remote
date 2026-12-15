import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { encodeP2pStreamJson } from '@protocol/p2p';
import { TerminalProvider, useConnection } from '@/context/TerminalContext';
import { saveSettings } from '@/features/settings/storage';
import { ClientsTable } from '@/features/admin/ClientsTable';
import { MobileControlSheet } from '@/features/mobile/MobileControlSheet';
import { MobileStatusBar } from '@/features/mobile/MobileStatusBar';
import type { MockWebSocket } from '@/test/setup';
import { SessionStatusLine } from './SessionStatusLine';

const TEST_CERT_HASH = btoa('0123456789abcdef0123456789abcdef');

function ConnectOnMount() {
  const { connect } = useConnection();
  useEffect(() => {
    connect();
  }, [connect]);
  return null;
}

function latestSocket(): MockWebSocket {
  const list = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
    .__webSocketInstances;
  return list[list.length - 1];
}

class UiFakeWebTransport {
  public static instances: UiFakeWebTransport[] = [];
  public readonly ready: Promise<void>;
  public readonly closed: Promise<void>;
  private resolveReady!: () => void;
  private resolveClosed!: () => void;
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  private closedFlag = false;

  constructor(public readonly url: string) {
    this.ready = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
    this.closed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });
    UiFakeWebTransport.instances.push(this);
  }

  public succeed(): void {
    this.resolveReady();
  }

  public async createBidirectionalStream(): Promise<{
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
  }> {
    return {
      readable: new ReadableStream<Uint8Array>({
        start: (c) => {
          this.controller = c;
        },
      }),
      writable: new WritableStream<Uint8Array>({ write() {} }),
    };
  }

  public push(packet: Uint8Array): void {
    this.controller?.enqueue(packet);
  }

  public close(): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    try {
      this.controller?.close();
    } catch {
      // Already closed.
    }
    this.resolveClosed();
  }
}

describe('transport mode display across WebUI', () => {
  let origWt: unknown;

  beforeEach(() => {
    localStorage.clear();
    const list = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
      .__webSocketInstances;
    list.length = 0;
    UiFakeWebTransport.instances = [];
    origWt = (globalThis as { WebTransport?: unknown }).WebTransport;
  });

  afterEach(() => {
    if (origWt === undefined) {
      delete (globalThis as { WebTransport?: unknown }).WebTransport;
    } else {
      (globalThis as { WebTransport?: unknown }).WebTransport = origWt;
    }
  });

  it('shows 直连中… -> QUIC 直连 -> 中转 (with retry) -> 本地直连 in desktop SessionStatusLine', async () => {
    (globalThis as { WebTransport?: unknown }).WebTransport = UiFakeWebTransport;
    saveSettings({ language: 'zh', token: 'tok-1', wsUrl: '/ws/client' });
    render(
      <TerminalProvider>
        <ConnectOnMount />
        <SessionStatusLine />
      </TerminalProvider>,
    );

    const ws = latestSocket();
    await act(async () => {
      ws.simulateOpen();
      ws.simulateMessage(
        JSON.stringify({
          type: 'ready',
          role: 'controller',
          hostId: 'workstation',
          clientId: 'client-1',
          relayMode: 'remote',
          p2p: {
            enabled: true,
            sessionId: 'p2p_ui_1234',
            token: 'tok_ui_0123456789abcdef',
            certHash: TEST_CERT_HASH,
            endpoints: [
              { url: 'https://[2001:db8::1]:48787/herdr', scope: 'ipv6', ipVersion: 'ipv6' },
            ],
            connectTimeoutMs: 2500,
          },
        }),
      );
    });

    expect(screen.getByTestId('transport-mode-badge').textContent).toBe('直连中…');

    // WebTransport connects -> shows QUIC 直连 with QUIC · IPv6 metadata.
    const wt = UiFakeWebTransport.instances[0];
    await act(async () => {
      wt.succeed();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      wt.push(encodeP2pStreamJson({ type: 'p2p_ready', sessionId: 'p2p_ui_1234' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const directBadge = screen.getByTestId('transport-mode-badge');
    expect(directBadge.getAttribute('data-transport-mode')).toBe('direct');
    expect(directBadge.textContent).toBe('QUIC 直连');
    expect(directBadge.getAttribute('title')).toContain('QUIC · IPv6');

    // Direct stream drops -> falls back to 中转 and clicking sends p2p_retry.
    await act(async () => {
      wt.close();
      await Promise.resolve();
      await Promise.resolve();
    });
    const relayBadge = screen.getByTestId('transport-mode-badge');
    expect(relayBadge.getAttribute('data-transport-mode')).toBe('relay');
    expect(relayBadge.textContent).toBe('中转');
    expect(relayBadge.tagName).toBe('BUTTON');

    await act(async () => {
      fireEvent.click(relayBadge);
    });
    const sent = ws.sent
      .filter((x): x is string => typeof x === 'string')
      .map((s) => JSON.parse(s) as { type: string });
    expect(sent.some((m) => m.type === 'p2p_retry')).toBe(true);

    // Local relay displays 本地直连
    await act(async () => {
      ws.simulateMessage(
        JSON.stringify({
          type: 'ready',
          role: 'controller',
          hostId: 'workstation',
          clientId: 'client-1',
          relayMode: 'local',
        }),
      );
    });
    expect(screen.getByTestId('transport-mode-badge').textContent).toBe('本地直连');
  });

  it('shows compact transport indicator in MobileStatusBar and detailed link in MobileControlSheet', () => {
    delete (globalThis as { WebTransport?: unknown }).WebTransport;
    saveSettings({ language: 'en', token: 'tok-2', wsUrl: '/ws/client' });
    render(
      <TerminalProvider>
        <ConnectOnMount />
        <MobileStatusBar onAddProfile={() => {}} onOpenMenu={() => {}} menuOpen={false} />
        <MobileControlSheet
          onClose={() => {}}
          onOpenSettings={() => {}}
          onOpenPaste={() => {}}
          onOpenFiles={() => {}}
        />
      </TerminalProvider>,
    );

    const ws = latestSocket();
    act(() => {
      ws.simulateOpen();
      ws.simulateMessage(
        JSON.stringify({
          type: 'ready',
          role: 'controller',
          hostId: 'macbook',
          clientId: 'client-2',
          relayMode: 'remote',
        }),
      );
    });

    const badges = screen.getAllByTestId('transport-mode-badge');
    expect(badges.every((el) => el.textContent === 'Relay')).toBe(true);
    expect(badges[0].getAttribute('title')).toContain('WebTransport');

    fireEvent.click(screen.getByText('Connection details'));
    expect(screen.getByText('Link')).toBeInTheDocument();
  });

  it('renders Direct and Relay transport badges in Admin ClientsTable', () => {
    saveSettings({ language: 'zh' });
    render(
      <TerminalProvider>
        <ClientsTable
          clients={[
            {
              id: 'c-direct',
              role: 'controller',
              connectedAt: new Date().toISOString(),
              transportMode: 'direct',
              p2pProtocol: 'quic',
              p2pIpVersion: 'ipv6',
              p2pEndpointScope: 'ipv6',
            },
            {
              id: 'c-relay',
              role: 'controller',
              connectedAt: new Date().toISOString(),
              transportMode: 'relay',
              p2pFallbackReason: 'timeout',
            },
          ]}
        />
      </TerminalProvider>,
    );

    expect(screen.getByText('连接方式')).toBeInTheDocument();
    expect(screen.getByText('直连')).toBeInTheDocument();
    expect(screen.getByText('中转')).toBeInTheDocument();
  });
});

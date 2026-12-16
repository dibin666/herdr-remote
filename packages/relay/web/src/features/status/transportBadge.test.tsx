import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { encodeP2pJson } from '@protocol/p2p';
import { TerminalProvider, useConnection } from '@/context/TerminalContext';
import { saveSettings } from '@/features/settings/storage';
import { ClientsTable } from '@/features/admin/ClientsTable';
import { HostsTable } from '@/features/admin/HostsTable';
import { MobileControlSheet } from '@/features/mobile/MobileControlSheet';
import { MobileStatusBar } from '@/features/mobile/MobileStatusBar';
import { MockRTCPeerConnection, type MockWebSocket } from '@/test/setup';
import { SessionStatusLine } from './SessionStatusLine';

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

function latestRtc(): MockRTCPeerConnection {
  const list = (globalThis as unknown as { __rtcPeerConnectionInstances: MockRTCPeerConnection[] })
    .__rtcPeerConnectionInstances;
  return list[list.length - 1];
}

describe('transport mode display across WebUI', () => {
  let origRtc: unknown;

  beforeEach(() => {
    localStorage.clear();
    const list = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
      .__webSocketInstances;
    list.length = 0;
    origRtc = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = MockRTCPeerConnection;
  });

  afterEach(() => {
    if (origRtc === undefined) {
      delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
    } else {
      (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = origRtc;
    }
  });

  it('shows 直连中… -> P2P 直连 (with UDP · IPv6 · host) -> 中转 (with retry) -> 本地直连 in SessionStatusLine', async () => {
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
            attemptId: 'att_ui_1',
            token: 'tok_ui_0123456789abcdef',
            iceServers: [{ urls: 'stun:stun.example.com:3478' }],
            strategy: 'standard',
            hostNatType: 'port_restricted',
            relayFirst: true,
          },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const negotiatingBadge = screen.getByTestId('transport-mode-badge');
    expect(negotiatingBadge.getAttribute('data-transport-mode')).toBe('negotiating');
    expect(negotiatingBadge.textContent).toBe('直连中…');

    // WebRTC DataChannel opens and completes cutover -> shows P2P 直连 with UDP · IPv6 · host metadata.
    const pc = latestRtc();
    pc.setStats([
      { id: 't1', type: 'transport', selectedCandidatePairId: 'cp1' },
      {
        id: 'cp1',
        type: 'candidate-pair',
        state: 'succeeded',
        nominated: true,
        localCandidateId: 'lc1',
        remoteCandidateId: 'rc1',
        currentRoundTripTime: 0.011,
      },
      {
        id: 'lc1',
        type: 'local-candidate',
        protocol: 'udp',
        candidateType: 'host',
        address: '2001:db8::1',
      },
      {
        id: 'rc1',
        type: 'remote-candidate',
        protocol: 'udp',
        candidateType: 'host',
        address: '2001:db8::2',
      },
    ]);

    await act(async () => {
      pc.dataChannel!.simulateOpen();
      pc.dataChannel!.simulateMessage(
        encodeP2pJson({ type: 'p2p_ready', sessionId: 'p2p_ui_1234', attemptId: 'att_ui_1' }),
      );
      ws.simulateMessage(
        JSON.stringify({ type: 'p2p_cutover', sessionId: 'p2p_ui_1234', attemptId: 'att_ui_1' }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const directBadge = screen.getByTestId('transport-mode-badge');
    expect(directBadge.getAttribute('data-transport-mode')).toBe('direct');
    expect(directBadge.textContent).toBe('P2P 直连');
    expect(directBadge.getAttribute('title')).toContain('WebRTC');
    expect(directBadge.getAttribute('title')).toContain('UDP · IPv6 · host');
    expect(directBadge.getAttribute('title')).toContain('端口受限 NAT');

    // DataChannel drops -> falls back to 中转 and clicking sends p2p_retry.
    await act(async () => {
      pc.dataChannel!.simulateClose();
      await Promise.resolve();
    });
    const relayBadge = screen.getByTestId('transport-mode-badge');
    expect(relayBadge.getAttribute('data-transport-mode')).toBe('relay');
    expect(relayBadge.textContent).toBe('中转');
    expect(relayBadge.tagName).toBe('BUTTON');

    // Relay state reporting both host and browser NAT displays both in tooltip/meta.
    await act(async () => {
      ws.simulateMessage(
        JSON.stringify({
          type: 'p2p_state',
          mode: 'relay',
          fallbackReason: 'timeout',
          hostNatType: 'port_restricted',
          browserNatType: 'symmetric_sequential',
        }),
      );
    });
    const natBadge = screen.getByTestId('transport-mode-badge');
    expect(natBadge.getAttribute('title')).toContain('端口受限 NAT');
    expect(natBadge.getAttribute('title')).toContain('客户端 NAT：顺序对称 NAT');

    await act(async () => {
      fireEvent.click(relayBadge);
    });
    const sent = ws.sent
      .filter((x): x is string => typeof x === 'string')
      .map((s) => JSON.parse(s) as { type: string });
    expect(sent.some((m) => m.type === 'p2p_retry')).toBe(true);

    // Local relay displays 本地直连.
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

  it('shows compact transport indicator in MobileStatusBar and detailed WebRTC fallback in MobileControlSheet', () => {
    delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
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
    expect(badges[0].getAttribute('title')).toContain('WebRTC');

    fireEvent.click(screen.getByText('Connection details'));
    expect(screen.getByText('Link')).toBeInTheDocument();
    expect(screen.getByText(/Browser does not support WebRTC/)).toBeInTheDocument();
  });

  it('shows dual_random_symmetric and webrtc_blocked reasons clearly in Admin ClientsTable and host NAT in HostsTable', () => {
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
              p2pProtocol: 'udp',
              p2pIpFamily: 'ipv4',
              p2pScope: 'stun',
              p2pCandidateType: 'srflx',
              p2pHostNatType: 'full_cone',
              p2pRttMs: 19,
            },
            {
              id: 'c-blocked',
              role: 'controller',
              connectedAt: new Date().toISOString(),
              transportMode: 'relay',
              p2pFallbackReason: 'webrtc_blocked',
              p2pFatal: true,
            },
            {
              id: 'c-sym',
              role: 'viewer',
              connectedAt: new Date().toISOString(),
              transportMode: 'relay',
              p2pFallbackReason: 'dual_random_symmetric',
              p2pHostNatType: 'symmetric_random',
              p2pFatal: true,
            },
          ]}
        />
        <HostsTable
          hosts={[
            {
              id: 'host-nat',
              hostname: 'devbox',
              platform: 'linux',
              status: 'online',
              connectedAt: new Date().toISOString(),
              activePtyCount: 1,
              p2pReady: true,
              p2pNatType: 'symmetric_sequential',
            },
          ]}
        />
      </TerminalProvider>,
    );

    expect(screen.getByText('连接方式')).toBeInTheDocument();
    const directCell = screen.getByText('直连').closest('span[title]') as HTMLElement;
    expect(directCell.getAttribute('title')).toContain('UDP · IPv4 · STUN · srflx');
    expect(directCell.getAttribute('title')).toContain('19ms');

    const relayCells = screen
      .getAllByText('中转')
      .map((el) => el.closest('span[title]') as HTMLElement);
    expect(relayCells[0].getAttribute('title')).toContain('隐私扩展');
    expect(relayCells[1].getAttribute('title')).toContain('随机对称 NAT');
    expect(screen.getByText(/顺序对称 NAT/)).toBeInTheDocument();
  });
});

import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { encodeP2pJson } from '@protocol/p2p';
import { TerminalProvider, useConnection } from '@/context/TerminalContext';
import { saveSettings } from '@/features/settings/storage';
import { ClientsTable } from '@/features/admin/ClientsTable';
import { MobileControlSheet } from '@/features/mobile/MobileControlSheet';
import { MobileStatusBar } from '@/features/mobile/MobileStatusBar';
import type { MockWebSocket } from '@/test/setup';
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

class UiFakeDataChannel {
  public readyState: RTCDataChannelState = 'connecting';
  public binaryType: BinaryType = 'arraybuffer';
  public bufferedAmount = 0;
  public onopen: (() => void) | null = null;
  public onmessage: ((ev: { data: unknown }) => void) | null = null;
  public onclose: (() => void) | null = null;
  public onerror: (() => void) | null = null;
  send(): void {}
  close(): void {
    this.readyState = 'closed';
    this.onclose?.();
  }
  open(): void {
    this.readyState = 'open';
    this.onopen?.();
  }
  receive(packets: Uint8Array[]): void {
    for (const packet of packets) {
      this.onmessage?.({ data: new Uint8Array(packet).buffer });
    }
  }
}

class UiFakePeerConnection {
  public static instances: UiFakePeerConnection[] = [];
  public iceConnectionState: RTCIceConnectionState = 'new';
  public connectionState: RTCPeerConnectionState = 'new';
  public onicecandidate: ((ev: { candidate: RTCIceCandidate | null }) => void) | null = null;
  public oniceconnectionstatechange: (() => void) | null = null;
  public onconnectionstatechange: (() => void) | null = null;
  public channels: UiFakeDataChannel[] = [];
  constructor() {
    UiFakePeerConnection.instances.push(this);
  }
  createDataChannel(): RTCDataChannel {
    const dc = new UiFakeDataChannel();
    this.channels.push(dc);
    return dc as unknown as RTCDataChannel;
  }
  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: 'v=0' };
  }
  async setLocalDescription(): Promise<void> {}
  async setRemoteDescription(): Promise<void> {}
  async addIceCandidate(): Promise<void> {}
  async getStats(): Promise<Map<string, Record<string, unknown>>> {
    return new Map([
      ['t', { id: 't', type: 'transport', selectedCandidatePairId: 'p' }],
      ['p', { id: 'p', type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' }],
      [
        'l',
        {
          id: 'l',
          type: 'local-candidate',
          candidateType: 'srflx',
          protocol: 'udp',
          address: '2001:db8::1',
        },
      ],
      [
        'r',
        {
          id: 'r',
          type: 'remote-candidate',
          candidateType: 'host',
          protocol: 'udp',
          address: '2001:db8::2',
        },
      ],
    ]);
  }
  close(): void {
    this.connectionState = 'closed';
  }
}

describe('transport mode display across WebUI', () => {
  let origRtc: typeof RTCPeerConnection | undefined;

  beforeEach(() => {
    localStorage.clear();
    const list = (globalThis as unknown as { __webSocketInstances: MockWebSocket[] })
      .__webSocketInstances;
    list.length = 0;
    UiFakePeerConnection.instances = [];
    origRtc = globalThis.RTCPeerConnection;
  });

  afterEach(() => {
    if (origRtc === undefined) {
      delete (globalThis as { RTCPeerConnection?: typeof RTCPeerConnection }).RTCPeerConnection;
    } else {
      globalThis.RTCPeerConnection = origRtc;
    }
  });

  it('shows 打洞中 -> 打洞直连 -> 中转 -> 本地直连 in desktop SessionStatusLine', async () => {
    globalThis.RTCPeerConnection = UiFakePeerConnection as unknown as typeof RTCPeerConnection;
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
          p2p: { enabled: true, sessionId: 'p2p_ui_1234', iceServers: [], connectTimeoutMs: 2500 },
        }),
      );
    });

    expect(screen.getByTestId('transport-mode-badge').textContent).toBe('打洞中…');

    // DataChannel connects -> shows 打洞直连
    const dc = UiFakePeerConnection.instances[0].channels[0];
    await act(async () => {
      dc.open();
      dc.receive(encodeP2pJson({ type: 'p2p_ready', sessionId: 'p2p_ui_1234' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const directBadge = screen.getByTestId('transport-mode-badge');
    expect(directBadge.getAttribute('data-transport-mode')).toBe('direct');
    expect(directBadge.textContent).toBe('打洞直连');
    expect(directBadge.getAttribute('title')).toContain('UDP · IPv6 · STUN');

    // DataChannel drops -> falls back to 中转 and clicking retries P2P
    await act(async () => {
      dc.close();
    });
    const relayBadge = screen.getByTestId('transport-mode-badge');
    expect(relayBadge.getAttribute('data-transport-mode')).toBe('relay');
    expect(relayBadge.textContent).toBe('中转');
    expect(relayBadge.tagName).toBe('BUTTON');
    const pcCountBeforeRetry = UiFakePeerConnection.instances.length;
    await act(async () => {
      fireEvent.click(relayBadge);
    });
    expect(UiFakePeerConnection.instances.length).toBe(pcCountBeforeRetry + 1);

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

    fireEvent.click(screen.getByText('Connection details'));
    expect(screen.getByText('Link')).toBeInTheDocument();
  });

  it('renders P2P and Relay transport badges in Admin ClientsTable', () => {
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
              p2pIpVersion: 'ipv6',
              p2pCandidateType: 'srflx',
            },
            {
              id: 'c-relay',
              role: 'controller',
              connectedAt: new Date().toISOString(),
              transportMode: 'relay',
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

import '@testing-library/jest-dom';
import { vi, beforeEach } from 'vitest';
import { clearMemoryStorage } from '@/shared/lib/browserStorage';

beforeEach(() => {
  rtcPeerConnectionInstances.length = 0;
  MockRTCPeerConnection.throwOnConstruct = null;
  try {
    localStorage.clear();
    sessionStorage.clear();
    clearMemoryStorage();
  } catch {
    // A test that replaced the Storage objects cleans up after itself.
  }
});

// Polyfill window.matchMedia
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});

// Mock ResizeObserver
class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}
global.ResizeObserver = ResizeObserverMock as unknown as typeof ResizeObserver;

// jsdom's unimplemented canvas.toBlob logs an error and never invokes its
// callback; returning null lets callers take their fallback unless a test
// explicitly stubs toBlob.
if (typeof HTMLCanvasElement !== 'undefined') {
  HTMLCanvasElement.prototype.toBlob = function toBlob(callback) {
    callback(null);
  };
}

/**
 * jsdom ships neither PointerEvent nor pointer capture, so the app would always
 * fall back to its touch path under test. Both are polyfilled to keep the
 * tested code path the same one real browsers take.
 */
if (typeof window.PointerEvent === 'undefined') {
  class PointerEventPolyfill extends MouseEvent {
    public readonly pointerId: number;
    public readonly pointerType: string;
    public readonly isPrimary: boolean;

    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
      this.pointerType = init.pointerType ?? 'mouse';
      this.isPrimary = init.isPrimary ?? true;
    }
  }
  window.PointerEvent = PointerEventPolyfill as unknown as typeof PointerEvent;
  global.PointerEvent = window.PointerEvent;
}

if (typeof Element.prototype.setPointerCapture !== 'function') {
  const captured = new WeakMap<Element, Set<number>>();
  Element.prototype.setPointerCapture = function setPointerCapture(pointerId: number) {
    const ids = captured.get(this) ?? new Set<number>();
    ids.add(pointerId);
    captured.set(this, ids);
  };
  Element.prototype.releasePointerCapture = function releasePointerCapture(pointerId: number) {
    captured.get(this)?.delete(pointerId);
  };
  Element.prototype.hasPointerCapture = function hasPointerCapture(pointerId: number) {
    return captured.get(this)?.has(pointerId) ?? false;
  };
}

/**
 * Inert WebSocket recorder. Rendering the App auto-connects on mount, and
 * jsdom's real WebSocket would dial ws://localhost and then drive the adapter's
 * reconnect backoff on live timers for the rest of the suite. Sockets stay in
 * CONNECTING unless a test opens them, so nothing fires on its own.
 * Suites that drive the protocol directly install their own mock and restore
 * this one afterwards.
 */
export class MockWebSocket {
  public static readonly CONNECTING = 0;
  public static readonly OPEN = 1;
  public static readonly CLOSING = 2;
  public static readonly CLOSED = 3;

  public readyState: number = MockWebSocket.CONNECTING;
  public binaryType = 'blob';
  public sent: unknown[] = [];
  public onopen: ((ev: unknown) => void) | null = null;
  public onmessage: ((ev: unknown) => void) | null = null;
  public onerror: ((ev: unknown) => void) | null = null;
  public onclose: ((ev: unknown) => void) | null = null;

  constructor(public url: string) {
    webSocketInstances.push(this);
  }

  public send(data: unknown): void {
    this.sent.push(data);
  }

  public close(): void {
    this.readyState = MockWebSocket.CLOSED;
  }

  /** Drive the adapter's open handshake from a test. */
  public simulateOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.({});
  }

  /** Deliver a frame to the adapter (string for JSON, ArrayBuffer for ANSI). */
  public simulateMessage(data: unknown): void {
    this.onmessage?.({ data });
  }
}

const webSocketInstances: MockWebSocket[] = [];
(globalThis as unknown as { __webSocketInstances: MockWebSocket[] }).__webSocketInstances =
  webSocketInstances;
global.WebSocket = MockWebSocket as unknown as typeof WebSocket;

/**
 * Inert WebRTC DataChannel + PeerConnection mocks for jsdom. Nothing fires on
 * its own until a test drives ICE candidates, answers, stats, or DataChannel
 * frames directly.
 */
export class MockRTCDataChannel {
  public readonly ordered: boolean;
  public binaryType: BinaryType = 'arraybuffer';
  public readyState: RTCDataChannelState = 'connecting';
  public bufferedAmount = 0;
  public bufferedAmountLowThreshold = 0;
  public sentChunks: Uint8Array[] = [];
  public autoIncrementBufferedAmount = false;
  public onopen: ((ev: Event) => void) | null = null;
  public onmessage: ((ev: MessageEvent) => void) | null = null;
  public onbufferedamountlow: ((ev: Event) => void) | null = null;
  public onclose: ((ev: Event) => void) | null = null;
  public onerror: ((ev: Event) => void) | null = null;

  constructor(
    public readonly label: string,
    init?: RTCDataChannelInit,
  ) {
    this.ordered = init?.ordered ?? true;
  }

  public send(data: ArrayBufferView | ArrayBuffer | string): void {
    if (this.readyState !== 'open') {
      throw new Error('RTCDataChannel is not open');
    }
    let bytes: Uint8Array;
    if (typeof data === 'string') {
      bytes = new TextEncoder().encode(data);
    } else if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data.slice(0));
    } else {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
    }
    this.sentChunks.push(bytes);
    if (this.autoIncrementBufferedAmount) this.bufferedAmount += bytes.byteLength;
  }

  public close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
  }

  public simulateOpen(): void {
    this.readyState = 'open';
    this.onopen?.(new Event('open'));
  }

  public simulateMessage(data: Uint8Array | ArrayBuffer): void {
    const buffer =
      data instanceof ArrayBuffer
        ? data
        : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    this.onmessage?.({ data: buffer } as MessageEvent);
  }

  public simulateBufferedAmountLow(bufferedAmount = 0): void {
    this.bufferedAmount = bufferedAmount;
    this.onbufferedamountlow?.(new Event('bufferedamountlow'));
  }

  public simulateClose(): void {
    this.readyState = 'closed';
    this.onclose?.(new Event('close'));
  }
}

export class MockRTCPeerConnection {
  public static throwOnConstruct: Error | null = null;

  public readonly config: RTCConfiguration;
  public localDescription: RTCSessionDescriptionInit | null = null;
  public remoteDescription: RTCSessionDescriptionInit | null = null;
  public addedIceCandidates: Array<RTCIceCandidateInit | null> = [];
  public iceGatheringState: RTCIceGatheringState = 'new';
  public iceConnectionState: RTCIceConnectionState = 'new';
  public connectionState: RTCPeerConnectionState = 'new';
  public closed = false;
  public dataChannel: MockRTCDataChannel | null = null;
  public statsEntries: Array<Record<string, unknown>> = [];
  public statsError: Error | null = null;
  public onicecandidate: ((ev: { candidate: RTCIceCandidateInit | null }) => void) | null = null;
  public onicegatheringstatechange: ((ev: Event) => void) | null = null;
  public oniceconnectionstatechange: ((ev: Event) => void) | null = null;
  public onconnectionstatechange: ((ev: Event) => void) | null = null;

  constructor(config: RTCConfiguration = {}) {
    if (MockRTCPeerConnection.throwOnConstruct) {
      const err = MockRTCPeerConnection.throwOnConstruct;
      MockRTCPeerConnection.throwOnConstruct = null;
      throw err;
    }
    this.config = config;
    rtcPeerConnectionInstances.push(this);
  }

  public createDataChannel(label: string, init?: RTCDataChannelInit): MockRTCDataChannel {
    const dc = new MockRTCDataChannel(label, init);
    this.dataChannel = dc;
    return dc;
  }

  public async createOffer(): Promise<RTCSessionDescriptionInit> {
    return {
      type: 'offer',
      sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n',
    };
  }

  public async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = desc;
  }

  public async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = desc;
  }

  public async addIceCandidate(candidate?: RTCIceCandidateInit | null): Promise<void> {
    this.addedIceCandidates.push(candidate ?? null);
  }

  public async getStats(): Promise<Map<string, Record<string, unknown>>> {
    if (this.statsError) throw this.statsError;
    return new Map(this.statsEntries.map((entry) => [String(entry.id), entry]));
  }

  public close(): void {
    this.closed = true;
    this.iceConnectionState = 'closed';
    this.connectionState = 'closed';
    this.dataChannel?.close();
  }

  public setStats(entries: Array<Record<string, unknown>>): void {
    this.statsEntries = entries;
  }

  public simulateIceCandidate(candidate: RTCIceCandidateInit | null): void {
    if (candidate === null) this.iceGatheringState = 'complete';
    this.onicecandidate?.({ candidate });
  }

  public simulateIceGatheringComplete(): void {
    this.iceGatheringState = 'complete';
    this.onicegatheringstatechange?.(new Event('icegatheringstatechange'));
  }

  public simulateIceConnectionState(state: RTCIceConnectionState): void {
    this.iceConnectionState = state;
    this.oniceconnectionstatechange?.(new Event('iceconnectionstatechange'));
  }

  public simulateConnectionState(state: RTCPeerConnectionState): void {
    this.connectionState = state;
    this.onconnectionstatechange?.(new Event('connectionstatechange'));
  }
}

const rtcPeerConnectionInstances: MockRTCPeerConnection[] = [];
(
  globalThis as unknown as { __rtcPeerConnectionInstances: MockRTCPeerConnection[] }
).__rtcPeerConnectionInstances = rtcPeerConnectionInstances;
global.RTCPeerConnection = MockRTCPeerConnection as unknown as typeof RTCPeerConnection;

/**
 * Instances created by the mocked xterm Terminal, exposed on globalThis so
 * keep-alive tests can assert that navigation never constructs or disposes one.
 * Tests clear it via `__xtermInstances.length = 0` in beforeEach.
 */
export interface MockTerminalInstance {
  options: Record<string, unknown>;
  cols: number;
  rows: number;
  writes: unknown[];
  disposed: boolean;
  refreshCount: number;
  resizeCalls: Array<{ cols: number; rows: number }>;
  focusCount: number;
  /**
   * Cell metrics the fake render service reports. Tests mutate this to stand in
   * for a font that has finished measuring, or for a different font size.
   */
  cellSize: { width: number; height: number };
  /** xterm's hidden input element, exposed for mobile focus-policy tests. */
  textarea: HTMLTextAreaElement;
  /** Minimal live cursor/scroll position exposed by xterm's buffer API. */
  buffer: {
    active: {
      cursorX: number;
      cursorY: number;
      viewportY: number;
      baseY: number;
      length?: number;
      getLine?: (y: number) => unknown;
    };
    onBufferChange?: (listener: (buffer: unknown) => void) => { dispose: () => void };
  };
  /** Drives `isMouseTrackingActive`, i.e. whether an app wants SGR reports. */
  modes: { mouseTrackingMode: string };
  emitRender?: (e: { start: number; end: number }) => void;
  emitWriteParsed?: () => void;
  /** The custom key handler installed by the terminal input path. */
  customKeyEventHandler?: (event: KeyboardEvent) => boolean;
  /** Stand in for the OSC 2 title the host's Herdr client sets. */
  emitTitleChange?: (title: string) => void;
  /** The OSC handlers the view registered, for tests that drive them. */
  oscHandlers: Map<number, (data: string) => boolean>;
  registerMarker?: ReturnType<typeof vi.fn>;
  registerDecoration?: ReturnType<typeof vi.fn>;
  scrollToLine?: ReturnType<typeof vi.fn>;
  [key: string]: unknown;
}

const xtermInstances: MockTerminalInstance[] = [];
(globalThis as unknown as { __xtermInstances: MockTerminalInstance[] }).__xtermInstances =
  xtermInstances;

// Mock xterm. The constructor is a plain function (not `vi.fn`) so that a test
// calling `vi.restoreAllMocks()` cannot strip its implementation.
vi.mock('@xterm/xterm', () => ({
  Terminal: function MockTerminal(opts: Record<string, unknown> = {}) {
    const renderCallbacks: Array<(e: { start: number; end: number }) => void> = [];
    const writeParsedCallbacks: Array<() => void> = [];
    const titleCallbacks: Array<(title: string) => void> = [];
    const instance: MockTerminalInstance = {
      options: { ...opts },
      cols: typeof opts.cols === 'number' ? opts.cols : 80,
      rows: typeof opts.rows === 'number' ? opts.rows : 24,
      writes: [],
      disposed: false,
      refreshCount: 0,
      resizeCalls: [],
      focusCount: 0,
      cellSize: { width: 9, height: 18 },
      textarea: document.createElement('textarea'),
      buffer: {
        active: {
          cursorX: 0,
          cursorY: 0,
          viewportY: 0,
          baseY: 0,
          length: 24,
          getLine: vi.fn((_y: number) => ({
            isWrapped: false,
            length: 80,
            getCell: vi.fn(() => ({
              getWidth: () => 1,
              getChars: () => ' ',
              getCode: () => 32,
            })),
            translateToString: vi.fn(() => 'mock-line-content'),
          })),
        },
        onBufferChange: vi.fn(() => ({ dispose: vi.fn() })),
      },
      modes: { mouseTrackingMode: 'none' },
      open: vi.fn(),
      loadAddon: vi.fn(),
      dispose: vi.fn(() => {
        instance.disposed = true;
      }),
      writeln: vi.fn((data: unknown) => {
        instance.writes.push(data);
      }),
      write: vi.fn((data: unknown) => {
        instance.writes.push(data);
      }),
      refresh: vi.fn(() => {
        instance.refreshCount += 1;
      }),
      resize: vi.fn((cols: number, rows: number) => {
        instance.cols = cols;
        instance.rows = rows;
        instance.resizeCalls.push({ cols, rows });
      }),
      scrollLines: vi.fn(),
      scrollToLine: vi.fn(),
      focus: vi.fn(() => {
        instance.focusCount += 1;
      }),
      getSelection: vi.fn(() => ''),
      hasSelection: vi.fn(() => false),
      selectAll: vi.fn(),
      clearSelection: vi.fn(),
      select: vi.fn(),
      selectLines: vi.fn(),
      paste: vi.fn(),
      clear: vi.fn(),
      onData: vi.fn(() => ({ dispose: vi.fn() })),
      onBinary: vi.fn(() => ({ dispose: vi.fn() })),
      attachCustomKeyEventHandler: vi.fn((handler: (event: KeyboardEvent) => boolean) => {
        instance.customKeyEventHandler = handler;
      }),
      onRender: vi.fn((cb: (e: { start: number; end: number }) => void) => {
        renderCallbacks.push(cb);
        return {
          dispose: () => {
            const idx = renderCallbacks.indexOf(cb);
            if (idx !== -1) renderCallbacks.splice(idx, 1);
          },
        };
      }),
      emitRender: (e: { start: number; end: number }) => {
        for (const cb of [...renderCallbacks]) cb(e);
      },
      onWriteParsed: vi.fn((cb: () => void) => {
        writeParsedCallbacks.push(cb);
        return {
          dispose: () => {
            const idx = writeParsedCallbacks.indexOf(cb);
            if (idx !== -1) writeParsedCallbacks.splice(idx, 1);
          },
        };
      }),
      emitWriteParsed: () => {
        for (const cb of [...writeParsedCallbacks]) cb();
      },
      // What the host's Herdr client announces with OSC 2, and what names the
      // browser tab.
      onTitleChange: vi.fn((cb: (title: string) => void) => {
        titleCallbacks.push(cb);
        return {
          dispose: () => {
            const idx = titleCallbacks.indexOf(cb);
            if (idx !== -1) titleCallbacks.splice(idx, 1);
          },
        };
      }),
      emitTitleChange: (title: string) => {
        for (const cb of [...titleCallbacks]) cb(title);
      },
      onScroll: vi.fn(() => ({ dispose: vi.fn() })),
      onResize: vi.fn(() => ({ dispose: vi.fn() })),
      // Escape-sequence handlers the view registers: OSC 52 clipboard writes
      // and friends. Tests that drive them read `oscHandlers`.
      oscHandlers: new Map<number, (data: string) => boolean>(),
      parser: {
        registerOscHandler: vi.fn((id: number, handler: (data: string) => boolean) => {
          instance.oscHandlers.set(id, handler);
          return {
            dispose: () => {
              if (instance.oscHandlers.get(id) === handler) instance.oscHandlers.delete(id);
            },
          };
        }),
        registerCsiHandler: vi.fn(() => ({ dispose: vi.fn() })),
        registerDcsHandler: vi.fn(() => ({ dispose: vi.fn() })),
        registerEscHandler: vi.fn(() => ({ dispose: vi.fn() })),
      },
      registerMarker: vi.fn((cursorYOffset?: number) => ({
        id: 1,
        line:
          (instance.buffer.active.baseY ?? 0) +
          (instance.buffer.active.cursorY ?? 0) +
          (cursorYOffset ?? 0),
        isDisposed: false,
        onDispose: vi.fn(),
        dispose: vi.fn(),
      })),
      registerDecoration: vi.fn((opts: unknown) => ({
        marker: (opts as { marker?: unknown })?.marker,
        element: document.createElement('div'),
        isDisposed: false,
        onRender: vi.fn(),
        onDispose: vi.fn(),
        dispose: vi.fn(),
      })),
      unicode: { activeVersion: '11' },
      // Stand-in for the render service the fit path measures cells from.
      _core: {
        _renderService: {
          dimensions: {
            css: {
              get cell() {
                return instance.cellSize;
              },
            },
          },
        },
      },
    };

    (globalThis as unknown as { __xtermInstances: MockTerminalInstance[] }).__xtermInstances.push(
      instance,
    );
    return instance;
  },
}));

/**
 * jsdom has no 2D canvas, so the terminal's canvas renderer is replaced by a
 * recorder: tests see a renderer that was installed and what the prediction
 * layer handed it. Plain methods rather than `vi.fn` so that
 * `vi.restoreAllMocks()` cannot strip them. `render/HerdrRenderer` has its own
 * tests against a real xterm.
 */
export interface MockHerdrRenderer {
  stats: {
    frames: number;
    heldFrames: number;
    lastPaintMs: number;
    lastCells: number;
    lastInputToPaintMs: number | null;
  };
  textCanvas: HTMLCanvasElement;
  overlayProvider: (() => unknown) | null;
  typingZoneProvider: (() => unknown) | null;
  searchMatches: readonly unknown[];
  activeSearchIndex: number;
  overlayInvalidations: number;
  flushes: number;
  uninstalled: boolean;
  disposed: boolean;
  /** What `hasPaintedInk` answers: whether characters were painted where the probe samples. */
  paintedInk: boolean;
}

vi.mock('@/features/terminal/render/HerdrRenderer', () => {
  const instances: MockHerdrRenderer[] = [];
  class HerdrRenderer implements MockHerdrRenderer {
    /** Set to make the next install throw, as a device without a 2D context would. */
    static failNext: Error | null = null;
    /** Set to make the next install find no renderer service to install into. */
    static unavailableNext = false;
    static install(): HerdrRenderer | null {
      const failure = HerdrRenderer.failNext;
      if (failure) {
        HerdrRenderer.failNext = null;
        throw failure;
      }
      if (HerdrRenderer.unavailableNext) {
        HerdrRenderer.unavailableNext = false;
        return null;
      }
      const renderer = new HerdrRenderer();
      instances.push(renderer);
      return renderer;
    }
    stats = { frames: 0, heldFrames: 0, lastPaintMs: 0, lastCells: 0, lastInputToPaintMs: null };
    // Unsized, like a terminal whose font has not been measured: the probe
    // finds it inconclusive without asking jsdom for a 2D context it lacks.
    textCanvas = Object.assign(document.createElement('canvas'), { width: 0, height: 0 });
    overlayProvider: (() => unknown) | null = null;
    typingZoneProvider: (() => unknown) | null = null;
    searchMatches: readonly unknown[] = [];
    activeSearchIndex = -1;
    overlayInvalidations = 0;
    flushes = 0;
    uninstalled = false;
    disposed = false;
    paintedInk = true;
    hasPaintedInk() {
      return this.paintedInk;
    }
    setOverlayProvider(provider: (() => unknown) | null) {
      this.overlayProvider = provider;
    }
    setTypingZoneProvider(provider: (() => unknown) | null) {
      this.typingZoneProvider = provider;
    }
    setSearchMatches(matches: readonly unknown[], activeIndex: number) {
      this.searchMatches = matches;
      this.activeSearchIndex = activeIndex;
    }
    invalidateOverlay() {
      this.overlayInvalidations += 1;
    }
    flushHeld() {
      this.flushes += 1;
    }
    markInput() {}
    uninstall() {
      this.uninstalled = true;
    }
    dispose() {
      this.disposed = true;
    }
  }
  (globalThis as unknown as { __herdrRenderers: MockHerdrRenderer[] }).__herdrRenderers = instances;
  return { HerdrRenderer };
});

vi.mock('@xterm/addon-unicode11', () => ({
  Unicode11Addon: vi.fn().mockImplementation(() => ({})),
}));

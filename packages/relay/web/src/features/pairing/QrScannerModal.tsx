import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { useSettings } from '@/context/TerminalContext';
import { Button, Modal, Notice, Spinner } from '@/shared/ui';
import { type ParsedPairingQr, parsePairingQrPayload } from './qrPairing';

const QR_SCAN_INTERVAL_MS = 250;

interface DetectedBarcode {
  rawValue?: string;
}

interface BarcodeDetectorInstance {
  detect: (source: ImageBitmapSource) => Promise<DetectedBarcode[]>;
}

interface BarcodeDetectorConstructor {
  new (options?: { formats?: string[] }): BarcodeDetectorInstance;
  getSupportedFormats?: () => Promise<string[]>;
}

function getBarcodeDetectorConstructor(): BarcodeDetectorConstructor | null {
  const scope = globalThis as unknown as { BarcodeDetector?: BarcodeDetectorConstructor };
  return typeof scope.BarcodeDetector === 'function' ? scope.BarcodeDetector : null;
}

export function isCameraAvailable(): boolean {
  return (
    typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function'
  );
}

type ScannerStatus = 'starting' | 'scanning' | 'unsupported' | 'denied' | 'error';

export interface QrScannerModalProps {
  isOpen: boolean;
  onClose: () => void;
  onScan: (result: ParsedPairingQr) => void;
}

/**
 * In-app camera QR scanner for pairing workstations inside a standalone PWA.
 *
 * Uses `getUserMedia` with the rear camera and the native `BarcodeDetector`
 * API (feature-detected, zero dependencies). Video frames bind via `srcObject`,
 * which does not require `blob:` or relaxed `media-src` CSP rules.
 */
export const QrScannerModal: React.FC<QrScannerModalProps> = ({ isOpen, onClose, onScan }) => {
  const { t } = useSettings();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const onScanRef = useRef(onScan);
  const onCloseRef = useRef(onClose);
  onScanRef.current = onScan;
  onCloseRef.current = onClose;

  const [status, setStatus] = useState<ScannerStatus>('starting');
  const [invalidQr, setInvalidQr] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: retryNonce intentionally re-runs camera initialization
  useEffect(() => {
    if (!isOpen) return;

    let cancelled = false;
    let stream: MediaStream | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const stopCamera = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      if (stream) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
        stream = null;
      }
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
    };

    const start = async () => {
      setInvalidQr(false);
      setStatus('starting');

      const Detector = getBarcodeDetectorConstructor();
      if (!Detector) {
        setStatus('unsupported');
        return;
      }

      if (typeof Detector.getSupportedFormats === 'function') {
        try {
          const formats = await Detector.getSupportedFormats();
          if (cancelled) return;
          if (Array.isArray(formats) && formats.length > 0 && !formats.includes('qr_code')) {
            setStatus('unsupported');
            return;
          }
        } catch {
          // Some browsers throw from getSupportedFormats while still constructing Detector.
        }
      }

      let detector: BarcodeDetectorInstance;
      try {
        detector = new Detector({ formats: ['qr_code'] });
      } catch {
        if (!cancelled) setStatus('unsupported');
        return;
      }

      if (!isCameraAvailable()) {
        if (!cancelled) setStatus('error');
        return;
      }

      let mediaStream: MediaStream;
      try {
        mediaStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' },
        });
      } catch (err) {
        if (cancelled) return;
        const name =
          err && typeof err === 'object' && 'name' in err && typeof err.name === 'string'
            ? err.name
            : '';
        if (
          name === 'NotAllowedError' ||
          name === 'PermissionDeniedError' ||
          name === 'SecurityError'
        ) {
          setStatus('denied');
        } else {
          setStatus('error');
        }
        return;
      }

      if (cancelled) {
        for (const track of mediaStream.getTracks()) track.stop();
        return;
      }

      stream = mediaStream;
      const video = videoRef.current;
      if (video) {
        video.srcObject = mediaStream;
        if (typeof video.play === 'function') {
          await video.play().catch(() => {
            // Autoplay may already be active or blocked in headless environments.
          });
        }
      }

      if (cancelled) {
        stopCamera();
        return;
      }

      setStatus('scanning');

      const scanTick = async () => {
        if (cancelled) return;
        const target = videoRef.current;
        if (target) {
          try {
            const barcodes = await detector.detect(target);
            if (cancelled) return;
            for (const barcode of barcodes) {
              const raw = barcode.rawValue ?? '';
              if (!raw.trim()) continue;
              const parsed = parsePairingQrPayload(raw);
              if (parsed) {
                cancelled = true;
                stopCamera();
                onScanRef.current(parsed);
                onCloseRef.current();
                return;
              }
              setInvalidQr(true);
            }
          } catch {
            // Frame may not be ready yet; try again on the next scan interval.
          }
        }
        if (!cancelled) {
          timerId = setTimeout(() => {
            void scanTick();
          }, QR_SCAN_INTERVAL_MS);
        }
      };

      void scanTick();
    };

    void start();

    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [isOpen, retryNonce]);

  const showViewfinder = status === 'starting' || status === 'scanning';

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t('pairing.qrTitle')}
      subtitle={t('pairing.qrSubtitle')}
      closeLabel={t('common.closeDialog')}
      size="sm"
      hints={[{ keys: 'esc', action: t('common.close') }]}
      footer={
        <Button variant="ghost" onClick={onClose}>
          {t('common.cancel')}
        </Button>
      }
    >
      <div className="space-y-3">
        {showViewfinder && (
          <div
            data-testid="qr-viewfinder"
            className="relative aspect-square w-full max-h-[20rem] overflow-hidden border border-tui-border bg-tui-crust"
          >
            <video
              ref={videoRef}
              data-testid="qr-scanner-video"
              autoPlay
              playsInline
              muted
              className="h-full w-full object-cover"
            />
            {/* TUI corner-bracket reticle over the live camera feed. */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 flex items-center justify-center p-8"
            >
              <div className="relative h-full w-full max-h-52 max-w-52">
                <span className="absolute left-0 top-0 h-5 w-5 border-l-2 border-t-2 border-tui-accent" />
                <span className="absolute right-0 top-0 h-5 w-5 border-r-2 border-t-2 border-tui-accent" />
                <span className="absolute bottom-0 left-0 h-5 w-5 border-b-2 border-l-2 border-tui-accent" />
                <span className="absolute bottom-0 right-0 h-5 w-5 border-b-2 border-r-2 border-tui-accent" />
              </div>
            </div>
            {status === 'starting' && (
              <div className="absolute inset-0 flex items-center justify-center bg-tui-crust/80">
                <Spinner label={t('pairing.qrStarting')} />
              </div>
            )}
          </div>
        )}

        {status === 'scanning' && (
          <p className="text-tui-sm text-tui-muted">{t('pairing.qrScanningHint')}</p>
        )}

        {status === 'scanning' && invalidQr && (
          <Notice tone="warn">{t('pairing.qrInvalidCode')}</Notice>
        )}

        {status === 'unsupported' && <Notice tone="warn">{t('pairing.qrUnsupported')}</Notice>}

        {status === 'denied' && <Notice tone="bad">{t('pairing.qrPermissionDenied')}</Notice>}

        {status === 'error' && (
          <Notice
            tone="bad"
            action={
              <Button variant="warn" onClick={() => setRetryNonce((n) => n + 1)}>
                {t('common.retry')}
              </Button>
            }
          >
            {t('pairing.qrCameraError')}
          </Notice>
        )}
      </div>
    </Modal>
  );
};

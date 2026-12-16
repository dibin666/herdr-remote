import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useInput, type DOMElement } from 'ink';
import type { AppContext } from '../App.js';
import { SELECTED_MARKER, UNSELECTED_MARKER, theme } from '../theme.js';
import { Message, Panel, Selectable, StatusDot } from '../components/common.js';
import { useMouseTarget } from '../mouse/index.js';
import {
  deviceLabel,
  formatDeviceError,
  formatDeviceStatus,
  formatExpiry,
  formatRelativePast,
  listDevices,
  revokeAllDevices,
  revokeDevice,
  type Config,
  type HostDeviceInfo,
  type HostDevicesResponse,
  type RevokeAllHostDevicesResponse,
  type RevokeHostDeviceResponse,
  type Translate,
} from '../api.js';

const REFRESH_ID = '__refresh__';
const REVOKE_ALL_ID = '__revoke_all__';
const MAX_VISIBLE_DEVICES = 8;

type ConfirmState =
  | { kind: 'single'; device: HostDeviceInfo }
  | { kind: 'all'; count: number }
  | null;

type DevicesApi = {
  listDevices: (config: Config) => Promise<HostDevicesResponse>;
  revokeDevice: (deviceId: string, config: Config) => Promise<RevokeHostDeviceResponse>;
  revokeAllDevices: (config: Config) => Promise<RevokeAllHostDevicesResponse>;
};

const DEFAULT_API: DevicesApi = {
  listDevices,
  revokeDevice,
  revokeAllDevices,
};

function DeviceRow({
  device,
  selected,
  pendingConfirm,
  disabled,
  t,
  onSelect,
  onHover,
}: {
  device: HostDeviceInfo;
  selected: boolean;
  pendingConfirm: boolean;
  disabled: boolean;
  t: Translate;
  onSelect: () => void;
  onHover: () => void;
}) {
  const ref = useRef<DOMElement>(null);
  const hovered = useMouseTarget(ref, { disabled, onClick: onSelect });
  const hoverRef = useRef(onHover);
  hoverRef.current = onHover;
  useEffect(() => {
    if (hovered) hoverRef.current();
  }, [hovered]);

  const active = selected || hovered;
  const label = deviceLabel(device, t);
  const statusText = formatDeviceStatus(device, t);
  const ip = device.lastIp || '—';
  const lastSeen = formatRelativePast(device.lastSeenAt, t);
  const expires = formatExpiry(device.expiresAt, t);
  const primaryColor = disabled
    ? theme.muted
    : pendingConfirm
      ? theme.warn
      : active
        ? theme.accent
        : undefined;

  return (
    <Box ref={ref} flexDirection="column">
      <Box>
        <Text color={active ? theme.accent : undefined}>
          {active ? SELECTED_MARKER : UNSELECTED_MARKER}{' '}
        </Text>
        <StatusDot level={device.online ? 'ok' : 'idle'} />
        <Text color={device.online ? theme.ok : theme.muted}>{` ${statusText}  `}</Text>
        <Text color={primaryColor} bold={active || pendingConfirm} dimColor={disabled}>
          {label}
        </Text>
        <Text color={theme.muted}>{`  ${device.deviceId}`}</Text>
      </Box>
      <Box paddingLeft={4}>
        <Text color={theme.muted} wrap="truncate-end">
          {`${t('devices.ip')} ${ip} · ${t('devices.lastSeen')} ${lastSeen} · ${t('devices.expires')} ${expires}`}
        </Text>
      </Box>
    </Box>
  );
}

export function DevicesScreen({ ctx, api = DEFAULT_API }: { ctx: AppContext; api?: DevicesApi }) {
  const { t, config, run, notify } = ctx;
  const [devices, setDevices] = useState<HostDeviceInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [fetchError, setFetchError] = useState<unknown>(null);
  const [selectedId, setSelectedId] = useState<string>(REFRESH_ID);
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [busyAction, setBusyAction] = useState(false);
  const loadSeq = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadDevices = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const response = await api.listDevices(config);
      if (!mounted.current || seq !== loadSeq.current) return;
      const nextDevices = response.devices || [];
      setDevices(nextDevices);
      setFetchError(null);
      setLoaded(true);
      setSelectedId((current) => {
        if (nextDevices.some((device) => device.deviceId === current)) return current;
        if (current === REVOKE_ALL_ID && nextDevices.length > 0) return current;
        if (current === REFRESH_ID && nextDevices.length === 0) return current;
        return nextDevices[0]?.deviceId ?? REFRESH_ID;
      });
    } catch (error) {
      if (!mounted.current || seq !== loadSeq.current) return;
      setFetchError(error);
      setLoaded(true);
    } finally {
      if (mounted.current && seq === loadSeq.current) setLoading(false);
    }
  }, [api, config]);

  useEffect(() => {
    void loadDevices();
  }, [loadDevices]);

  const itemIds = useMemo(
    () => [
      ...devices.map((device) => device.deviceId),
      REFRESH_ID,
      ...(devices.length > 0 ? [REVOKE_ALL_ID] : []),
    ],
    [devices],
  );

  const selectedDevice = useMemo(
    () => devices.find((device) => device.deviceId === selectedId) ?? null,
    [devices, selectedId],
  );

  const executeConfirm = useCallback(
    (pending: Exclude<ConfirmState, null>) => {
      setConfirm(null);
      run(async () => {
        setBusyAction(true);
        try {
          if (pending.kind === 'single') {
            const result = await api.revokeDevice(pending.device.deviceId, config);
            notify(
              (tr) =>
                tr('devices.revoked', {
                  deviceId: result.deviceId,
                  disconnected: result.disconnected,
                }),
              'success',
            );
          } else {
            const result = await api.revokeAllDevices(config);
            notify(
              (tr) =>
                result.revokedCount === 0 && result.disconnected === 0
                  ? tr('devices.revokeAllEmpty')
                  : tr('devices.revokedAll', {
                      revokedCount: result.revokedCount,
                      disconnected: result.disconnected,
                    }),
              'success',
            );
          }
          await loadDevices();
        } catch (error) {
          notify((tr) => formatDeviceError(error, tr), 'error');
        } finally {
          if (mounted.current) setBusyAction(false);
        }
      });
    },
    [api, config, loadDevices, notify, run],
  );

  const activateRow = useCallback(
    (id: string) => {
      if (busyAction) return;
      if (id === REFRESH_ID) {
        setConfirm(null);
        void loadDevices();
        return;
      }
      if (id === REVOKE_ALL_ID) {
        if (devices.length === 0) return;
        if (confirm?.kind === 'all') executeConfirm(confirm);
        else setConfirm({ kind: 'all', count: devices.length });
        return;
      }
      const device = devices.find((entry) => entry.deviceId === id);
      if (!device) return;
      if (confirm?.kind === 'single' && confirm.device.deviceId === device.deviceId) {
        executeConfirm(confirm);
      } else {
        setConfirm({ kind: 'single', device });
      }
    },
    [busyAction, confirm, devices, executeConfirm, loadDevices],
  );

  useInput(
    (input, key) => {
      if (busyAction) return;
      if (confirm) {
        if (key.return || input === 'y' || input === 'Y') {
          executeConfirm(confirm);
          return;
        }
        if (key.escape || input === 'n' || input === 'N') {
          setConfirm(null);
          return;
        }
        if (input === 'r') {
          setConfirm(null);
          void loadDevices();
          return;
        }
        if (key.upArrow || key.downArrow) {
          setConfirm(null);
          const index = itemIds.indexOf(selectedId);
          const base = index >= 0 ? index : 0;
          const next = key.upArrow
            ? (base - 1 + itemIds.length) % itemIds.length
            : (base + 1) % itemIds.length;
          setSelectedId(itemIds[next]);
        }
        return;
      }

      if (input === 'r') {
        void loadDevices();
        return;
      }
      if (input === 'a' && devices.length > 0) {
        setSelectedId(REVOKE_ALL_ID);
        setConfirm({ kind: 'all', count: devices.length });
        return;
      }
      if (input === 'd' && selectedDevice) {
        setConfirm({ kind: 'single', device: selectedDevice });
        return;
      }
      if (key.upArrow) {
        const index = itemIds.indexOf(selectedId);
        const base = index >= 0 ? index : 0;
        setSelectedId(itemIds[(base - 1 + itemIds.length) % itemIds.length]);
        return;
      }
      if (key.downArrow) {
        const index = itemIds.indexOf(selectedId);
        const base = index >= 0 ? index : 0;
        setSelectedId(itemIds[(base + 1) % itemIds.length]);
        return;
      }
      if (key.return) activateRow(selectedId);
    },
    { isActive: ctx.editingId === null },
  );

  // Keep long device lists bounded to the viewport by slicing around the cursor.
  const selectedDeviceIndex = devices.findIndex((device) => device.deviceId === selectedId);
  const windowStart =
    devices.length <= MAX_VISIBLE_DEVICES
      ? 0
      : Math.max(
          0,
          Math.min(
            (selectedDeviceIndex >= 0 ? selectedDeviceIndex : 0) -
              Math.floor(MAX_VISIBLE_DEVICES / 2),
            devices.length - MAX_VISIBLE_DEVICES,
          ),
        );
  const visibleDevices = devices.slice(windowStart, windowStart + MAX_VISIBLE_DEVICES);

  const title =
    loaded && !fetchError ? t('devices.titleCount', { count: devices.length }) : t('devices.title');

  return (
    <Panel title={title}>
      {loading && !loaded ? (
        <Text color={theme.muted}>{t('devices.loading')}</Text>
      ) : fetchError ? (
        <Box flexDirection="column">
          <Text color={theme.bad}>{formatDeviceError(fetchError, t)}</Text>
          <Box marginTop={1}>
            <Text color={theme.muted}>{t('devices.retryHint')}</Text>
          </Box>
        </Box>
      ) : devices.length === 0 ? (
        <Box flexDirection="column">
          <Text color={theme.muted}>{t('devices.empty')}</Text>
          <Text color={theme.muted}>{t('devices.emptyHint')}</Text>
        </Box>
      ) : (
        <Box flexDirection="column">
          {visibleDevices.map((device) => (
            <DeviceRow
              key={device.deviceId}
              device={device}
              selected={selectedId === device.deviceId}
              pendingConfirm={
                confirm?.kind === 'single' && confirm.device.deviceId === device.deviceId
              }
              disabled={busyAction}
              t={t}
              onSelect={() => {
                setSelectedId(device.deviceId);
                activateRow(device.deviceId);
              }}
              onHover={() => setSelectedId(device.deviceId)}
            />
          ))}
          {devices.length > MAX_VISIBLE_DEVICES ? (
            <Box marginTop={1}>
              <Text color={theme.muted}>
                {t('devices.range', {
                  start: windowStart + 1,
                  end: windowStart + visibleDevices.length,
                  total: devices.length,
                })}
              </Text>
            </Box>
          ) : null}
        </Box>
      )}

      <Box flexDirection="column" marginTop={1}>
        <Selectable
          selected={selectedId === REFRESH_ID}
          disabled={busyAction}
          onSelect={() => {
            setSelectedId(REFRESH_ID);
            activateRow(REFRESH_ID);
          }}
          onHover={() => setSelectedId(REFRESH_ID)}
        >
          {t('devices.refresh')}
        </Selectable>
        {devices.length > 0 ? (
          <Selectable
            selected={selectedId === REVOKE_ALL_ID}
            disabled={busyAction}
            onSelect={() => {
              setSelectedId(REVOKE_ALL_ID);
              activateRow(REVOKE_ALL_ID);
            }}
            onHover={() => setSelectedId(REVOKE_ALL_ID)}
          >
            {t('devices.revokeAll')}
          </Selectable>
        ) : null}
      </Box>

      {confirm ? (
        <Box
          marginTop={1}
          borderStyle="round"
          borderColor={confirm.kind === 'all' ? theme.bad : theme.warn}
          paddingX={1}
        >
          <Text color={confirm.kind === 'all' ? theme.bad : theme.warn}>
            {confirm.kind === 'single'
              ? t('devices.confirmRevoke', {
                  label: deviceLabel(confirm.device, t),
                  deviceId: confirm.device.deviceId,
                })
              : t('devices.confirmRevokeAll', { count: confirm.count })}
          </Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text color={theme.muted}>
          {devices.length > 0 ? t('devices.keysHint') : t('devices.keysHintEmpty')}
        </Text>
      </Box>

      <Message text={ctx.message?.text ?? null} level={ctx.message?.level ?? 'info'} />
    </Panel>
  );
}

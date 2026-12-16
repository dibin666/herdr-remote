import crypto from 'node:crypto';
import path from 'node:path';
import type { PairedDeviceInfo } from './protocol/http.js';
import { randomToken, readJson, writeJsonAtomic, ensureDir } from './state.js';

interface HostRecord {
  tokenHash: string;
  createdAt: string;
  lastSeenAt: string;
}

export interface DeviceRecord {
  deviceId: string;
  hostId: string;
  tokenHash: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: number;
  userAgent?: string;
  lastIp?: string;
}

interface AuthState {
  version: 1;
  hosts: Record<string, HostRecord>;
  devices: Record<string, DeviceRecord>;
}

interface Pairing {
  codeHash: string;
  hostId: string;
  expiresAt: number;
  publicUrl: string;
}

interface AuthStoreOptions {
  stateFile?: string;
  pairingTtlMs?: number;
  deviceTtlMs?: number;
  maxDevices?: number;
  password?: string | null;
}

type RegisterHostResult =
  | { ok: true; hostId: string; firstSeen: boolean }
  | {
      ok: false;
      code: 'invalid_host_credentials' | 'relay_password_required' | 'host_auth_failed';
      message: string;
    };

interface PairingStart {
  code: string;
  hostId: string;
  publicUrl: string;
  expiresAt: number;
  expiresAtIso: string;
}

interface PairingResult {
  deviceId: string;
  hostId: string;
  token: string;
  expiresAt: number;
  expiresAtIso: string;
  publicUrl: string;
}

interface RevokedDevice {
  deviceId: string;
  hostId: string;
  userAgent: string | null;
  lastIp: string | null;
}

function hash(value: unknown): string {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function equalHash(left: unknown, right: unknown): boolean {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function nowIso(now = Date.now()): string {
  return new Date(now).toISOString();
}

function validHostId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

/**
 * What a person reads off one screen and types on another: six characters,
 * without 0/O or 1/I/L to confuse. Cutting base64 and dropping its `-` and `_`
 * made one code in seven shorter than six, and some too short to pair at all.
 */
const PAIR_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const PAIR_CODE_LENGTH = 6;

function newPairCode(): string {
  let code = '';
  for (let i = 0; i < PAIR_CODE_LENGTH; i += 1)
    code += PAIR_CODE_ALPHABET[crypto.randomInt(PAIR_CODE_ALPHABET.length)];
  return code;
}

class AuthStore {
  readonly stateFile: string;
  readonly pairingTtlMs: number;
  readonly deviceTtlMs: number;
  readonly maxDevices: number;
  readonly password: string | null;
  private readonly pairings = new Map<string, Pairing>();
  private readonly lastDeviceSaveAt = new Map<string, number>();
  state: AuthState;

  constructor({
    stateFile,
    pairingTtlMs = 10 * 60 * 1000,
    deviceTtlMs = 30 * 24 * 60 * 60 * 1000,
    maxDevices = 32,
    password = null,
  }: AuthStoreOptions = {}) {
    if (!stateFile) throw new TypeError('stateFile is required');
    this.stateFile = stateFile;
    this.pairingTtlMs = pairingTtlMs;
    this.deviceTtlMs = deviceTtlMs;
    this.maxDevices = maxDevices;
    // Optional shared password. When unset the relay is public: anyone may
    // enrol a workstation. That is safe because a workstation is only ever
    // reachable through its own host token, which the relay never hands out.
    this.password = password || null;
    this.state = readJson<AuthState>(stateFile, { version: 1, hosts: {}, devices: {} });
    this.state.version = 1;
    this.state.hosts =
      this.state.hosts && typeof this.state.hosts === 'object' ? this.state.hosts : {};
    this.state.devices =
      this.state.devices && typeof this.state.devices === 'object' ? this.state.devices : {};
    ensureDir(path.dirname(stateFile));
  }

  save(): void {
    writeJsonAtomic(this.stateFile, this.state);
  }

  /** Does this request carry the relay password, if one is required at all? */
  checkPassword(supplied: unknown): boolean {
    if (!this.password) return true;
    return typeof supplied === 'string' && equalHash(hash(supplied), hash(this.password));
  }

  /**
   * Enrol a workstation, or re-authenticate one that is already enrolled.
   *
   * The password (when the relay has one) decides who may *join*. The host
   * token decides who may act *as a given workstation*: it is generated on the
   * workstation and only its hash is ever stored here, so even on a public
   * relay nobody else can impersonate an enrolled host or pair a device to it.
   */
  registerHost(
    hostId: unknown,
    token: unknown,
    password: unknown = null,
    now = Date.now(),
  ): RegisterHostResult {
    if (
      !validHostId(hostId) ||
      typeof token !== 'string' ||
      token.length < 16 ||
      token.length > 4096
    ) {
      return {
        ok: false,
        code: 'invalid_host_credentials',
        message: 'hostId and token are required',
      };
    }
    if (!this.checkPassword(password)) {
      return {
        ok: false,
        code: 'relay_password_required',
        message: 'the relay password is missing or wrong',
      };
    }
    const existing = this.state.hosts[hostId];
    if (existing) {
      if (!equalHash(existing.tokenHash, hash(token))) {
        return { ok: false, code: 'host_auth_failed', message: 'host token is invalid' };
      }
      existing.lastSeenAt = nowIso(now);
      this.save();
      return { ok: true, hostId, firstSeen: false };
    }

    this.state.hosts[hostId] = {
      tokenHash: hash(token),
      createdAt: nowIso(now),
      lastSeenAt: nowIso(now),
    };
    this.save();
    return { ok: true, hostId, firstSeen: true };
  }

  /** Verify a host token without enrolling anything. */
  authenticateHost(hostId: unknown, token: unknown): boolean {
    if (
      !validHostId(hostId) ||
      typeof token !== 'string' ||
      token.length < 16 ||
      token.length > 4096
    )
      return false;
    const existing = this.state.hosts[hostId];
    return Boolean(existing) && equalHash(existing.tokenHash, hash(token));
  }

  hostCount(): number {
    return Object.keys(this.state.hosts).length;
  }

  startPairing(hostId: unknown, publicUrl: string, now = Date.now()): PairingStart {
    if (!validHostId(hostId) || !this.state.hosts[hostId]) {
      throw Object.assign(new Error('host is not connected or enrolled'), {
        code: 'host_not_found',
      });
    }
    this.cleanup(now);
    let code: string;
    do {
      code = newPairCode();
    } while (
      [...this.pairings.values()].some((pairing) => equalHash(pairing.codeHash, hash(code)))
    );
    const expiresAt = now + this.pairingTtlMs;
    this.pairings.set(code, {
      codeHash: hash(code),
      hostId,
      expiresAt,
      publicUrl,
    });
    return { code, hostId, publicUrl, expiresAt, expiresAtIso: nowIso(expiresAt) };
  }

  completePairing(code: unknown, now = Date.now()): PairingResult | null {
    if (typeof code !== 'string' || code.length < 4 || code.length > 32) return null;
    this.cleanup(now);
    const normalized = code.trim().toUpperCase();
    const pairing = this.pairings.get(normalized);
    if (!pairing || pairing.expiresAt <= now || !equalHash(pairing.codeHash, hash(normalized)))
      return null;
    this.pairings.delete(normalized);

    // The cap is per host: on a shared relay, one workstation pairing many
    // devices must only push out its own oldest devices, never another's.
    const hostDevices = Object.values(this.state.devices)
      .filter((device) => device.hostId === pairing.hostId)
      .sort((a, b) => (a.lastSeenAt || '').localeCompare(b.lastSeenAt || ''));
    const excess = hostDevices.length - this.maxDevices + 1;
    for (const device of hostDevices.slice(0, Math.max(0, excess))) {
      delete this.state.devices[device.deviceId];
      this.lastDeviceSaveAt.delete(device.deviceId);
    }
    const deviceId = `device-${randomToken(9)}`;
    const token = randomToken(32);
    const expiresAt = now + this.deviceTtlMs;
    this.state.devices[deviceId] = {
      deviceId,
      hostId: pairing.hostId,
      tokenHash: hash(token),
      createdAt: nowIso(now),
      lastSeenAt: nowIso(now),
      expiresAt,
    };
    this.save();
    return {
      deviceId,
      hostId: pairing.hostId,
      token,
      expiresAt,
      expiresAtIso: nowIso(expiresAt),
      publicUrl: pairing.publicUrl,
    };
  }

  /**
   * Record how a device presented itself, so an operator revoking a device can
   * tell which phone or laptop they are about to cut off. Only the coarse
   * user agent string and the address are kept — never terminal content.
   */
  noteDeviceSeen(
    deviceId: string,
    { userAgent, ip }: { userAgent?: string | null; ip?: string | null } = {},
    now = Date.now(),
  ): DeviceRecord | null {
    const device = this.state.devices[deviceId];
    if (!device) return null;
    let changed = false;
    if (userAgent && device.userAgent !== userAgent) {
      device.userAgent = String(userAgent).slice(0, 256);
      changed = true;
    }
    if (ip && device.lastIp !== ip) {
      device.lastIp = String(ip).slice(0, 64);
      changed = true;
    }
    device.lastSeenAt = nowIso(now);
    if (changed) this.save();
    return { ...device };
  }

  /**
   * Devices an operator may act on, newest first. Token hashes are never
   * included: the dashboard has no use for them and they must not leave the
   * process.
   */
  listDevices(now = Date.now()): PairedDeviceInfo[] {
    return Object.values(this.state.devices)
      .filter((device) => device && device.expiresAt > now)
      .map((device) => ({
        deviceId: device.deviceId,
        hostId: device.hostId,
        createdAt: device.createdAt,
        lastSeenAt: device.lastSeenAt,
        expiresAt: device.expiresAt,
        expiresAtIso: nowIso(device.expiresAt),
        userAgent: device.userAgent || null,
        lastIp: device.lastIp || null,
      }))
      .sort((a, b) => String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')));
  }

  /**
   * Devices paired to one workstation, newest first. Never returns another
   * host's devices or token hashes.
   */
  listDevicesForHost(hostId: unknown, now = Date.now()): PairedDeviceInfo[] {
    if (!validHostId(hostId)) return [];
    return this.listDevices(now).filter((device) => device.hostId === hostId);
  }

  /**
   * Permanently invalidate a paired device. The stored hash is dropped, so the
   * token it was derived from can never authenticate again. Returns the removed
   * record so the caller can also close whatever sockets it still holds.
   */
  revokeDevice(deviceId: unknown): RevokedDevice | null {
    if (typeof deviceId !== 'string' || !deviceId) return null;
    const device = this.state.devices[deviceId];
    if (!device) return null;
    delete this.state.devices[deviceId];
    this.lastDeviceSaveAt.delete(deviceId);
    this.save();
    return {
      deviceId: device.deviceId,
      hostId: device.hostId,
      userAgent: device.userAgent || null,
      lastIp: device.lastIp || null,
    };
  }

  /**
   * Revoke one paired device only if it belongs to `hostId`. Returns null both
   * when absent and when owned by another host, so callers never leak whether
   * another tenant holds that device id.
   */
  revokeDeviceForHost(hostId: unknown, deviceId: unknown): RevokedDevice | null {
    if (!validHostId(hostId) || typeof deviceId !== 'string' || !deviceId) return null;
    const device = this.state.devices[deviceId];
    if (!device || device.hostId !== hostId) return null;
    return this.revokeDevice(deviceId);
  }

  /**
   * Revoke every paired device belonging to `hostId` without touching any
   * other host's devices. Returns the active devices that were removed.
   */
  revokeDevicesForHost(hostId: unknown, now = Date.now()): RevokedDevice[] {
    if (!validHostId(hostId)) return [];
    let changed = false;
    const revoked: RevokedDevice[] = [];
    for (const [deviceId, device] of Object.entries(this.state.devices)) {
      if (!device || device.hostId !== hostId) continue;
      delete this.state.devices[deviceId];
      this.lastDeviceSaveAt.delete(deviceId);
      changed = true;
      if (device.expiresAt > now) {
        revoked.push({
          deviceId: device.deviceId,
          hostId: device.hostId,
          userAgent: device.userAgent || null,
          lastIp: device.lastIp || null,
        });
      }
    }
    if (changed) this.save();
    return revoked;
  }

  authenticateDevice(token: unknown, now = Date.now()): DeviceRecord | null {
    if (typeof token !== 'string' || token.length < 16) return null;
    const tokenHash = hash(token);
    for (const device of Object.values(this.state.devices)) {
      if (device.expiresAt <= now) continue;
      if (!equalHash(device.tokenHash, tokenHash)) continue;
      device.lastSeenAt = nowIso(now);
      device.expiresAt = now + this.deviceTtlMs;
      const lastSaveAt = this.lastDeviceSaveAt.get(device.deviceId) || 0;
      if (now - lastSaveAt >= 60 * 1000) {
        this.lastDeviceSaveAt.set(device.deviceId, now);
        this.save();
      }
      return { ...device };
    }
    return null;
  }

  cleanup(now = Date.now()): { removedDevices: number; removedPairings: number } {
    let removedDevices = 0;
    for (const [deviceId, device] of Object.entries(this.state.devices)) {
      if (!device || device.expiresAt <= now) {
        delete this.state.devices[deviceId];
        this.lastDeviceSaveAt.delete(deviceId);
        removedDevices += 1;
      }
    }
    let removedPairings = 0;
    for (const [code, pairing] of this.pairings.entries()) {
      if (pairing.expiresAt <= now) {
        this.pairings.delete(code);
        removedPairings += 1;
      }
    }
    if (removedDevices) this.save();
    return { removedDevices, removedPairings };
  }

  deviceCount(): number {
    return Object.keys(this.state.devices).length;
  }
}

export { AuthStore };

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Device authentication.
 *
 * The bearer token is a high-entropy secret shown to the client exactly once (on device
 * registration/rotation). We persist ONLY its SHA-256 hash, so a database read cannot
 * recover a usable credential. The raw APNs token and the device UUID are NEVER used as
 * authentication — a push token is not a secret and a UUID has no entropy (finding 3).
 */

export interface DeviceCredential {
  /** Opaque secret returned to the client once; never stored in the clear. */
  token: string;
  /** Stored server-side. */
  tokenHash: string;
}

/** Generate a new 256-bit device bearer token and its hash. */
export function generateDeviceCredential(): DeviceCredential {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: hashToken(token) };
}

/** SHA-256 hex of a token. Deterministic; used for lookup and comparison. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Constant-time comparison of a presented token against a stored hash. */
export function verifyToken(presentedToken: string, storedHash: string): boolean {
  const presentedHash = hashToken(presentedToken);
  const a = Buffer.from(presentedHash, 'hex');
  const b = Buffer.from(storedHash, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface DeviceRecord {
  id: string;
  tokenHash: string;
  apnsToken: string;
  environment: 'sandbox' | 'production';
  revokedAt: number | null;
}

/**
 * In-memory device registry with credential rotation and revocation. The Postgres-backed
 * repository stores the same shape (devices.auth_token_hash, revoked_at). Lookups are by
 * token hash so a raw token never needs to be stored or logged.
 */
export class InMemoryDeviceStore {
  private readonly byId = new Map<string, DeviceRecord>();
  private readonly idByHash = new Map<string, string>();
  private seq = 0;

  /** Register a new device; returns the record and the one-time bearer token. */
  register(params: {
    apnsToken: string;
    environment: 'sandbox' | 'production';
    now: number;
  }): { record: DeviceRecord; token: string } {
    const cred = generateDeviceCredential();
    this.seq += 1;
    const record: DeviceRecord = {
      id: `dev_${this.seq}`,
      tokenHash: cred.tokenHash,
      apnsToken: params.apnsToken,
      environment: params.environment,
      revokedAt: null,
    };
    this.byId.set(record.id, record);
    this.idByHash.set(record.tokenHash, record.id);
    return { record, token: cred.token };
  }

  /** Resolve a presented bearer token to a live (non-revoked) device, or null. */
  authenticate(bearerToken: string): DeviceRecord | null {
    const id = this.idByHash.get(hashToken(bearerToken));
    if (id === undefined) return null;
    const record = this.byId.get(id);
    if (record === undefined || record.revokedAt !== null) return null;
    return record;
  }

  /** Issue a fresh credential for a device, invalidating the previous one. */
  rotate(deviceId: string): string {
    const record = this.byId.get(deviceId);
    if (record === undefined) throw new Error(`Unknown device ${deviceId}`);
    this.idByHash.delete(record.tokenHash);
    const cred = generateDeviceCredential();
    record.tokenHash = cred.tokenHash;
    record.revokedAt = null;
    this.idByHash.set(record.tokenHash, record.id);
    return cred.token;
  }

  /** Revoke a device's credential; subsequent authentication fails. */
  revoke(deviceId: string, now: number): void {
    const record = this.byId.get(deviceId);
    if (record === undefined) return;
    record.revokedAt = now;
  }
}

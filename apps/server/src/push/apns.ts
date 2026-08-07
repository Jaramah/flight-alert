import { readFileSync } from 'node:fs';
import { createPrivateKey, sign as cryptoSign, type KeyObject } from 'node:crypto';
import type { AppConfig } from '../config/config.ts';
import type { AlertEvent } from '../domain/alerts/types.ts';

export type ApnsEnvironment = 'sandbox' | 'production';

/** APNs host per environment. TestFlight/App Store builds use production; dev uses sandbox. */
export const APNS_HOSTS: Record<ApnsEnvironment, string> = {
  sandbox: 'https://api.sandbox.push.apple.com',
  production: 'https://api.push.apple.com',
};

/** A push target: the device's APNs token AND the environment it registered under. */
export interface PushTarget {
  token: string;
  environment: ApnsEnvironment;
}

export interface PushResult {
  ok: boolean;
  /** APNs status (200 ok, 410 token gone → prune). 0 signals a network/timeout failure. */
  status: number;
  reason?: string;
}

/**
 * APNs sender. The environment travels WITH each target, not as a single global setting,
 * because a server can hold both sandbox (dev) and production (TestFlight) devices at once
 * and each must be routed to the correct host (finding 6).
 */
export interface PushSender {
  send(target: PushTarget, alert: AlertEvent): Promise<PushResult>;
}

/**
 * No-op sender for tests/dev ONLY. It always "succeeds", which would mask a broken pipe in
 * production, so it is never selected implicitly — it requires an explicit opt-in
 * (config.apns.allowNoop) so a real deployment cannot silently drop pushes (finding 5).
 */
export class NoopPushSender implements PushSender {
  async send(_target: PushTarget, _alert: AlertEvent): Promise<PushResult> {
    return { ok: true, status: 200 };
  }
}

/**
 * Real APNs sender (skeleton — implemented in Phase 1). Uses token-based auth: a short-lived
 * ES256 JWT signed with the Apple `.p8` key, POSTed over HTTP/2 to the per-target host.
 */
export class ApnsPushSender implements PushSender {
  private readonly config: AppConfig;

  constructor(config: AppConfig) {
    this.config = config;
  }

  async send(target: PushTarget, _alert: AlertEvent): Promise<PushResult> {
    const host = APNS_HOSTS[target.environment];
    // TODO(Phase 1): sign ES256 JWT from the .p8, POST `${host}/3/device/${target.token}`.
    throw new Error(`ApnsPushSender.send not yet implemented (Phase 1). Would POST to ${host}.`);
  }
}

/**
 * Load an APNs `.p8` private key and confirm it is USABLE for signing — not merely present.
 * Verifies the file is readable, parses as a PKCS#8 EC key on the P-256 curve (what ES256
 * APNs JWTs require), and can actually produce a signature. Throws a descriptive error on
 * any failure so unusable key material fails at startup, not at first push (finding 6).
 */
export function loadAndVerifyApnsKey(keyPath: string): KeyObject {
  let pem: string;
  try {
    pem = readFileSync(keyPath, 'utf8');
  } catch (err) {
    throw new Error(`APNs key not readable at ${keyPath}: ${err instanceof Error ? err.message : err}`);
  }

  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem, format: 'pem' });
  } catch (err) {
    throw new Error(`APNs key at ${keyPath} is not a valid PEM private key: ${err instanceof Error ? err.message : err}`);
  }

  if (key.asymmetricKeyType !== 'ec') {
    throw new Error(`APNs key at ${keyPath} must be an EC key, got ${key.asymmetricKeyType ?? 'unknown'}.`);
  }
  const curve = key.asymmetricKeyDetails?.namedCurve;
  if (curve !== 'prime256v1') {
    throw new Error(`APNs key at ${keyPath} must be on P-256 (prime256v1), got ${curve ?? 'unknown'}.`);
  }

  // Prove signing works (ES256 = ECDSA P-256 + SHA-256, IEEE-P1363 encoding for JWT).
  try {
    cryptoSign('sha256', Buffer.from('apns-key-usability-probe'), { key, dsaEncoding: 'ieee-p1363' });
  } catch (err) {
    throw new Error(`APNs key at ${keyPath} could not sign: ${err instanceof Error ? err.message : err}`);
  }
  return key;
}

/**
 * Select the push sender. Fails fast: if APNs is not fully configured and the explicit test
 * opt-in is off, this THROWS rather than returning a silent no-op (finding 5).
 */
export function createPushSender(config: AppConfig): PushSender {
  if (config.apns.configured) return new ApnsPushSender(config);
  if (config.apns.allowNoop) return new NoopPushSender();
  throw new Error(
    'APNs is not fully configured (need APNS_KEY_PATH, APNS_KEY_ID, APNS_TEAM_ID, ' +
      'APNS_BUNDLE_ID). Set them, or set APNS_ALLOW_NOOP=1 to explicitly allow the no-op ' +
      'sender in dev/test.',
  );
}

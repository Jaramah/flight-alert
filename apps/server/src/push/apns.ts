import { readFileSync } from 'node:fs';
import { connect as http2Connect, constants as H2 } from 'node:http2';
import { createPrivateKey, sign as cryptoSign, type KeyObject } from 'node:crypto';
import type { AppConfig } from '../config/config.ts';
import type { AlertEvent } from '../domain/alerts/types.ts';
import { ApnsJwtProvider } from './apnsJwt.ts';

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

export interface ApnsSenderOptions {
  /** Inject a pre-loaded key (tests) instead of reading APNS_KEY_PATH. */
  keyOverride?: KeyObject;
  /** Override the APNs base URL (tests point this at a local mock server). */
  hostOverride?: string;
  /** Clock injection for deterministic JWT `iat` in tests. */
  nowSec?: () => number;
  /** Per-request timeout (ms). */
  timeoutMs?: number;
}

/** Show only the last 4 chars of a device token; never log the whole token or any key. */
function redactToken(token: string): string {
  return token.length <= 4 ? '****' : `…${token.slice(-4)}`;
}

/**
 * Real APNs sender: token-based auth (ES256 JWT signed with the `.p8` P-256 key) over HTTP/2.
 *
 * Security: the JWT, the private key, and the full device token are NEVER logged; error
 * strings carry only the APNs status/reason and a redacted token suffix. The environment
 * travels with each target, selecting the sandbox vs production host.
 */
export class ApnsPushSender implements PushSender {
  private readonly config: AppConfig;
  private readonly opts: ApnsSenderOptions;
  private readonly nowSec: () => number;
  private key: KeyObject | null;
  private jwt: ApnsJwtProvider | null = null;

  constructor(config: AppConfig, opts: ApnsSenderOptions = {}) {
    this.config = config;
    this.opts = opts;
    this.key = opts.keyOverride ?? null;
    this.nowSec = opts.nowSec ?? (() => Math.floor(Date.now() / 1000));
  }

  private jwtProvider(): ApnsJwtProvider {
    if (this.jwt === null) {
      if (this.key === null) {
        if (this.config.apns.keyPath === null) throw new Error('APNS_KEY_PATH is not set');
        this.key = loadAndVerifyApnsKey(this.config.apns.keyPath);
      }
      if (this.config.apns.keyId === null || this.config.apns.teamId === null) {
        throw new Error('APNS_KEY_ID and APNS_TEAM_ID are required');
      }
      this.jwt = new ApnsJwtProvider(this.key, this.config.apns.keyId, this.config.apns.teamId);
    }
    return this.jwt;
  }

  async send(target: PushTarget, alert: AlertEvent): Promise<PushResult> {
    const base = this.opts.hostOverride ?? APNS_HOSTS[target.environment];
    const token = this.jwtProvider().token(this.nowSec());
    const body = JSON.stringify({
      aps: { alert: { title: alert.title, body: alert.body }, sound: 'default' },
      flightId: alert.flightId,
      type: alert.type,
    });

    return new Promise<PushResult>((resolve) => {
      const client = http2Connect(base);
      let settled = false;
      const done = (r: PushResult): void => {
        if (settled) return;
        settled = true;
        client.close();
        resolve(r);
      };
      client.on('error', (err) => done({ ok: false, status: 0, reason: `connect: ${err.message}` }));

      const req = client.request({
        [H2.HTTP2_HEADER_METHOD]: 'POST',
        [H2.HTTP2_HEADER_PATH]: `/3/device/${target.token}`,
        'apns-topic': this.config.apns.bundleId,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'apns-expiration': String(this.nowSec() + 3600),
        authorization: `bearer ${token}`,
        'content-type': 'application/json',
      });
      req.setTimeout(this.opts.timeoutMs ?? 10_000, () => {
        req.close();
        done({ ok: false, status: 0, reason: 'request timeout' });
      });

      let status = 0;
      let data = '';
      req.on('response', (headers) => {
        status = Number(headers[H2.HTTP2_HEADER_STATUS] ?? 0);
      });
      req.on('data', (chunk) => { data += chunk; });
      req.on('end', () => {
        let reason: string | undefined;
        if (status !== 200 && data.length > 0) {
          try { reason = (JSON.parse(data) as { reason?: string }).reason; } catch { /* non-JSON */ }
        }
        // Redacted context only — no token/key/JWT.
        const ctx = `apns ${status} ${reason ?? ''} device=${redactToken(target.token)}`.trim();
        done({ ok: status === 200, status, reason: status === 200 ? undefined : ctx });
      });
      req.on('error', (err) => done({ ok: false, status: 0, reason: `request: ${err.message}` }));
      req.end(body);
    });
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

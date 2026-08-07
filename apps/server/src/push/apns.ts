import type { AppConfig } from '../config/config.ts';
import type { AlertEvent } from '../domain/alerts/types.ts';

export interface PushResult {
  ok: boolean;
  /** APNs status code (200 ok, 410 = token gone → prune device). */
  status: number;
  reason?: string;
}

/**
 * APNs sender interface. The production implementation uses token-based auth (a JWT signed
 * with the Apple `.p8` key over HTTP/2). Kept behind an interface so the poller/alert
 * pipeline can be tested with a fake sender and no Apple credentials.
 */
export interface PushSender {
  send(deviceToken: string, alert: AlertEvent): Promise<PushResult>;
}

/** No-op sender for dev/tests: records nothing external, always succeeds. */
export class NoopPushSender implements PushSender {
  async send(_deviceToken: string, _alert: AlertEvent): Promise<PushResult> {
    return { ok: true, status: 200 };
  }
}

/**
 * Real APNs sender (skeleton). Implemented in Phase 1 ("prove the push pipe first").
 * Needs: APNS_KEY_PATH (.p8), APNS_KEY_ID, APNS_TEAM_ID, APNS_BUNDLE_ID. Builds a
 * short-lived ES256 JWT and POSTs to api.sandbox.push.apple.com / api.push.apple.com.
 */
export class ApnsPushSender implements PushSender {
  constructor(private readonly config: AppConfig) {}

  async send(_deviceToken: string, _alert: AlertEvent): Promise<PushResult> {
    if (this.config.apns.keyPath === null || this.config.apns.keyId === null) {
      throw new Error('APNs not configured: set APNS_KEY_PATH, APNS_KEY_ID, APNS_TEAM_ID.');
    }
    // TODO(Phase 1): sign ES256 JWT from the .p8 key and POST over HTTP/2.
    throw new Error('ApnsPushSender.send not yet implemented (Phase 1).');
  }
}

export function createPushSender(config: AppConfig): PushSender {
  return config.apns.keyPath === null
    ? new NoopPushSender()
    : new ApnsPushSender(config);
}

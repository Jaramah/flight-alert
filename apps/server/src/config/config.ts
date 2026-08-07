/** Centralized, validated configuration. Reads process.env once at startup. */

export interface AppConfig {
  port: number;
  logLevel: string;
  databaseUrl: string;
  provider: string;
  providerApiKey: string | null;
  providerBaseUrl: string | null;
  apns: {
    keyPath: string | null;
    keyId: string | null;
    teamId: string | null;
    bundleId: string;
    /** True when every field needed to actually send a push is present. */
    configured: boolean;
    /** Explicit opt-in to the no-op sender for dev/test (APNS_ALLOW_NOOP=1 or NODE_ENV=test). */
    allowNoop: boolean;
  };
  pollMaxConcurrency: number;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n)) throw new Error(`Env ${name} must be an integer, got "${raw}"`);
  return n;
}

function str(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw === undefined || raw.trim() === '' ? fallback : raw;
}

function optional(name: string): string | null {
  const raw = process.env[name];
  return raw === undefined || raw.trim() === '' ? null : raw;
}

function bool(name: string): boolean {
  const raw = process.env[name];
  if (raw === undefined) return false;
  return raw === '1' || raw.toLowerCase() === 'true';
}

export function loadConfig(): AppConfig {
  const keyPath = optional('APNS_KEY_PATH');
  const keyId = optional('APNS_KEY_ID');
  const teamId = optional('APNS_TEAM_ID');
  const bundleId = str('APNS_BUNDLE_ID', 'com.jarasoh.flightalert');
  const configured = keyPath !== null && keyId !== null && teamId !== null && bundleId.trim() !== '';
  const allowNoop = bool('APNS_ALLOW_NOOP') || process.env['NODE_ENV'] === 'test';

  // Fail fast: a real deployment must never fall back to a silent no-op sender (finding 5).
  if (!configured && !allowNoop) {
    throw new Error(
      'Incomplete APNs configuration: set APNS_KEY_PATH, APNS_KEY_ID, APNS_TEAM_ID, and ' +
        'APNS_BUNDLE_ID. To run without real pushes in dev/test, set APNS_ALLOW_NOOP=1.',
    );
  }

  // When configured, validate the Apple identifier formats (10-char alphanumeric) so a
  // malformed Key/Team ID fails at startup rather than at first push. Error is redacted —
  // it reports which field is malformed and its length, never the value.
  if (configured) {
    const idPattern = /^[A-Za-z0-9]{10}$/;
    if (keyId !== null && !idPattern.test(keyId)) {
      throw new Error(`APNS_KEY_ID must be 10 alphanumeric chars (got length ${keyId.length}).`);
    }
    if (teamId !== null && !idPattern.test(teamId)) {
      throw new Error(`APNS_TEAM_ID must be 10 alphanumeric chars (got length ${teamId.length}).`);
    }
    if (bundleId.trim() === '') {
      throw new Error('APNS_BUNDLE_ID must be a non-empty bundle identifier.');
    }
  }

  return {
    port: int('PORT', 8080),
    logLevel: str('LOG_LEVEL', 'info'),
    databaseUrl: str('DATABASE_URL', 'postgres://flightalert:flightalert@localhost:5432/flightalert'),
    provider: str('PROVIDER', 'mock'),
    providerApiKey: optional('PROVIDER_API_KEY'),
    providerBaseUrl: optional('PROVIDER_BASE_URL'),
    apns: { keyPath, keyId, teamId, bundleId, configured, allowNoop },
    pollMaxConcurrency: int('POLL_MAX_CONCURRENCY', 8),
  };
}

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
    environment: 'sandbox' | 'production';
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

export function loadConfig(): AppConfig {
  const environment = str('APNS_ENVIRONMENT', 'sandbox');
  if (environment !== 'sandbox' && environment !== 'production') {
    throw new Error(`APNS_ENVIRONMENT must be "sandbox" or "production", got "${environment}"`);
  }
  return {
    port: int('PORT', 8080),
    logLevel: str('LOG_LEVEL', 'info'),
    databaseUrl: str('DATABASE_URL', 'postgres://flightalert:flightalert@localhost:5432/flightalert'),
    provider: str('PROVIDER', 'mock'),
    providerApiKey: optional('PROVIDER_API_KEY'),
    providerBaseUrl: optional('PROVIDER_BASE_URL'),
    apns: {
      keyPath: optional('APNS_KEY_PATH'),
      keyId: optional('APNS_KEY_ID'),
      teamId: optional('APNS_TEAM_ID'),
      bundleId: str('APNS_BUNDLE_ID', 'com.example.flightalert'),
      environment,
    },
    pollMaxConcurrency: int('POLL_MAX_CONCURRENCY', 8),
  };
}

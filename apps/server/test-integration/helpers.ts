import pg from 'pg';
import { flightInstanceId, type NormalizedFlight } from '../src/domain/model.ts';

/** Connect to the disposable test cluster booted by scripts/run-integration.sh. */
export function makePool(): pg.Pool {
  const connectionString = process.env['DATABASE_URL'];
  if (connectionString === undefined) throw new Error('DATABASE_URL not set (run via npm run test:integration)');
  return new pg.Pool({ connectionString, max: 12 });
}

/** Clear all rows between tests. */
export async function resetDb(pool: pg.Pool): Promise<void> {
  await pool.query('TRUNCATE alerts, flight_states, subscriptions, flights, devices RESTART IDENTITY CASCADE');
}

interface FlightOverrides {
  sourceUpdatedAt?: string;
  sourceSequence?: number | null;
  status?: NormalizedFlight['status'];
  gate?: string | null;
  terminal?: string | null;
  delayMinutes?: number | null;
}

/** Build a normalized flight for the canonical BA286/SFO/2026-08-28 test instance. */
export function flight(o: FlightOverrides = {}): NormalizedFlight {
  const id = flightInstanceId('BA286', 'SFO', '2026-08-28');
  return {
    id,
    provider: 'mock',
    providerRef: `MOCK-${id}`,
    flightIata: 'BA286',
    flightIcao: null,
    airlineIata: 'BA',
    status: o.status ?? 'scheduled',
    departure: {
      airportIata: 'SFO',
      terminal: o.terminal ?? null,
      gate: o.gate ?? null,
      scheduledUtc: '2026-08-28T18:00:00.000Z',
      estimatedUtc: null,
      actualUtc: null,
      delayMinutes: o.delayMinutes ?? null,
      scheduledLocalDate: '2026-08-28',
      timezone: 'America/Los_Angeles',
    },
    arrival: {
      airportIata: 'LHR',
      terminal: null,
      gate: null,
      scheduledUtc: '2026-08-29T02:00:00.000Z',
      estimatedUtc: null,
      actualUtc: null,
      delayMinutes: null,
      scheduledLocalDate: '2026-08-28',
      timezone: 'Europe/London',
    },
    sourceUpdatedAt: o.sourceUpdatedAt ?? '2026-08-28T17:00:00.000Z',
    sourceSequence: o.sourceSequence ?? null,
    observedAt: o.sourceUpdatedAt ?? '2026-08-28T17:00:00.000Z',
  };
}

/** Seed a device + active subscription to the test flight; returns their ids. */
export async function seedDeviceAndSubscription(
  pool: pg.Pool,
  repo: import('../src/db/repository.ts').PgRepository,
): Promise<{ deviceId: string; subscriptionId: string }> {
  const { deviceId } = await repo.registerDevice('apns-token-1', 'production');
  const sub = await repo.createSubscription(deviceId, flight());
  return { deviceId, subscriptionId: sub.id };
}

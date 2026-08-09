/**
 * Pure mapping from AeroDataBox's Flight Status record to our vendor-agnostic
 * `NormalizedFlight`. Kept free of I/O so the field mapping — the part most likely to need
 * correcting after a live smoke test — is unit-testable against recorded fixtures.
 */

import {
  flightInstanceId,
  parseInstantMs,
  type Endpoint,
  type FlightStatus,
  type NormalizedFlight,
} from '../../../domain/model.ts';
import type { AdbFlight, AdbMovement, AdbTime } from './types.ts';

/**
 * AeroDataBox status vocabulary -> our normalized lifecycle. Keys are lowercased with
 * separators stripped so "En-Route"/"EnRoute"/"en route" all collapse to one entry.
 * Anything unrecognized becomes `unknown` (never guessed).
 */
const STATUS_MAP: Readonly<Record<string, FlightStatus>> = {
  unknown: 'unknown',
  expected: 'scheduled',
  scheduled: 'scheduled',
  checkin: 'scheduled',
  boarding: 'scheduled',
  gateclosed: 'scheduled',
  delayed: 'scheduled', // still pre-departure; becomes active once actually departed
  departed: 'active',
  enroute: 'active',
  approaching: 'active',
  arrived: 'landed',
  landed: 'landed',
  canceled: 'cancelled',
  cancelled: 'cancelled',
  canceleduncertain: 'cancelled',
  diverted: 'diverted',
};

export function mapStatus(raw: string | null | undefined): FlightStatus {
  if (raw === null || raw === undefined) return 'unknown';
  const key = raw.toLowerCase().replace(/[\s_-]/g, '');
  return STATUS_MAP[key] ?? 'unknown';
}

/**
 * Normalize an AeroDataBox instant string ("YYYY-MM-DD HH:mm[:ss][Z|±hh:mm]") to canonical
 * ISO-8601 UTC. AeroDataBox uses a space separator and often omits seconds; a bare time with
 * no zone is treated as UTC (its `utc` fields carry a trailing Z). Returns null if unparseable.
 */
export function normalizeInstant(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const m = trimmed
    .replace(' ', 'T')
    .match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2})?(Z|[+-]\d{2}:?\d{2})?$/);
  if (m === null) return null;
  const secs = m[2] ?? ':00';
  const zone = m[3] ?? 'Z';
  const ms = Date.parse(`${m[1]}${secs}${zone}`);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString();
}

function instantOf(t: AdbTime | null | undefined): string | null {
  return normalizeInstant(t?.utc);
}

/** Local service date (YYYY-MM-DD) from the local-with-offset string. */
function localDateOf(t: AdbTime | null | undefined): string | null {
  const raw = t?.local;
  if (raw === null || raw === undefined) return null;
  const m = raw.trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return m === null ? null : m[1]!;
}

/** Whole-minute difference (est - sched), positive = late. Null if either instant is absent. */
function delayMinutes(scheduledUtc: string | null, estimatedUtc: string | null): number | null {
  if (scheduledUtc === null || estimatedUtc === null) return null;
  return Math.round((parseInstantMs(estimatedUtc) - parseInstantMs(scheduledUtc)) / 60_000);
}

/**
 * Build one normalized `Endpoint`. Returns null when the essentials (airport IATA + scheduled
 * time) are missing, since the rest of the system requires them — the caller then skips the
 * whole flight rather than emit a half-populated record.
 */
function toEndpoint(m: AdbMovement | null | undefined, fallbackDate: string): Endpoint | null {
  if (m === null || m === undefined) return null;
  const airportIata = m.airport?.iata?.toUpperCase();
  const scheduledUtc = instantOf(m.scheduledTime);
  if (airportIata === undefined || airportIata === '' || scheduledUtc === null) return null;

  const estimatedUtc = instantOf(m.revisedTime) ?? instantOf(m.predictedTime);
  const actualUtc = instantOf(m.runwayTime);
  return {
    airportIata,
    terminal: m.terminal ?? null,
    gate: m.gate ?? null,
    scheduledUtc,
    estimatedUtc,
    actualUtc,
    delayMinutes: delayMinutes(scheduledUtc, estimatedUtc),
    scheduledLocalDate: localDateOf(m.scheduledTime) ?? fallbackDate,
    // Model requires a non-null timezone; fall back to UTC when the vendor omits it.
    timezone: m.airport?.timeZone ?? 'UTC',
  };
}

/** Collapse "BA 286" / "ba286" to canonical "BA286". */
export function normalizeFlightNumber(raw: string): string {
  return raw.replace(/\s+/g, '').toUpperCase();
}

/**
 * Map one AeroDataBox Flight Status record to a `NormalizedFlight`. Returns null when either
 * endpoint lacks the essentials (airport IATA / scheduled time), so callers can drop
 * un-usable records instead of surfacing partial data.
 *
 * @param raw        AeroDataBox flight record (both endpoints present).
 * @param observedAt ISO-8601 instant this backend fetched the data.
 */
export function normalizeFlight(raw: AdbFlight, observedAt: string): NormalizedFlight | null {
  const fallbackDate = localDateOf(raw.departure?.scheduledTime) ?? '';
  const departure = toEndpoint(raw.departure, fallbackDate);
  const arrival = toEndpoint(raw.arrival, fallbackDate);
  if (departure === null || arrival === null) return null;

  const flightIata = normalizeFlightNumber(raw.number);
  const airlineIata = raw.airline?.iata?.toUpperCase() ?? flightIata.slice(0, 2);
  const sourceUpdatedAt = normalizeInstant(raw.lastUpdatedUtc) ?? observedAt;

  return {
    id: flightInstanceId(flightIata, departure.airportIata, departure.scheduledLocalDate),
    provider: 'aerodatabox',
    // AeroDataBox exposes no stable per-flight id; callSign is the most stable reconciliation
    // handle it offers, falling back to number+date.
    providerRef: raw.callSign ?? `${flightIata}:${departure.scheduledLocalDate}`,
    flightIata,
    flightIcao: null,
    airlineIata,
    status: mapStatus(raw.status),
    departure,
    arrival,
    sourceUpdatedAt,
    // AeroDataBox provides no monotonic per-flight sequence; equal-timestamp snapshots are
    // resolved by the downstream stale-guard, not guessed here.
    sourceSequence: null,
    observedAt,
  };
}

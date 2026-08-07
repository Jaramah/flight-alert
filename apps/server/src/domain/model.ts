/**
 * Normalized, vendor-agnostic flight model.
 *
 * Every provider adapter maps its raw payload into these types, so nothing downstream
 * (alert engine, API, persistence) ever depends on a specific vendor's schema.
 */

/** Lifecycle status, normalized across providers. */
export type FlightStatus =
  | 'scheduled'
  | 'active' // departed / en route
  | 'landed'
  | 'cancelled'
  | 'diverted'
  | 'unknown';

/** Terminal statuses stop polling (after a short grace window). */
export const TERMINAL_STATUSES: ReadonlySet<FlightStatus> = new Set<FlightStatus>([
  'landed',
  'cancelled',
  'diverted',
]);

/** One end of a flight (departure or arrival). Instant fields are ISO-8601 UTC strings. */
export interface Endpoint {
  airportIata: string;
  terminal: string | null;
  gate: string | null;
  scheduledUtc: string;
  estimatedUtc: string | null;
  actualUtc: string | null;
  /** Positive = late. Null when unknown. */
  delayMinutes: number | null;
  /**
   * Local service date at this airport (YYYY-MM-DD, in `timezone`). This is the date a
   * traveller means — do NOT derive it from `scheduledUtc`, which can fall on a different
   * calendar day near timezone boundaries (finding 9). Providers supply it directly.
   */
  scheduledLocalDate: string;
  /** IANA timezone of this airport, e.g. "America/Los_Angeles". */
  timezone: string;
}

/**
 * A single normalized observation of a flight instance.
 *
 * `sourceUpdatedAt` is the vendor's own "last updated" timestamp for the data and is the
 * basis of the out-of-order/stale guard. `observedAt` is when WE fetched it.
 */
export interface NormalizedFlight {
  /** Our stable id: derived from flightIata + scheduled departure date + dep airport. */
  id: string;
  provider: string;
  /** The vendor's own identifier for this flight, kept for reconciliation. */
  providerRef: string;

  flightIata: string; // e.g. "BA286"
  flightIcao: string | null;
  airlineIata: string;

  status: FlightStatus;
  departure: Endpoint;
  arrival: Endpoint;

  /** Vendor's last-updated timestamp (ISO-8601 UTC). Primary ordering key. */
  sourceUpdatedAt: string;
  /**
   * Provider sequence / event id: a monotonically increasing integer from the vendor for
   * this flight, when the vendor supplies one. It is the ONLY thing that can order two
   * snapshots sharing the same `sourceUpdatedAt`; without it, equal-timestamp snapshots are
   * rejected rather than guessed (findings 3, 7, 8). Null when the vendor has no sequence.
   */
  sourceSequence: number | null;
  /** When this backend fetched the data (ISO-8601 UTC). */
  observedAt: string;
}

/** How a subscriber references a flight to search for it. */
export interface FlightSearchQuery {
  /** e.g. "BA286". Either flightNumber OR (from + to) must be present. */
  flightNumber?: string;
  from?: string; // departure airport IATA
  to?: string; // arrival airport IATA
  /** Local departure date, YYYY-MM-DD. */
  date: string;
}

/** How the poller re-fetches a known flight from the provider. */
export interface FlightRef {
  providerRef?: string;
  flightNumber?: string;
  departureAirport?: string;
  /** Local departure date, YYYY-MM-DD. */
  date: string;
}

/**
 * Compute the stable flight-instance id. Two observations of the same real-world flight
 * must produce the same id regardless of provider so subscriptions and state line up.
 */
export function flightInstanceId(
  flightIata: string,
  departureAirportIata: string,
  departureDate: string,
): string {
  return `${flightIata}:${departureAirportIata}:${departureDate}`.toUpperCase();
}

/**
 * Parse an ISO-8601 instant to epoch milliseconds, or throw. Comparing parsed instants
 * (not raw strings) makes ordering robust to equivalent representations that differ
 * textually — trailing offsets, fractional seconds, `Z` vs `+00:00` (finding 8).
 */
export function parseInstantMs(iso: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error(`Invalid ISO-8601 instant: "${iso}"`);
  return ms;
}

/** True iff `date` is a real calendar date in strict YYYY-MM-DD form (finding: date validation). */
export function isValidLocalDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split('-').map((n) => Number.parseInt(n, 10)) as [number, number, number];
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

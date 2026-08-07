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

/** One end of a flight (departure or arrival). All times are ISO-8601 UTC strings. */
export interface Endpoint {
  airportIata: string;
  terminal: string | null;
  gate: string | null;
  scheduledUtc: string;
  estimatedUtc: string | null;
  actualUtc: string | null;
  /** Positive = late. Null when unknown. */
  delayMinutes: number | null;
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

  /** Vendor's last-updated timestamp (ISO-8601 UTC). Drives out-of-order protection. */
  sourceUpdatedAt: string;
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

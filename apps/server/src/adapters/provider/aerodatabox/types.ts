/**
 * Minimal TypeScript shapes for the subset of the AeroDataBox v1 API this adapter reads.
 *
 * These mirror AeroDataBox's documented Flight Status (`/flights/number/...`) and airport
 * FIDS (`/flights/airports/...`) responses. Only the fields the adapter actually consumes are
 * typed; everything is optional/nullable because the vendor omits fields when data is unknown.
 *
 * NOTE: written against AeroDataBox's *documented* schema — this adapter has not yet been run
 * against a live key, so field presence/naming must be smoke-tested once a real key exists.
 */

/** AeroDataBox timestamps come as a pair: a UTC string and a local-with-offset string. */
export interface AdbTime {
  /** e.g. "2026-08-28 17:10Z" (space separator, seconds sometimes omitted). */
  utc?: string | null;
  /** e.g. "2026-08-28 18:10+01:00". */
  local?: string | null;
}

export interface AdbAirport {
  icao?: string | null;
  iata?: string | null;
  name?: string | null;
  /** IANA timezone, e.g. "Europe/London". */
  timeZone?: string | null;
}

export interface AdbAirline {
  name?: string | null;
  iata?: string | null;
  icao?: string | null;
}

export interface AdbAircraft {
  reg?: string | null;
  modeS?: string | null;
  model?: string | null;
}

/** One end of a flight (or, in FIDS, the "other" endpoint of a board entry). */
export interface AdbMovement {
  airport?: AdbAirport | null;
  scheduledTime?: AdbTime | null;
  revisedTime?: AdbTime | null;
  predictedTime?: AdbTime | null;
  runwayTime?: AdbTime | null;
  terminal?: string | null;
  gate?: string | null;
  quality?: string[] | null;
}

/** A Flight Status record from `/flights/number/{number}/{date}` — has both endpoints. */
export interface AdbFlight {
  number: string;
  callSign?: string | null;
  status?: string | null;
  codeshareStatus?: string | null;
  isCargo?: boolean;
  departure: AdbMovement;
  arrival: AdbMovement;
  airline?: AdbAirline | null;
  aircraft?: AdbAircraft | null;
  /** Vendor's own "data last updated" instant, e.g. "2026-08-28 16:00Z". */
  lastUpdatedUtc?: string | null;
}

/**
 * A single entry on an airport board from `/flights/airports/...`. Only the near-side
 * `movement` is present; `movement.airport` is the *other* endpoint (destination for a
 * departure board). The adapter reads only `number` + `movement.airport.iata` from these
 * to discover which flight numbers serve a route, then fetches each by number for the full
 * record — so the incomplete FIDS shape is never normalized directly.
 */
export interface AdbFidsItem {
  movement?: AdbMovement | null;
  number?: string | null;
  status?: string | null;
  airline?: AdbAirline | null;
  isCargo?: boolean;
}

export interface AdbFidsResponse {
  departures?: AdbFidsItem[] | null;
  arrivals?: AdbFidsItem[] | null;
}

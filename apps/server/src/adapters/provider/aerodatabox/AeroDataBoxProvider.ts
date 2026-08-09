/**
 * AeroDataBox implementation of the `FlightDataProvider` seam.
 *
 * Endpoints used (AeroDataBox v1):
 *  - `GET /flights/number/{number}/{date}`  — full both-ends status for a flight (search-by-
 *    number, and the per-flight poll). This is the authoritative record we normalize.
 *  - `GET /flights/airports/iata/{iata}/{fromLocal}/{toLocal}?direction=Departure` — a
 *    departure board, used ONLY to discover which flight numbers serve a route; each candidate
 *    is then fetched by number for the full record. FIDS entries are never normalized directly.
 *
 * Auth: RapidAPI hosts get `X-RapidAPI-Key` + `X-RapidAPI-Host`; any other base URL (direct
 * subscription / API.Market gateway) gets `x-api-key`. Both are configured via PROVIDER_API_KEY
 * and PROVIDER_BASE_URL.
 *
 * ⚠️ Written to AeroDataBox's *documented* schema; not yet exercised against a live key. The
 * field mapping (see ./normalize.ts), the FIDS board shape, and the direct-subscription auth
 * header are the three things to confirm in a live smoke test before production use.
 */

import type {
  FlightDataProvider,
  ProviderCapabilities,
} from '../FlightDataProvider.ts';
import type {
  FlightRef,
  FlightSearchQuery,
  NormalizedFlight,
} from '../../../domain/model.ts';
import type { AdbFidsResponse, AdbFlight } from './types.ts';
import { normalizeFlight, normalizeFlightNumber } from './normalize.ts';

const DEFAULT_BASE_URL = 'https://aerodatabox.p.rapidapi.com';
const DEFAULT_TIMEOUT_MS = 10_000;
/** Bound the per-route fan-out so an interactive search can't run away with API units. */
const MAX_ROUTE_CANDIDATES = 10;

export interface AeroDataBoxProviderOptions {
  apiKey: string;
  /** Defaults to the RapidAPI host. */
  baseUrl?: string | null;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Injectable clock returning an ISO-8601 UTC instant; defaults to real time. */
  now?: () => string;
  timeoutMs?: number;
}

/** Thrown for hard provider errors (rate limit, 5xx, network). Not-found is signalled by []/null. */
export class AeroDataBoxError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null) {
    super(message);
    this.name = 'AeroDataBoxError';
    this.status = status;
  }
}

export class AeroDataBoxProvider implements FlightDataProvider {
  readonly name = 'aerodatabox';
  readonly capabilities: ProviderCapabilities = {
    hasGate: true,
    hasTerminal: true,
    hasWebhooks: false,
    // Live status is refreshed on the order of a couple of minutes; poll cadence is ultimately
    // driven per-snapshot by the worker, this is only the default hint.
    freshnessSeconds: 120,
  };

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly host: string;
  private readonly useRapidApi: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => string;
  private readonly timeoutMs: number;

  constructor(opts: AeroDataBoxProviderOptions) {
    if (opts.apiKey.trim() === '') {
      throw new Error('AeroDataBoxProvider requires a non-empty apiKey (set PROVIDER_API_KEY).');
    }
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.host = new URL(this.baseUrl).host;
    this.useRapidApi = this.host.endsWith('rapidapi.com');
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? (() => new Date().toISOString());
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async search(query: FlightSearchQuery): Promise<NormalizedFlight[]> {
    if (query.flightNumber !== undefined) {
      return this.searchByNumber(query.flightNumber, query.date);
    }
    if (query.from !== undefined && query.to !== undefined) {
      return this.searchByRoute(query.from, query.to, query.date);
    }
    return [];
  }

  async fetch(ref: FlightRef): Promise<NormalizedFlight | null> {
    if (ref.flightNumber === undefined) return null;
    const candidates = await this.getByNumber(ref.flightNumber, ref.date);
    if (candidates.length === 0) return null;

    const wantAirport = ref.departureAirport?.toUpperCase();
    const wantRef = ref.providerRef;
    const match =
      candidates.find(
        (f) =>
          (wantRef === undefined || f.providerRef === wantRef) &&
          (wantAirport === undefined || f.departure.airportIata === wantAirport),
      ) ?? null;
    return match;
  }

  // --- internals -----------------------------------------------------------------

  private async searchByNumber(flightNumber: string, date: string): Promise<NormalizedFlight[]> {
    const flights = await this.getByNumber(flightNumber, date);
    // The number endpoint keys on date already, but guard against off-by-a-day instances.
    return flights.filter((f) => f.departure.scheduledLocalDate === date);
  }

  /**
   * Discover flight numbers departing `from` toward `to` on `date` via the airport board, then
   * fetch each by number for the authoritative record. Keeps a single normalization path.
   */
  private async searchByRoute(
    from: string,
    to: string,
    date: string,
  ): Promise<NormalizedFlight[]> {
    const toUpper = to.toUpperCase();
    const numbers = await this.discoverRouteNumbers(from, toUpper, date);

    const results: NormalizedFlight[] = [];
    const seen = new Set<string>();
    for (const number of numbers.slice(0, MAX_ROUTE_CANDIDATES)) {
      const flights = await this.getByNumber(number, date);
      for (const f of flights) {
        if (
          f.arrival.airportIata === toUpper &&
          f.departure.airportIata === from.toUpperCase() &&
          f.departure.scheduledLocalDate === date &&
          !seen.has(f.id)
        ) {
          seen.add(f.id);
          results.push(f);
        }
      }
    }
    return results;
  }

  /** Read the two 12h departure-board windows for the local day and collect matching numbers. */
  private async discoverRouteNumbers(
    from: string,
    toUpper: string,
    date: string,
  ): Promise<string[]> {
    // AeroDataBox caps each FIDS query at 12h, so a full local day needs two windows.
    const windows: Array<[string, string]> = [
      [`${date}T00:00`, `${date}T11:59`],
      [`${date}T12:00`, `${date}T23:59`],
    ];
    const numbers = new Set<string>();
    for (const [fromLocal, toLocal] of windows) {
      const path =
        `/flights/airports/iata/${encodeURIComponent(from)}/` +
        `${encodeURIComponent(fromLocal)}/${encodeURIComponent(toLocal)}`;
      const board = await this.get<AdbFidsResponse>(path, {
        direction: 'Departure',
        withCancelled: 'true',
        withCodeshared: 'false',
        withCargo: 'false',
        withPrivate: 'false',
        withLocation: 'false',
      });
      if (board === null) continue;
      for (const item of board.departures ?? []) {
        if (
          item.number != null &&
          item.movement?.airport?.iata?.toUpperCase() === toUpper
        ) {
          numbers.add(normalizeFlightNumber(item.number));
        }
      }
    }
    return [...numbers];
  }

  private async getByNumber(flightNumber: string, date: string): Promise<NormalizedFlight[]> {
    const number = normalizeFlightNumber(flightNumber);
    const path = `/flights/number/${encodeURIComponent(number)}/${encodeURIComponent(date)}`;
    const raw = await this.get<AdbFlight[]>(path, {
      withAircraftImage: 'false',
      withLocation: 'false',
    });
    if (raw === null) return [];
    const observedAt = this.now();
    const out: NormalizedFlight[] = [];
    for (const f of raw) {
      const norm = normalizeFlight(f, observedAt);
      if (norm !== null) out.push(norm);
    }
    return out;
  }

  /**
   * GET helper. Returns parsed JSON, or null for a 204/404 (treated as "no data"). Throws
   * `AeroDataBoxError` for rate limits (429), 5xx, and network/timeout failures.
   */
  private async get<T>(path: string, query: Record<string, string>): Promise<T | null> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(url, { headers: this.authHeaders(), signal: controller.signal });
    } catch (err) {
      throw new AeroDataBoxError(
        `AeroDataBox request failed: ${err instanceof Error ? err.message : String(err)}`,
        null,
      );
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 404 || res.status === 204) return null;
    if (!res.ok) {
      throw new AeroDataBoxError(`AeroDataBox responded ${res.status} for ${path}`, res.status);
    }
    return (await res.json()) as T;
  }

  private authHeaders(): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.useRapidApi) {
      headers['X-RapidAPI-Key'] = this.apiKey;
      headers['X-RapidAPI-Host'] = this.host;
    } else {
      headers['x-api-key'] = this.apiKey;
    }
    return headers;
  }
}

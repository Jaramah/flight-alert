import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AeroDataBoxProvider,
  AeroDataBoxError,
} from '../src/adapters/provider/aerodatabox/AeroDataBoxProvider.ts';
import {
  mapStatus,
  normalizeInstant,
  normalizeFlight,
  normalizeFlightNumber,
} from '../src/adapters/provider/aerodatabox/normalize.ts';
import type { AdbFlight } from '../src/adapters/provider/aerodatabox/types.ts';

const FIXED_NOW = '2026-08-28T17:30:00.000Z';

/** One complete AeroDataBox Flight Status record (documented shape). */
function ba286(overrides: Partial<AdbFlight> = {}): AdbFlight {
  return {
    number: 'BA 286',
    callSign: 'BAW286',
    status: 'EnRoute',
    codeshareStatus: 'IsOperator',
    isCargo: false,
    departure: {
      airport: { icao: 'KSFO', iata: 'SFO', name: 'San Francisco', timeZone: 'America/Los_Angeles' },
      scheduledTime: { utc: '2026-08-28 17:10Z', local: '2026-08-28 10:10-07:00' },
      revisedTime: { utc: '2026-08-28 17:25Z', local: '2026-08-28 10:25-07:00' },
      terminal: 'I',
      gate: 'A1',
      quality: ['Basic', 'Live'],
    },
    arrival: {
      airport: { icao: 'EGLL', iata: 'LHR', name: 'London Heathrow', timeZone: 'Europe/London' },
      scheduledTime: { utc: '2026-08-29 09:55Z', local: '2026-08-29 10:55+01:00' },
      revisedTime: { utc: '2026-08-29 10:05Z', local: '2026-08-29 11:05+01:00' },
      terminal: '5',
      gate: null,
      quality: ['Basic'],
    },
    airline: { name: 'British Airways', iata: 'BA', icao: 'BAW' },
    aircraft: { reg: 'G-XLEA', model: 'Airbus A380' },
    lastUpdatedUtc: '2026-08-28 17:00Z',
    ...overrides,
  };
}

/** A fake `fetch` that routes by pathname and records every request it saw. */
function fakeFetch(
  handler: (url: URL) => { status?: number; body?: unknown },
): { fn: typeof fetch; calls: Array<{ url: URL; headers: Headers }> } {
  const calls: Array<{ url: URL; headers: Headers }> = [];
  const fn = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, headers: new Headers(init?.headers) });
    const { status = 200, body = null } = handler(url);
    return new Response(status === 204 ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

function makeProvider(fn: typeof fetch, baseUrl?: string): AeroDataBoxProvider {
  return new AeroDataBoxProvider({
    apiKey: 'test-key',
    baseUrl: baseUrl ?? null,
    fetchImpl: fn,
    now: () => FIXED_NOW,
  });
}

// --- pure helpers -------------------------------------------------------------

test('normalizeInstant canonicalizes AeroDataBox space/second-less UTC strings', () => {
  assert.equal(normalizeInstant('2026-08-28 17:10Z'), '2026-08-28T17:10:00.000Z');
  assert.equal(normalizeInstant('2026-08-28 17:10:45Z'), '2026-08-28T17:10:45.000Z');
  assert.equal(normalizeInstant('2026-08-28 10:10-07:00'), '2026-08-28T17:10:00.000Z');
  assert.equal(normalizeInstant(null), null);
  assert.equal(normalizeInstant('   '), null);
  assert.equal(normalizeInstant('garbage'), null);
});

test('mapStatus collapses the AeroDataBox vocabulary to our lifecycle', () => {
  assert.equal(mapStatus('Expected'), 'scheduled');
  assert.equal(mapStatus('Boarding'), 'scheduled');
  assert.equal(mapStatus('Delayed'), 'scheduled');
  assert.equal(mapStatus('EnRoute'), 'active');
  assert.equal(mapStatus('En-Route'), 'active');
  assert.equal(mapStatus('Departed'), 'active');
  assert.equal(mapStatus('Arrived'), 'landed');
  assert.equal(mapStatus('Canceled'), 'cancelled');
  assert.equal(mapStatus('CanceledUncertain'), 'cancelled');
  assert.equal(mapStatus('Diverted'), 'diverted');
  assert.equal(mapStatus('something-new'), 'unknown');
  assert.equal(mapStatus(null), 'unknown');
});

test('normalizeFlightNumber strips spaces and upper-cases', () => {
  assert.equal(normalizeFlightNumber('ba 286'), 'BA286');
  assert.equal(normalizeFlightNumber('BA286'), 'BA286');
});

test('normalizeFlight maps a full record to the normalized model', () => {
  const f = normalizeFlight(ba286(), FIXED_NOW);
  assert.ok(f !== null);
  assert.equal(f.id, 'BA286:SFO:2026-08-28');
  assert.equal(f.provider, 'aerodatabox');
  assert.equal(f.providerRef, 'BAW286');
  assert.equal(f.flightIata, 'BA286');
  assert.equal(f.airlineIata, 'BA');
  assert.equal(f.flightIcao, null);
  assert.equal(f.status, 'active');
  assert.equal(f.sourceUpdatedAt, '2026-08-28T17:00:00.000Z');
  assert.equal(f.sourceSequence, null);
  assert.equal(f.observedAt, FIXED_NOW);

  assert.deepEqual(f.departure, {
    airportIata: 'SFO',
    terminal: 'I',
    gate: 'A1',
    scheduledUtc: '2026-08-28T17:10:00.000Z',
    estimatedUtc: '2026-08-28T17:25:00.000Z',
    actualUtc: null,
    delayMinutes: 15,
    scheduledLocalDate: '2026-08-28',
    timezone: 'America/Los_Angeles',
  });
  assert.equal(f.arrival.airportIata, 'LHR');
  assert.equal(f.arrival.gate, null);
  assert.equal(f.arrival.scheduledUtc, '2026-08-29T09:55:00.000Z');
  assert.equal(f.arrival.delayMinutes, 10);
  assert.equal(f.arrival.scheduledLocalDate, '2026-08-29');
});

test('normalizeFlight drops records missing airport IATA or scheduled time', () => {
  const noArrIata = ba286({
    arrival: { airport: { iata: null }, scheduledTime: { utc: '2026-08-29 09:55Z' } },
  });
  assert.equal(normalizeFlight(noArrIata, FIXED_NOW), null);

  const noDepTime = ba286({
    departure: { airport: { iata: 'SFO', timeZone: 'America/Los_Angeles' } },
  });
  assert.equal(normalizeFlight(noDepTime, FIXED_NOW), null);
});

test('normalizeFlight falls back to UTC timezone when the vendor omits it', () => {
  const f = normalizeFlight(
    ba286({
      departure: {
        airport: { iata: 'SFO' },
        scheduledTime: { utc: '2026-08-28 17:10Z', local: '2026-08-28 10:10-07:00' },
      },
    }),
    FIXED_NOW,
  );
  assert.ok(f !== null);
  assert.equal(f.departure.timezone, 'UTC');
});

// --- provider search / fetch --------------------------------------------------

test('search by flight number returns normalized candidates', async () => {
  const { fn, calls } = fakeFetch((url) => {
    if (url.pathname === '/flights/number/BA286/2026-08-28') return { body: [ba286()] };
    return { status: 404 };
  });
  const provider = makeProvider(fn);
  const results = await provider.search({ flightNumber: 'BA 286', date: '2026-08-28' });
  assert.equal(results.length, 1);
  assert.equal(results[0]!.id, 'BA286:SFO:2026-08-28');
  assert.equal(calls[0]!.url.searchParams.get('withLocation'), 'false');
});

test('search by number filters out instances on a different local date', async () => {
  const other = ba286({
    departure: {
      airport: { iata: 'SFO', timeZone: 'America/Los_Angeles' },
      scheduledTime: { utc: '2026-08-29 17:10Z', local: '2026-08-29 10:10-07:00' },
    },
  });
  const { fn } = fakeFetch(() => ({ body: [ba286(), other] }));
  const provider = makeProvider(fn);
  const results = await provider.search({ flightNumber: 'BA286', date: '2026-08-28' });
  assert.equal(results.length, 1);
  assert.equal(results[0]!.departure.scheduledLocalDate, '2026-08-28');
});

test('fetch selects the instance matching departure airport', async () => {
  const fromLax = ba286({
    departure: {
      airport: { iata: 'LAX', timeZone: 'America/Los_Angeles' },
      scheduledTime: { utc: '2026-08-28 18:10Z', local: '2026-08-28 11:10-07:00' },
    },
    callSign: 'BAW286L',
  });
  const { fn } = fakeFetch(() => ({ body: [ba286(), fromLax] }));
  const provider = makeProvider(fn);
  const snap = await provider.fetch({
    flightNumber: 'BA286',
    departureAirport: 'LAX',
    date: '2026-08-28',
  });
  assert.ok(snap !== null);
  assert.equal(snap.departure.airportIata, 'LAX');
  assert.equal(snap.providerRef, 'BAW286L');
});

test('fetch returns null when the flight is not found (404)', async () => {
  const { fn } = fakeFetch(() => ({ status: 404 }));
  const provider = makeProvider(fn);
  const snap = await provider.fetch({
    flightNumber: 'XX999',
    departureAirport: 'SFO',
    date: '2026-08-28',
  });
  assert.equal(snap, null);
});

test('route search discovers numbers via the board then fetches each by number', async () => {
  const { fn, calls } = fakeFetch((url) => {
    if (url.pathname.startsWith('/flights/airports/iata/SFO/')) {
      return {
        body: {
          departures: [
            { number: 'BA 286', movement: { airport: { iata: 'LHR' } }, status: 'Departed' },
            { number: 'UA 900', movement: { airport: { iata: 'JFK' } }, status: 'Expected' },
          ],
        },
      };
    }
    if (url.pathname === '/flights/number/BA286/2026-08-28') return { body: [ba286()] };
    return { status: 404 };
  });
  const provider = makeProvider(fn);
  const results = await provider.search({ from: 'SFO', to: 'LHR', date: '2026-08-28' });
  assert.equal(results.length, 1);
  assert.equal(results[0]!.arrival.airportIata, 'LHR');
  // Two board-window calls + one by-number call for the single LHR candidate (UA900/JFK skipped).
  const byNumberCalls = calls.filter((c) => c.url.pathname.startsWith('/flights/number/'));
  assert.equal(byNumberCalls.length, 1);
});

test('a rate-limit (429) surfaces as AeroDataBoxError', async () => {
  const { fn } = fakeFetch(() => ({ status: 429, body: { message: 'Too Many Requests' } }));
  const provider = makeProvider(fn);
  await assert.rejects(
    () => provider.search({ flightNumber: 'BA286', date: '2026-08-28' }),
    (err: unknown) => err instanceof AeroDataBoxError && err.status === 429,
  );
});

test('RapidAPI base URL sends X-RapidAPI headers; a direct base URL sends x-api-key', async () => {
  const rapid = fakeFetch(() => ({ body: [ba286()] }));
  await makeProvider(rapid.fn, 'https://aerodatabox.p.rapidapi.com').search({
    flightNumber: 'BA286',
    date: '2026-08-28',
  });
  assert.equal(rapid.calls[0]!.headers.get('x-rapidapi-key'), 'test-key');
  assert.equal(rapid.calls[0]!.headers.get('x-rapidapi-host'), 'aerodatabox.p.rapidapi.com');
  assert.equal(rapid.calls[0]!.headers.get('x-api-key'), null);

  const direct = fakeFetch(() => ({ body: [ba286()] }));
  await makeProvider(direct.fn, 'https://api.aerodatabox.com').search({
    flightNumber: 'BA286',
    date: '2026-08-28',
  });
  assert.equal(direct.calls[0]!.headers.get('x-api-key'), 'test-key');
  assert.equal(direct.calls[0]!.headers.get('x-rapidapi-key'), null);
});

test('constructor rejects an empty API key', () => {
  assert.throws(
    () => new AeroDataBoxProvider({ apiKey: '   ' }),
    /non-empty apiKey/,
  );
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextPollDelaySeconds } from '../src/polling/cadence.ts';
import type { NormalizedFlight } from '../src/domain/model.ts';

const DEP = '2026-08-28T18:00:00.000Z';

function flight(overrides: Partial<NormalizedFlight> = {}): NormalizedFlight {
  return {
    id: 'BA286:SFO:2026-08-28',
    provider: 'mock',
    providerRef: 'MOCK-1',
    flightIata: 'BA286',
    flightIcao: null,
    airlineIata: 'BA',
    status: 'scheduled',
    departure: {
      airportIata: 'SFO', terminal: null, gate: null,
      scheduledUtc: DEP, estimatedUtc: null, actualUtc: null, delayMinutes: null,
      scheduledLocalDate: '2026-08-28', timezone: 'America/Los_Angeles',
    },
    arrival: {
      airportIata: 'LHR', terminal: null, gate: null,
      scheduledUtc: '2026-08-29T02:00:00.000Z', estimatedUtc: null, actualUtc: null, delayMinutes: null,
      scheduledLocalDate: '2026-08-28', timezone: 'Europe/London',
    },
    sourceUpdatedAt: DEP,
    sourceSequence: null,
    observedAt: DEP,
    ...overrides,
  };
}

const at = (offsetMin: number) => Date.parse(DEP) + offsetMin * 60_000;

test('terminal flights stop polling', () => {
  assert.equal(nextPollDelaySeconds(flight({ status: 'landed' }), at(-60)), null);
  assert.equal(nextPollDelaySeconds(flight({ status: 'cancelled' }), at(-60)), null);
});

test('cadence tightens as departure approaches', () => {
  assert.equal(nextPollDelaySeconds(flight(), at(-48 * 60)), 6 * 60 * 60); // >24h out
  assert.equal(nextPollDelaySeconds(flight(), at(-6 * 60)), 60 * 60); // 6h out
  assert.equal(nextPollDelaySeconds(flight(), at(-30)), 7 * 60); // within 3h
});

test('en-route flights use the active cadence', () => {
  assert.equal(nextPollDelaySeconds(flight({ status: 'active' }), at(60)), 12 * 60);
});

test('estimated departure overrides scheduled for cadence', () => {
  // Scheduled is 6h out (would be hourly), but a large delay pushes estimated past 24h.
  const delayed = flight({
    departure: { ...flight().departure, estimatedUtc: '2026-08-30T18:00:00.000Z' },
  });
  assert.equal(nextPollDelaySeconds(delayed, at(-6 * 60)), 6 * 60 * 60);
});

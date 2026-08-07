import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockProvider } from '../src/adapters/provider/mock/MockProvider.ts';
import { InMemoryDedupeStore } from '../src/domain/alerts/dedupe.ts';
import { pollFlightOnce, initialAlertState } from '../src/polling/scheduler.ts';
import type { AlertType, FlightAlertState } from '../src/domain/alerts/types.ts';
import type { FlightRef } from '../src/domain/model.ts';

const REF: FlightRef = { flightNumber: 'BA286', departureAirport: 'SFO', date: '2026-08-28' };

test('mock provider search finds the scripted flight', async () => {
  const provider = new MockProvider();
  const byNumber = await provider.search({ flightNumber: 'BA286', date: '2026-08-28' });
  assert.equal(byNumber.length, 1);
  assert.equal(byNumber[0]!.flightIata, 'BA286');

  const byRoute = await provider.search({ from: 'SFO', to: 'LHR', date: '2026-08-28' });
  assert.equal(byRoute.length, 1);

  const wrongDate = await provider.search({ flightNumber: 'BA286', date: '2026-08-29' });
  assert.equal(wrongDate.length, 0);
});

test('polling the scripted timeline yields the four transitions in order, deduped', async () => {
  const provider = new MockProvider();
  const store = new InMemoryDedupeStore();
  let state: FlightAlertState = initialAlertState();
  const fired: AlertType[] = [];

  // Walk the whole scripted timeline plus two extra polls at the terminal state.
  for (let i = 0; i < 8; i++) {
    const result = await pollFlightOnce(provider, REF, state);
    assert.notEqual(result, null);
    state = result!.state;
    for (const alert of result!.alerts) {
      // Only count alerts that win the dedupe claim — mirrors the DB unique gate.
      if (store.claim(alert.dedupeKey)) fired.push(alert.type);
    }
  }

  assert.deepEqual(fired, [
    'DELAY',
    'GATE_CHANGE',
    'TERMINAL_CHANGE',
    'DELAY',
    'CANCELLATION',
  ]);
});

test('re-polling after the timeline ends produces no duplicate alerts', async () => {
  const provider = new MockProvider();
  const store = new InMemoryDedupeStore();
  let state: FlightAlertState = initialAlertState();
  let total = 0;

  for (let i = 0; i < 12; i++) {
    const result = await pollFlightOnce(provider, REF, state);
    state = result!.state;
    for (const alert of result!.alerts) if (store.claim(alert.dedupeKey)) total++;
  }
  assert.equal(total, 5, 'exactly five unique alerts across the whole timeline');
});

test('fetch returns null for an unknown flight', async () => {
  const provider = new MockProvider();
  const result = await pollFlightOnce(provider, { flightNumber: 'ZZ999', departureAirport: 'XXX', date: '2026-08-28' }, initialAlertState());
  assert.equal(result, null);
});

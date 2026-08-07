import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applySnapshot } from '../src/domain/alerts/engine.ts';
import { initialAlertState } from '../src/domain/alerts/types.ts';
import type { FlightStatus, NormalizedFlight } from '../src/domain/model.ts';

/** Build a snapshot with sensible defaults; override the salient fields per test. */
function snap(overrides: {
  sourceUpdatedAt: string;
  status?: FlightStatus;
  gate?: string | null;
  terminal?: string | null;
  delayMinutes?: number | null;
}): NormalizedFlight {
  return {
    id: 'BA286:SFO:2026-08-28',
    provider: 'mock',
    providerRef: 'MOCK-1',
    flightIata: 'BA286',
    flightIcao: null,
    airlineIata: 'BA',
    status: overrides.status ?? 'scheduled',
    departure: {
      airportIata: 'SFO',
      terminal: overrides.terminal ?? null,
      gate: overrides.gate ?? null,
      scheduledUtc: '2026-08-28T18:00:00.000Z',
      estimatedUtc: null,
      actualUtc: null,
      delayMinutes: overrides.delayMinutes ?? null,
    },
    arrival: {
      airportIata: 'LHR',
      terminal: null,
      gate: null,
      scheduledUtc: '2026-08-29T02:00:00.000Z',
      estimatedUtc: null,
      actualUtc: null,
      delayMinutes: null,
    },
    sourceUpdatedAt: overrides.sourceUpdatedAt,
    observedAt: overrides.sourceUpdatedAt,
  };
}

test('first snapshot with a gate/terminal is silent (calm first assignment)', () => {
  const r = applySnapshot(initialAlertState(), snap({
    sourceUpdatedAt: '2026-08-28T17:00:00.000Z',
    gate: 'A10',
    terminal: 'I',
  }));
  assert.equal(r.accepted, true);
  assert.deepEqual(r.alerts, []);
  assert.equal(r.state.lastNotifiedGate, 'A10');
  assert.equal(r.state.lastNotifiedTerminal, 'I');
});

test('gate change from a known gate fires exactly one GATE_CHANGE', () => {
  const first = applySnapshot(initialAlertState(), snap({
    sourceUpdatedAt: '2026-08-28T17:00:00.000Z',
    gate: 'A10',
  }));
  const second = applySnapshot(first.state, snap({
    sourceUpdatedAt: '2026-08-28T17:10:00.000Z',
    gate: 'A15',
  }));
  assert.equal(second.alerts.length, 1);
  assert.equal(second.alerts[0]!.type, 'GATE_CHANGE');
  assert.equal(second.alerts[0]!.data.gate, 'A15');
});

test('terminal change fires TERMINAL_CHANGE', () => {
  const first = applySnapshot(initialAlertState(), snap({
    sourceUpdatedAt: '2026-08-28T17:00:00.000Z',
    terminal: 'I',
  }));
  const second = applySnapshot(first.state, snap({
    sourceUpdatedAt: '2026-08-28T17:10:00.000Z',
    terminal: 'G',
  }));
  assert.equal(second.alerts.length, 1);
  assert.equal(second.alerts[0]!.type, 'TERMINAL_CHANGE');
});

test('sub-threshold delay is silent; crossing a step fires DELAY', () => {
  let state = initialAlertState();
  const small = applySnapshot(state, snap({ sourceUpdatedAt: '2026-08-28T17:00:00.000Z', delayMinutes: 5 }));
  assert.deepEqual(small.alerts, [], '5 min delay should not alert');
  state = small.state;

  const big = applySnapshot(state, snap({ sourceUpdatedAt: '2026-08-28T17:10:00.000Z', delayMinutes: 20 }));
  assert.equal(big.alerts.length, 1);
  assert.equal(big.alerts[0]!.type, 'DELAY');
  state = big.state;

  // 20 -> 25 stays in the same 15-min bucket: no repeat alert.
  const creep = applySnapshot(state, snap({ sourceUpdatedAt: '2026-08-28T17:20:00.000Z', delayMinutes: 25 }));
  assert.deepEqual(creep.alerts, [], '20->25 should not re-alert');
  state = creep.state;

  // 25 -> 40 crosses into the next bucket: alert again.
  const worse = applySnapshot(state, snap({ sourceUpdatedAt: '2026-08-28T17:30:00.000Z', delayMinutes: 40 }));
  assert.equal(worse.alerts.length, 1);
  assert.equal(worse.alerts[0]!.type, 'DELAY');
});

test('cancellation fires once and is not repeated', () => {
  const first = applySnapshot(initialAlertState(), snap({
    sourceUpdatedAt: '2026-08-28T17:00:00.000Z',
    status: 'cancelled',
  }));
  assert.equal(first.alerts.length, 1);
  assert.equal(first.alerts[0]!.type, 'CANCELLATION');

  const second = applySnapshot(first.state, snap({
    sourceUpdatedAt: '2026-08-28T17:10:00.000Z',
    status: 'cancelled',
  }));
  assert.deepEqual(second.alerts, [], 'cancellation must not re-fire');
});

test('out-of-order / stale snapshot is rejected and produces no alerts', () => {
  const first = applySnapshot(initialAlertState(), snap({
    sourceUpdatedAt: '2026-08-28T17:10:00.000Z',
    gate: 'A10',
  }));
  // A stale snapshot (older sourceUpdatedAt) that "changes" the gate must be ignored.
  const stale = applySnapshot(first.state, snap({
    sourceUpdatedAt: '2026-08-28T17:05:00.000Z',
    gate: 'A99',
  }));
  assert.equal(stale.accepted, false);
  assert.deepEqual(stale.alerts, []);
  assert.equal(stale.state.lastNotifiedGate, 'A10', 'stale data must not mutate state');
});

test('equal watermark timestamp is treated as stale (idempotent redelivery)', () => {
  const first = applySnapshot(initialAlertState(), snap({
    sourceUpdatedAt: '2026-08-28T17:10:00.000Z',
    gate: 'A10',
  }));
  const same = applySnapshot(first.state, snap({
    sourceUpdatedAt: '2026-08-28T17:10:00.000Z',
    gate: 'A15',
  }));
  assert.equal(same.accepted, false);
});

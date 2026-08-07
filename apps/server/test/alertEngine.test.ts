import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applySnapshot } from '../src/domain/alerts/engine.ts';
import { initialAlertState } from '../src/domain/alerts/types.ts';
import type { FlightStatus, NormalizedFlight } from '../src/domain/model.ts';

/** Build a snapshot with sensible defaults; override the salient fields per test. */
function snap(overrides: {
  sourceUpdatedAt: string;
  sourceSequence?: number | null;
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
    sourceUpdatedAt: overrides.sourceUpdatedAt,
    sourceSequence: overrides.sourceSequence ?? null,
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

test('equal timestamp WITHOUT a provider sequence is rejected (cannot prove order)', () => {
  const first = applySnapshot(initialAlertState(), snap({
    sourceUpdatedAt: '2026-08-28T17:10:00.000Z',
    sourceSequence: null,
    gate: 'A10',
  }));
  // Same instant, no sequence to prove recency → rejected even though the gate "changed".
  const same = applySnapshot(first.state, snap({
    sourceUpdatedAt: '2026-08-28T17:10:00.000Z',
    sourceSequence: null,
    gate: 'A15',
  }));
  assert.equal(same.accepted, false);
  assert.deepEqual(same.alerts, []);
  assert.equal(same.state.lastNotifiedGate, 'A10', 'state must not regress');
});

test('equal timestamp with a STRICTLY GREATER sequence is applied', () => {
  const first = applySnapshot(initialAlertState(), snap({
    sourceUpdatedAt: '2026-08-28T17:10:00.000Z',
    sourceSequence: 5,
    gate: 'A10',
  }));
  const next = applySnapshot(first.state, snap({
    sourceUpdatedAt: '2026-08-28T17:10:00.000Z',
    sourceSequence: 6,
    gate: 'A15',
  }));
  assert.equal(next.accepted, true);
  assert.equal(next.alerts[0]!.type, 'GATE_CHANGE');
});

test('replay A@T → B@T → A@T cannot regress state (lower/equal sequence rejected)', () => {
  const a = applySnapshot(initialAlertState(), snap({ sourceUpdatedAt: '2026-08-28T17:10:00.000Z', sourceSequence: 1, gate: 'A10' }));
  const b = applySnapshot(a.state, snap({ sourceUpdatedAt: '2026-08-28T17:10:00.000Z', sourceSequence: 2, gate: 'A15' }));
  assert.equal(b.accepted, true);
  // Replaying the earlier A@T (sequence 1) must be rejected — no regression.
  const replay = applySnapshot(b.state, snap({ sourceUpdatedAt: '2026-08-28T17:10:00.000Z', sourceSequence: 1, gate: 'A10' }));
  assert.equal(replay.accepted, false);
  assert.equal(replay.state.lastNotifiedGate, 'A15');
});

test('offset and Z representations of the same instant are treated equal', () => {
  const first = applySnapshot(initialAlertState(), snap({
    sourceUpdatedAt: '2026-08-28T17:10:00.000Z',
    sourceSequence: 1,
    gate: 'A10',
  }));
  // Same instant via +00:00 offset, equal sequence → rejected (equal, not greater).
  const eq = applySnapshot(first.state, snap({
    sourceUpdatedAt: '2026-08-28T17:10:00.000+00:00',
    sourceSequence: 1,
    gate: 'A15',
  }));
  assert.equal(eq.accepted, false, 'equal instant + equal sequence is not an advance');
});

test('durable observation_version increments once per accepted snapshot', () => {
  let s = initialAlertState();
  assert.equal(s.observationVersion, 0);
  s = applySnapshot(s, snap({ sourceUpdatedAt: '2026-08-28T17:00:00.000Z', gate: 'A10' })).state;
  assert.equal(s.observationVersion, 1);
  s = applySnapshot(s, snap({ sourceUpdatedAt: '2026-08-28T17:05:00.000Z', gate: 'A15' })).state;
  assert.equal(s.observationVersion, 2);
  // A rejected (stale) snapshot does NOT bump the version.
  const stale = applySnapshot(s, snap({ sourceUpdatedAt: '2026-08-28T17:01:00.000Z', gate: 'A20' }));
  assert.equal(stale.accepted, false);
  assert.equal(stale.state.observationVersion, 2);
});

test('cancellation precedence: a cancelled snapshot emits only CANCELLATION', () => {
  // Establish a known gate/terminal, then a snapshot that both cancels AND moves gate+terminal.
  const first = applySnapshot(initialAlertState(), snap({
    sourceUpdatedAt: '2026-08-28T17:00:00.000Z',
    gate: 'A10',
    terminal: 'I',
  }));
  const cancelled = applySnapshot(first.state, snap({
    sourceUpdatedAt: '2026-08-28T17:10:00.000Z',
    status: 'cancelled',
    gate: 'B20',
    terminal: 'G',
    delayMinutes: 45,
  }));
  assert.equal(cancelled.alerts.length, 1, 'only the cancellation should fire');
  assert.equal(cancelled.alerts[0]!.type, 'CANCELLATION');
});

test('recurring gate A10 -> A15 -> A10 notifies on every change', () => {
  let s = applySnapshot(initialAlertState(), snap({ sourceUpdatedAt: '2026-08-28T17:00:00.000Z', gate: 'A10' })).state;
  const r1 = applySnapshot(s, snap({ sourceUpdatedAt: '2026-08-28T17:05:00.000Z', gate: 'A15' }));
  s = r1.state;
  const r2 = applySnapshot(s, snap({ sourceUpdatedAt: '2026-08-28T17:10:00.000Z', gate: 'A10' }));
  assert.equal(r1.alerts.length, 1);
  assert.equal(r2.alerts.length, 1, 'return to A10 must still notify (finding 2)');
  assert.notEqual(r1.alerts[0]!.dedupeKey, r2.alerts[0]!.dedupeKey, 'distinct occurrences → distinct keys');
});

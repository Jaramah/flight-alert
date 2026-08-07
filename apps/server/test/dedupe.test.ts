import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dedupeKey, InMemoryDedupeStore } from '../src/domain/alerts/dedupe.ts';

const T1 = '2026-08-28T17:00:00.000Z';
const T2 = '2026-08-28T17:05:00.000Z';

test('same occurrence (same token) yields the same key', () => {
  const a = dedupeKey('BA286:SFO:2026-08-28', 'GATE_CHANGE', 'A10>A15', T1);
  const b = dedupeKey('BA286:SFO:2026-08-28', 'GATE_CHANGE', 'A10>A15', T1);
  assert.equal(a, b);
});

test('the same salient value at a different occurrence yields a different key', () => {
  // Return to A10 at a later observation must NOT collide with the first A10 (finding 2).
  const first = dedupeKey('BA286:SFO:2026-08-28', 'GATE_CHANGE', 'A15>A10', T1);
  const later = dedupeKey('BA286:SFO:2026-08-28', 'GATE_CHANGE', 'A15>A10', T2);
  assert.notEqual(first, later);
});

test('store claims a key once, then blocks redelivery', () => {
  const store = new InMemoryDedupeStore();
  const key = dedupeKey('BA286:SFO:2026-08-28', 'CANCELLATION', 'cancelled', T1);
  assert.equal(store.claim(key), true, 'first claim wins → send');
  assert.equal(store.claim(key), false, 'second claim loses → skip');
  assert.equal(store.has(key), true);
});

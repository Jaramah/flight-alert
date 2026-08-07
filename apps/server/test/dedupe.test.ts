import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dedupeKey, InMemoryDedupeStore } from '../src/domain/alerts/dedupe.ts';

test('same occurrence (same durable version) yields the same key', () => {
  const a = dedupeKey('BA286:SFO:2026-08-28', 'GATE_CHANGE', 'A10>A15', 2);
  const b = dedupeKey('BA286:SFO:2026-08-28', 'GATE_CHANGE', 'A10>A15', 2);
  assert.equal(a, b);
});

test('the same salient value at a different version yields a different key', () => {
  // Return to A10 at a later observation must NOT collide with the first A10 (finding 2).
  const first = dedupeKey('BA286:SFO:2026-08-28', 'GATE_CHANGE', 'A15>A10', 2);
  const later = dedupeKey('BA286:SFO:2026-08-28', 'GATE_CHANGE', 'A15>A10', 7);
  assert.notEqual(first, later);
});

test('store claims a key once, then blocks redelivery', () => {
  const store = new InMemoryDedupeStore();
  const key = dedupeKey('BA286:SFO:2026-08-28', 'CANCELLATION', 'cancelled', 3);
  assert.equal(store.claim(key), true, 'first claim wins → send');
  assert.equal(store.claim(key), false, 'second claim loses → skip');
  assert.equal(store.has(key), true);
});

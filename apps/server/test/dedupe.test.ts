import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dedupeKey, InMemoryDedupeStore } from '../src/domain/alerts/dedupe.ts';

test('dedupeKey is stable for the same logical transition', () => {
  const a = dedupeKey('BA286:SFO:2026-08-28', 'GATE_CHANGE', 'A15');
  const b = dedupeKey('BA286:SFO:2026-08-28', 'GATE_CHANGE', 'A15');
  assert.equal(a, b);
});

test('a different salient value yields a different key', () => {
  const a = dedupeKey('BA286:SFO:2026-08-28', 'GATE_CHANGE', 'A15');
  const b = dedupeKey('BA286:SFO:2026-08-28', 'GATE_CHANGE', 'A16');
  assert.notEqual(a, b);
});

test('store claims a key once, then blocks redelivery', () => {
  const store = new InMemoryDedupeStore();
  const key = dedupeKey('BA286:SFO:2026-08-28', 'CANCELLATION', 'cancelled');
  assert.equal(store.claim(key), true, 'first claim wins → send');
  assert.equal(store.claim(key), false, 'second claim loses → skip');
  assert.equal(store.has(key), true);
});

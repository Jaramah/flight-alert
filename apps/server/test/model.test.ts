import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flightInstanceId } from '../src/domain/model.ts';

test('flightInstanceId is stable and case-insensitive', () => {
  const a = flightInstanceId('ba286', 'sfo', '2026-08-28');
  const b = flightInstanceId('BA286', 'SFO', '2026-08-28');
  assert.equal(a, b);
  assert.equal(a, 'BA286:SFO:2026-08-28');
});

test('flightInstanceId distinguishes date and airport', () => {
  assert.notEqual(
    flightInstanceId('BA286', 'SFO', '2026-08-28'),
    flightInstanceId('BA286', 'SFO', '2026-08-29'),
  );
  assert.notEqual(
    flightInstanceId('BA286', 'SFO', '2026-08-28'),
    flightInstanceId('BA286', 'LHR', '2026-08-28'),
  );
});

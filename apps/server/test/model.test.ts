import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flightInstanceId, isValidLocalDate, parseInstantMs } from '../src/domain/model.ts';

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

test('isValidLocalDate rejects impossible and malformed dates', () => {
  assert.equal(isValidLocalDate('2026-08-28'), true);
  assert.equal(isValidLocalDate('2026-02-29'), false, 'not a leap year');
  assert.equal(isValidLocalDate('2024-02-29'), true, 'leap year');
  assert.equal(isValidLocalDate('2026-13-01'), false);
  assert.equal(isValidLocalDate('2026-00-10'), false);
  assert.equal(isValidLocalDate('2026-08-32'), false);
  assert.equal(isValidLocalDate('2026-8-28'), false, 'must be zero-padded');
  assert.equal(isValidLocalDate('garbage'), false);
});

test('parseInstantMs parses equivalent representations to the same instant and throws on junk', () => {
  assert.equal(
    parseInstantMs('2026-08-28T17:10:00.000Z'),
    parseInstantMs('2026-08-28T17:10:00.000+00:00'),
  );
  assert.equal(parseInstantMs('2026-08-28T18:10:00.000+01:00'), parseInstantMs('2026-08-28T17:10:00.000Z'));
  assert.throws(() => parseInstantMs('not-a-date'), /Invalid ISO-8601/);
});

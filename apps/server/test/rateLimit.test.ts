import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FixedWindowRateLimiter } from '../src/api/rateLimit.ts';

test('allows up to the quota, then blocks within the window', () => {
  const rl = new FixedWindowRateLimiter(3, 1000);
  assert.equal(rl.allow('ip', 0), true);
  assert.equal(rl.allow('ip', 100), true);
  assert.equal(rl.allow('ip', 200), true);
  assert.equal(rl.allow('ip', 300), false, 'fourth in-window is blocked');
});

test('resets after the window elapses', () => {
  const rl = new FixedWindowRateLimiter(1, 1000);
  assert.equal(rl.allow('ip', 0), true);
  assert.equal(rl.allow('ip', 500), false);
  assert.equal(rl.allow('ip', 1000), true, 'new window');
});

test('keys are independent', () => {
  const rl = new FixedWindowRateLimiter(1, 1000);
  assert.equal(rl.allow('a', 0), true);
  assert.equal(rl.allow('b', 0), true);
  assert.equal(rl.allow('a', 0), false);
});

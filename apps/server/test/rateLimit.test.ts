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

test('map stays bounded: expired keys are pruned as new ones arrive', () => {
  const rl = new FixedWindowRateLimiter(5, 1000, 100);
  // 500 distinct keys within one window would exceed the cap without eviction.
  for (let i = 0; i < 500; i++) rl.allow(`k${i}`, 0);
  assert.ok(rl.size() <= 100, `size bounded by maxKeys, got ${rl.size()}`);

  // Advance past the window; new keys prune the now-expired ones.
  for (let i = 0; i < 50; i++) rl.allow(`n${i}`, 5000);
  assert.ok(rl.size() <= 100, `still bounded after window turnover, got ${rl.size()}`);
});

test('prune removes only fully-elapsed windows, keeping live keys', () => {
  const rl = new FixedWindowRateLimiter(5, 1000, 10_000);
  rl.allow('old', 0);
  rl.allow('live', 900);
  rl.prune(1000); // 'old' window [0,1000) elapsed; 'live' [900,1900) still active
  assert.equal(rl.size(), 1);
  assert.equal(rl.allow('live', 1000), true); // still tracked, still under quota
});

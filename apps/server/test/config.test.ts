import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config/config.ts';
import {
  APNS_HOSTS,
  ApnsPushSender,
  NoopPushSender,
  createPushSender,
} from '../src/push/apns.ts';

const APNS_KEYS = [
  'APNS_KEY_PATH',
  'APNS_KEY_ID',
  'APNS_TEAM_ID',
  'APNS_BUNDLE_ID',
  'APNS_ALLOW_NOOP',
  'NODE_ENV',
];

/** Run `fn` with a clean APNs-related env, then restore. */
function withEnv(overrides: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const k of APNS_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  try {
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fn();
  } finally {
    for (const k of APNS_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test('loadConfig fails fast when APNs is incomplete and noop is not opted in (finding 5)', () => {
  withEnv({}, () => {
    assert.throws(() => loadConfig(), /Incomplete APNs configuration/);
  });
});

test('APNS_ALLOW_NOOP=1 permits startup without full APNs config', () => {
  withEnv({ APNS_ALLOW_NOOP: '1' }, () => {
    const cfg = loadConfig();
    assert.equal(cfg.apns.configured, false);
    assert.equal(cfg.apns.allowNoop, true);
    assert.ok(createPushSender(cfg) instanceof NoopPushSender);
  });
});

test('a fully-configured APNs env selects the real sender', () => {
  withEnv(
    {
      APNS_KEY_PATH: '/tmp/AuthKey_TEST.p8',
      APNS_KEY_ID: 'ABC1234567',
      APNS_TEAM_ID: 'TEAM123456',
      APNS_BUNDLE_ID: 'com.jarasoh.flightalert',
    },
    () => {
      const cfg = loadConfig();
      assert.equal(cfg.apns.configured, true);
      assert.ok(createPushSender(cfg) instanceof ApnsPushSender);
    },
  );
});

test('APNs hosts route sandbox and production distinctly (finding 6)', () => {
  assert.equal(APNS_HOSTS.sandbox, 'https://api.sandbox.push.apple.com');
  assert.equal(APNS_HOSTS.production, 'https://api.push.apple.com');
  assert.notEqual(APNS_HOSTS.sandbox, APNS_HOSTS.production);
});

test('createPushSender never returns a silent noop when unconfigured', () => {
  withEnv({ APNS_ALLOW_NOOP: '1' }, () => {
    const cfg = loadConfig();
    // Force the "not configured, not allowed" branch explicitly.
    const strict = { ...cfg, apns: { ...cfg.apns, allowNoop: false } };
    assert.throws(() => createPushSender(strict), /not fully configured/);
  });
});

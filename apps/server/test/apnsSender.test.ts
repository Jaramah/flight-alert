import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Http2Server, constants as H2 } from 'node:http2';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { ApnsPushSender } from '../src/push/apns.ts';
import type { AppConfig } from '../src/config/config.ts';
import type { AlertEvent } from '../src/domain/alerts/types.ts';

const alert: AlertEvent = {
  flightId: 'BA286:SFO:2026-08-28',
  type: 'GATE_CHANGE',
  dedupeKey: 'k',
  title: 'Gate changed to B12',
  body: 'BA286 now departs from gate B12.',
  data: {},
};

function configWith(key: KeyObject): AppConfig {
  return {
    port: 0, logLevel: 'silent', databaseUrl: '', provider: 'mock',
    providerApiKey: null, providerBaseUrl: null,
    apns: { keyPath: null, keyId: 'KEY1234567', teamId: 'TEAM123456', bundleId: 'com.jarasoh.flightalert', configured: true, allowNoop: false },
    pollMaxConcurrency: 8,
  };
}

/** Spin a cleartext HTTP/2 server that impersonates APNs and returns a scripted status. */
function mockApns(handler: (path: string, headers: Record<string, string | undefined>, body: string) => { status: number; body?: string }) {
  return new Promise<{ server: Http2Server; url: string; lastRequest: () => { path: string; headers: Record<string, string | undefined> } | null }>((resolve) => {
    let last: { path: string; headers: Record<string, string | undefined> } | null = null;
    const server = createServer((req, res) => {
      let data = '';
      req.on('data', (c) => { data += c; });
      req.on('end', () => {
        const path = String(req.headers[H2.HTTP2_HEADER_PATH]);
        last = { path, headers: req.headers as Record<string, string | undefined> };
        const out = handler(path, req.headers as Record<string, string | undefined>, data);
        res.writeHead(out.status, { 'content-type': 'application/json' });
        res.end(out.body ?? '');
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}`, lastRequest: () => last });
    });
  });
}

function makeSender(url: string) {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return new ApnsPushSender(configWith(privateKey), { keyOverride: privateKey, hostOverride: url, nowSec: () => 1_700_000_000 });
}

test('builds the correct APNs request: path, topic, and bearer auth', async () => {
  const mock = await mockApns(() => ({ status: 200 }));
  try {
    const sender = makeSender(mock.url);
    const res = await sender.send({ token: 'devicetoken123', environment: 'sandbox' }, alert);
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    const req = mock.lastRequest()!;
    assert.equal(req.path, '/3/device/devicetoken123');
    assert.equal(req.headers['apns-topic'], 'com.jarasoh.flightalert');
    assert.equal(req.headers['apns-push-type'], 'alert');
    assert.match(String(req.headers['authorization']), /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  } finally {
    mock.server.close();
  }
});

test('maps a 410 (bad token) to a non-ok result for pruning', async () => {
  const mock = await mockApns(() => ({ status: 410, body: JSON.stringify({ reason: 'Unregistered' }) }));
  try {
    const res = await makeSender(mock.url).send({ token: 'goneToken', environment: 'production' }, alert);
    assert.equal(res.ok, false);
    assert.equal(res.status, 410);
    assert.match(res.reason ?? '', /Unregistered/);
    assert.doesNotMatch(res.reason ?? '', /goneToken/, 'full device token is redacted');
  } finally {
    mock.server.close();
  }
});

test('surfaces a 429 (too many requests) as a retryable status', async () => {
  const mock = await mockApns(() => ({ status: 429, body: JSON.stringify({ reason: 'TooManyRequests' }) }));
  try {
    const res = await makeSender(mock.url).send({ token: 't', environment: 'sandbox' }, alert);
    assert.equal(res.status, 429);
    assert.equal(res.ok, false);
  } finally {
    mock.server.close();
  }
});

test('a connection failure returns status 0 (retryable), not a throw', async () => {
  // Point at a closed port.
  const sender = makeSender('http://127.0.0.1:1');
  const res = await sender.send({ token: 't', environment: 'sandbox' }, alert);
  assert.equal(res.status, 0);
  assert.equal(res.ok, false);
});

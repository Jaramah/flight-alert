import { createServer, type Http2Server } from 'node:http2';
import { generateKeyPairSync } from 'node:crypto';
import { ApnsPushSender } from '../src/push/apns.ts';
import type { AppConfig } from '../src/config/config.ts';

export interface MockApns {
  server: Http2Server;
  url: string;
  /** Number of push requests received. */
  count: () => number;
}

/** A cleartext HTTP/2 server impersonating APNs; `respond` decides the status per request. */
export function startMockApns(respond: () => { status: number; body?: string }): Promise<MockApns> {
  return new Promise((resolve) => {
    let count = 0;
    const server = createServer((req, res) => {
      let data = '';
      req.on('data', (c) => { data += c; });
      req.on('end', () => {
        count += 1;
        const out = respond();
        res.writeHead(out.status, { 'content-type': 'application/json' });
        res.end(out.body ?? '');
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}`, count: () => count });
    });
  });
}

/** Build an ApnsPushSender pointed at a mock URL (or a closed port to force a network failure). */
export function mockSender(url: string): ApnsPushSender {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const config = {
    port: 0, logLevel: 'silent', databaseUrl: '', provider: 'mock',
    providerApiKey: null, providerBaseUrl: null,
    apns: { keyPath: null, keyId: 'KEY1234567', teamId: 'TEAM123456', bundleId: 'com.jarasoh.flightalert', configured: true, allowNoop: false },
    pollMaxConcurrency: 8,
  } satisfies AppConfig;
  return new ApnsPushSender(config, { keyOverride: privateKey, hostOverride: url, nowSec: () => 1_700_000_000 });
}

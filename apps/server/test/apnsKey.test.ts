import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAndVerifyApnsKey } from '../src/push/apns.ts';

function writeKey(dir: string, name: string, namedCurve: string): string {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  const path = join(dir, name);
  writeFileSync(path, pem);
  return path;
}

test('a valid P-256 PKCS#8 key parses and signs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apnskey-'));
  try {
    const path = writeKey(dir, 'AuthKey_OK.p8', 'prime256v1');
    const key = loadAndVerifyApnsKey(path);
    assert.equal(key.asymmetricKeyType, 'ec');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a wrong-curve key is rejected (usability, not just presence)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apnskey-'));
  try {
    const path = writeKey(dir, 'AuthKey_384.p8', 'secp384r1');
    assert.throws(() => loadAndVerifyApnsKey(path), /P-256/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a non-EC (RSA) key is rejected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apnskey-'));
  try {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const path = join(dir, 'AuthKey_RSA.p8');
    writeFileSync(path, pem);
    assert.throws(() => loadAndVerifyApnsKey(path), /must be an EC key/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unreadable path is rejected', () => {
  assert.throws(() => loadAndVerifyApnsKey('/nonexistent/AuthKey_NOPE.p8'), /not readable/);
});

test('garbage file content is rejected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apnskey-'));
  try {
    const path = join(dir, 'AuthKey_JUNK.p8');
    writeFileSync(path, 'not a pem key');
    assert.throws(() => loadAndVerifyApnsKey(path), /not a valid PEM/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

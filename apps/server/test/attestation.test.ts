import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FailClosedAttestationVerifier,
  createAttestationVerifier,
} from '../src/api/attestation.ts';

const input = {
  apnsToken: 'tok',
  environment: 'production' as const,
  keyId: 'k',
  attestationBase64: 'a',
  challenge: 'c',
};

test('the production verifier fails closed (rejects by default)', async () => {
  const v = new FailClosedAttestationVerifier();
  const r = await v.verify(input);
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /not configured|unavailable/i);
});

test('createAttestationVerifier returns the fail-closed verifier (no permissive default)', async () => {
  const v = createAttestationVerifier();
  assert.equal((await v.verify(input)).ok, false);
});

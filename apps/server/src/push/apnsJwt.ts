import { sign as cryptoSign, type KeyObject } from 'node:crypto';

/** APNs requires the provider JWT to be refreshed at least hourly; refresh well before that. */
export const APNS_JWT_MAX_AGE_SEC = 50 * 60;

const b64url = (input: Buffer | string): string =>
  Buffer.from(input).toString('base64url');

/**
 * Build an APNs provider-authentication JWT (ES256). Header carries the key id (`kid`);
 * claims carry the team id (`iss`) and issued-at (`iat`). Signed with the `.p8` P-256 key
 * using IEEE-P1363 encoding, as APNs requires. Pure and deterministic given `nowSec`.
 */
export function buildApnsJwt(params: {
  key: KeyObject;
  keyId: string;
  teamId: string;
  nowSec: number;
}): string {
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: params.keyId }));
  const payload = b64url(JSON.stringify({ iss: params.teamId, iat: params.nowSec }));
  const signingInput = `${header}.${payload}`;
  const signature = cryptoSign('sha256', Buffer.from(signingInput), {
    key: params.key,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${b64url(signature)}`;
}

/**
 * Caches the provider JWT and rebuilds it only when it ages past the refresh threshold —
 * APNs recommends reusing a token rather than minting one per request.
 */
export class ApnsJwtProvider {
  private readonly key: KeyObject;
  private readonly keyId: string;
  private readonly teamId: string;
  private cached: { jwt: string; iatSec: number } | null = null;

  constructor(key: KeyObject, keyId: string, teamId: string) {
    this.key = key;
    this.keyId = keyId;
    this.teamId = teamId;
  }

  token(nowSec: number): string {
    if (this.cached !== null && nowSec - this.cached.iatSec < APNS_JWT_MAX_AGE_SEC) {
      return this.cached.jwt;
    }
    const jwt = buildApnsJwt({ key: this.key, keyId: this.keyId, teamId: this.teamId, nowSec });
    this.cached = { jwt, iatSec: nowSec };
    return jwt;
  }
}

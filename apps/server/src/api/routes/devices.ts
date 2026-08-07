import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DeviceRow, PgRepository } from '../../db/repository.ts';
import type { AttestationVerifier } from '../attestation.ts';
import { FixedWindowRateLimiter } from '../rateLimit.ts';

/** How long a recovery challenge is valid. */
const CHALLENGE_TTL_MS = 5 * 60_000;

/** Extract and verify the bearer token, returning the device or sending 401. */
export async function requireDevice(
  repo: PgRepository,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<DeviceRow | null> {
  const header = request.headers.authorization;
  if (header === undefined || !header.startsWith('Bearer ')) {
    await reply.status(401).send({ error: 'missing bearer token' });
    return null;
  }
  const device = await repo.authenticate(header.slice('Bearer '.length).trim());
  if (device === null) {
    await reply.status(401).send({ error: 'invalid or revoked token' });
    return null;
  }
  return device;
}

interface RegisterBody {
  apnsToken?: string;
  environment?: string;
}

/** Device registration + credential lifecycle. */
export async function registerDeviceRoutes(
  app: FastifyInstance,
  repo: PgRepository,
  attestation: AttestationVerifier,
): Promise<void> {
  // Abuse boundary on the one unauthenticated write: cap registrations per client per window.
  const limiter = new FixedWindowRateLimiter(20, 60_000);
  // Recovery is more sensitive → a stricter per-client window.
  const recoveryLimiter = new FixedWindowRateLimiter(5, 60_000);

  app.post<{ Body: RegisterBody }>('/v1/devices', async (request, reply) => {
    if (!limiter.allow(request.ip, Date.now())) {
      return reply.status(429).send({ error: 'too many registrations; retry later' });
    }
    const { apnsToken, environment } = request.body ?? {};
    if (apnsToken === undefined || apnsToken.trim() === '') {
      return reply.status(400).send({ error: 'apnsToken is required' });
    }
    if (environment !== 'sandbox' && environment !== 'production') {
      return reply.status(400).send({ error: 'environment must be "sandbox" or "production"' });
    }
    const { deviceId, bearerToken, created } = await repo.registerDevice(apnsToken, environment);
    if (!created) {
      // Known device: do NOT hand a fresh bearer to an unauthenticated caller. Recovery of
      // a lost bearer requires the authenticated rotate endpoint (or a genuinely new APNs
      // token, which registers as a new device).
      return reply.status(409).send({
        deviceId,
        error: 'device already registered; use authenticated POST /v1/devices/rotate to refresh the bearer',
      });
    }
    return reply.status(201).send({ deviceId, deviceToken: bearerToken });
  });

  // Rotate this device's bearer (requires the current one).
  app.post('/v1/devices/rotate', async (request, reply) => {
    const device = await requireDevice(repo, request, reply);
    if (device === null) return reply;
    const deviceToken = await repo.rotateDevice(device.id);
    return reply.send({ deviceToken });
  });

  // Revoke this device's bearer.
  app.post('/v1/devices/revoke', async (request, reply) => {
    const device = await requireDevice(repo, request, reply);
    if (device === null) return reply;
    await repo.revokeDevice(device.id);
    return reply.status(204).send();
  });

  // --- Attestation-gated lost-bearer recovery ---

  // Step 1: obtain a single-use challenge to attest over. Only for a KNOWN device.
  app.post<{ Body: RegisterBody }>('/v1/devices/recover/challenge', async (request, reply) => {
    if (!recoveryLimiter.allow(request.ip, Date.now())) {
      return reply.status(429).send({ error: 'too many recovery attempts; retry later' });
    }
    const { apnsToken, environment } = request.body ?? {};
    if (apnsToken === undefined || (environment !== 'sandbox' && environment !== 'production')) {
      return reply.status(400).send({ error: 'apnsToken and environment are required' });
    }
    if (!(await repo.deviceExists(apnsToken, environment))) {
      await repo.logRecoveryEvent({ apnsToken, environment, outcome: 'rejected', reason: 'unknown device', clientIp: request.ip });
      return reply.status(404).send({ error: 'no device registered for this token' });
    }
    const challenge = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS).toISOString();
    await repo.createRecoveryChallenge({ challenge, apnsToken, environment, expiresAt });
    await repo.logRecoveryEvent({ apnsToken, environment, outcome: 'issued_challenge', clientIp: request.ip });
    return reply.status(201).send({ challenge, expiresInSeconds: CHALLENGE_TTL_MS / 1000 });
  });

  // Step 2: prove app-instance attestation over the challenge; on success, atomically revoke
  // the old credential and issue exactly one new bearer. Fails closed if attestation cannot
  // be verified (the production verifier rejects by default).
  app.post<{ Body: RegisterBody & { keyId?: string; attestationBase64?: string; challenge?: string } }>(
    '/v1/devices/recover',
    async (request, reply) => {
      if (!recoveryLimiter.allow(request.ip, Date.now())) {
        return reply.status(429).send({ error: 'too many recovery attempts; retry later' });
      }
      const { apnsToken, environment, keyId, attestationBase64, challenge } = request.body ?? {};
      if (
        apnsToken === undefined || (environment !== 'sandbox' && environment !== 'production') ||
        keyId === undefined || attestationBase64 === undefined || challenge === undefined
      ) {
        return reply.status(400).send({ error: 'apnsToken, environment, keyId, attestationBase64, challenge are required' });
      }

      const verdict = await attestation.verify({ apnsToken, environment, keyId, attestationBase64, challenge });
      if (!verdict.ok) {
        await repo.logRecoveryEvent({ apnsToken, environment, outcome: 'rejected', reason: verdict.reason ?? 'attestation failed', clientIp: request.ip });
        return reply.status(403).send({ error: verdict.reason ?? 'attestation verification failed' });
      }

      // The SUCCESS audit is written inside recoverWithChallenge's transaction (atomic with
      // challenge consumption + rotation). Only the rejection audit is a separate write.
      const result = await repo.recoverWithChallenge({ challenge, apnsToken, environment, clientIp: request.ip });
      if (!result.ok) {
        await repo.logRecoveryEvent({ apnsToken, environment, outcome: 'rejected', reason: result.reason, clientIp: request.ip });
        return reply.status(409).send({ error: result.reason });
      }
      return reply.status(200).send({ deviceId: result.deviceId, deviceToken: result.bearerToken });
    },
  );
}

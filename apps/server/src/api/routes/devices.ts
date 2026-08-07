import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DeviceRow, PgRepository } from '../../db/repository.ts';
import { FixedWindowRateLimiter } from '../rateLimit.ts';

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
export async function registerDeviceRoutes(app: FastifyInstance, repo: PgRepository): Promise<void> {
  // Abuse boundary on the one unauthenticated write: cap registrations per client per window.
  const limiter = new FixedWindowRateLimiter(20, 60_000);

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
}

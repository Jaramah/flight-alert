import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DeviceRow, PgRepository } from '../../db/repository.ts';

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
  // Registration bootstraps the credential, so it is the one unauthenticated write.
  app.post<{ Body: RegisterBody }>('/v1/devices', async (request, reply) => {
    const { apnsToken, environment } = request.body ?? {};
    if (apnsToken === undefined || apnsToken.trim() === '') {
      return reply.status(400).send({ error: 'apnsToken is required' });
    }
    if (environment !== 'sandbox' && environment !== 'production') {
      return reply.status(400).send({ error: 'environment must be "sandbox" or "production"' });
    }
    const { deviceId, bearerToken } = await repo.registerDevice(apnsToken, environment);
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

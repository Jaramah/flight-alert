import type { FastifyInstance } from 'fastify';
import type { FlightDataProvider } from '../../adapters/provider/FlightDataProvider.ts';
import type { PgRepository } from '../../db/repository.ts';
import { isValidLocalDate } from '../../domain/model.ts';
import { requireDevice } from './devices.ts';

interface CreateBody {
  flightNumber?: string;
  from?: string;
  date?: string;
}

/**
 * Subscription CRUD, all scoped to the authenticated device. Creating a subscription
 * resolves the flight via the provider adapter (so we persist a real normalized flight),
 * then upserts flight + subscription atomically in the repository.
 */
export async function registerSubscriptionRoutes(
  app: FastifyInstance,
  repo: PgRepository,
  provider: FlightDataProvider,
): Promise<void> {
  app.post<{ Body: CreateBody }>('/v1/subscriptions', async (request, reply) => {
    const device = await requireDevice(repo, request, reply);
    if (device === null) return reply;

    const { flightNumber, from, date } = request.body ?? {};
    if (date === undefined || !isValidLocalDate(date)) {
      return reply.status(400).send({ error: 'date must be a valid local departure date (YYYY-MM-DD)' });
    }
    if (flightNumber === undefined && from === undefined) {
      return reply.status(400).send({ error: 'flightNumber or from is required' });
    }

    const candidates = await provider.search(
      flightNumber !== undefined ? { flightNumber, date } : { from: from!, to: '', date },
    );
    const flight = candidates[0];
    if (flight === undefined) {
      return reply.status(404).send({ error: 'no matching flight found' });
    }

    const subscription = await repo.createSubscription(device.id, flight);
    return reply.status(201).send({ subscription, flight });
  });

  app.get('/v1/subscriptions', async (request, reply) => {
    const device = await requireDevice(repo, request, reply);
    if (device === null) return reply;
    const subscriptions = await repo.listSubscriptions(device.id);
    return reply.send({ subscriptions });
  });

  app.delete<{ Params: { id: string } }>('/v1/subscriptions/:id', async (request, reply) => {
    const device = await requireDevice(repo, request, reply);
    if (device === null) return reply;
    const removed = await repo.deactivateSubscription(device.id, request.params.id);
    return removed ? reply.status(204).send() : reply.status(404).send({ error: 'not found' });
  });
}

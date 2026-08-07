import type { FastifyInstance } from 'fastify';

/**
 * Device & subscription routes (skeleton — Phase 2).
 *
 * These require the Postgres-backed repositories, so they are registered as documented
 * stubs for now. The contract is fixed here so the iOS client can be built against it:
 *
 *   POST   /v1/devices              { apnsToken }              -> { deviceToken }
 *   POST   /v1/subscriptions        { flightNumber,date,from } -> { subscription }
 *   GET    /v1/subscriptions                                   -> { subscriptions[] }  (current state each)
 *   GET    /v1/subscriptions/:id                               -> { subscription, history[] }
 *   DELETE /v1/subscriptions/:id                               -> 204
 *
 * All subscription routes are scoped to the caller's device via `Authorization: Bearer`.
 */
export async function registerSubscriptionRoutes(app: FastifyInstance): Promise<void> {
  const notImplemented = async (): Promise<never> => {
    throw Object.assign(new Error('Phase 2: DB-backed endpoint not yet wired'), {
      statusCode: 501,
    });
  };

  app.post('/v1/devices', notImplemented);
  app.post('/v1/subscriptions', notImplemented);
  app.get('/v1/subscriptions', notImplemented);
  app.get('/v1/subscriptions/:id', notImplemented);
  app.delete('/v1/subscriptions/:id', notImplemented);
}

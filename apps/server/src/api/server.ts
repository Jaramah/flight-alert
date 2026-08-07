import Fastify, { type FastifyInstance } from 'fastify';
import type { FlightDataProvider } from '../adapters/provider/FlightDataProvider.ts';
import { registerFlightRoutes } from './routes/flights.ts';
import { registerSubscriptionRoutes } from './routes/subscriptions.ts';

export interface BuildAppDeps {
  provider: FlightDataProvider;
  logLevel?: string;
}

/**
 * Build the Fastify app with all routes registered. Dependencies are injected so the app
 * can be exercised in tests with the mock provider and `app.inject()` — no network or DB.
 */
export async function buildApp(deps: BuildAppDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: { level: deps.logLevel ?? 'info' } });

  app.get('/v1/health', async () => ({ status: 'ok', provider: deps.provider.name }));

  await registerFlightRoutes(app, deps.provider);
  await registerSubscriptionRoutes(app);

  return app;
}

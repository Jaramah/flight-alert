import Fastify, { type FastifyInstance } from 'fastify';
import type { FlightDataProvider } from '../adapters/provider/FlightDataProvider.ts';
import type { PgRepository } from '../db/repository.ts';
import { createAttestationVerifier, type AttestationVerifier } from './attestation.ts';
import { registerFlightRoutes } from './routes/flights.ts';
import { registerDeviceRoutes } from './routes/devices.ts';
import { registerSubscriptionRoutes } from './routes/subscriptions.ts';

export interface BuildAppDeps {
  provider: FlightDataProvider;
  /** Data layer. When omitted, device/subscription routes return 501 (dev without a DB). */
  repository?: PgRepository;
  /** Attestation verifier for recovery. Defaults to the fail-closed production verifier. */
  attestation?: AttestationVerifier;
  logLevel?: string;
}

/**
 * Build the Fastify app with all routes registered. Dependencies are injected so the app
 * can be exercised in tests with the mock provider and (for the DB-backed routes) a real
 * Postgres repository via `app.inject()`.
 */
export async function buildApp(deps: BuildAppDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: { level: deps.logLevel ?? 'info' } });

  app.get('/v1/health', async () => ({ status: 'ok', provider: deps.provider.name }));
  await registerFlightRoutes(app, deps.provider);

  if (deps.repository !== undefined) {
    const attestation = deps.attestation ?? createAttestationVerifier();
    await registerDeviceRoutes(app, deps.repository, attestation);
    await registerSubscriptionRoutes(app, deps.repository, deps.provider);
  } else {
    const notImplemented = async (): Promise<never> => {
      throw Object.assign(new Error('database not configured (set DATABASE_URL)'), { statusCode: 501 });
    };
    for (const route of ['/v1/devices', '/v1/subscriptions'] as const) {
      app.post(route, notImplemented);
      app.get(route, notImplemented);
    }
  }

  return app;
}

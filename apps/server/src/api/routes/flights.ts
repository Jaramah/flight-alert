import type { FastifyInstance } from 'fastify';
import type { FlightDataProvider } from '../../adapters/provider/FlightDataProvider.ts';
import type { FlightSearchQuery } from '../../domain/model.ts';

interface SearchQuerystring {
  flightNumber?: string;
  from?: string;
  to?: string;
  date?: string;
}

/** GET /v1/flights/search — normalized candidates via the provider adapter (no tracking). */
export async function registerFlightRoutes(
  app: FastifyInstance,
  provider: FlightDataProvider,
): Promise<void> {
  app.get<{ Querystring: SearchQuerystring }>(
    '/v1/flights/search',
    async (request, reply) => {
      const { flightNumber, from, to, date } = request.query;

      if (date === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return reply.status(400).send({ error: 'date (YYYY-MM-DD) is required' });
      }
      if (flightNumber === undefined && (from === undefined || to === undefined)) {
        return reply
          .status(400)
          .send({ error: 'provide flightNumber, or both from and to' });
      }

      const query: FlightSearchQuery = { date };
      if (flightNumber !== undefined) query.flightNumber = flightNumber;
      if (from !== undefined) query.from = from;
      if (to !== undefined) query.to = to;

      const results = await provider.search(query);
      return reply.send({ results });
    },
  );
}

// Registered only when EVAL_ENABLED=true (see buildApp). When it is off, the route does
// not exist at all: callers get the normal 404 and /docs does not list it.
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponseSchema, rateLimitedResponseSchema } from '../../lib/errors.js';
import type { TokenClaims } from '../auth/tokens.js';
import { createActorsBodySchema, createActorsResponseSchema } from './schemas.js';
import { createActors } from './service.js';

export async function evalRoutes(fastify: FastifyInstance): Promise<void> {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.post(
    '/actors',
    {
      schema: {
        summary: 'Create test riders, restaurants and customers, with tokens',
        description:
          'Test hook for automated graders. No token needed. Restaurants are placed within about 2 km of `near`, and each rider gets a starting position within about 2 km of `near`, so they can get offers for 60 s before their first ping. Only available when EVAL_ENABLED=true.',
        tags: ['eval'],
        body: createActorsBodySchema,
        response: { 200: createActorsResponseSchema, 400: errorResponseSchema, 429: rateLimitedResponseSchema },
      },
    },
    async (request) => {
      const created = await createActors(request.body, request.log);
      // Signing is synchronous and takes microseconds per token (HMAC-SHA256).
      const sign = (claims: TokenClaims) => app.jwt.sign(claims);
      return {
        riders: created.riders.map((r) => ({ id: r.id, token: sign(r.claims), capacity: r.capacity })),
        restaurants: created.restaurants.map((r) => ({ id: r.id, token: sign(r.claims) })),
        customers: created.customers.map((c) => ({ id: c.id, token: sign(c.claims) })),
      };
    },
  );
}

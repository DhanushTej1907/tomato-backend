// Registered only when EVAL_ENABLED=true (see buildApp). When it is off, the route does
// not exist at all: callers get the normal 404 and /docs does not list it.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { AppError, errorResponseSchema, rateLimitedResponseSchema } from '../../lib/errors.js';
import type { TokenClaims } from '../auth/tokens.js';
import { createActorsBodySchema, createActorsHeadersSchema, createActorsResponseSchema } from './schemas.js';
import { createActors } from './service.js';

const sha256 = (text: string) => createHash('sha256').update(text).digest();

/**
 * Is this the right X-Eval-Key? timingSafeEqual takes the same time wherever the texts differ,
 * so the key cannot be guessed character by character. It needs two buffers of equal length;
 * hashing both first gives that, without revealing how long the key is.
 */
function isEvalKey(given: unknown, key: string): boolean {
  return typeof given === 'string' && timingSafeEqual(sha256(given), sha256(key));
}

/** evalKey null: anyone may call it (local use). */
export async function evalRoutes(fastify: FastifyInstance, { evalKey }: { evalKey: string | null }): Promise<void> {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.post(
    '/actors',
    {
      // Before body validation, like the login checks elsewhere.
      onRequest: async (request) => {
        if (evalKey !== null && !isEvalKey(request.headers['x-eval-key'], evalKey)) {
          throw new AppError(401, 'UNAUTHORIZED', 'This server needs the right X-Eval-Key header here');
        }
      },
      schema: {
        summary: 'Create test riders, restaurants and customers, with tokens',
        description:
          'Test hook for automated tests. No token needed, but an X-Eval-Key header if the server sets EVAL_KEY. Restaurants are placed within about 2 km of `near`, and each rider gets a starting position within about 2 km of `near`, so they can get offers for 60 s before their first ping. Only available when EVAL_ENABLED=true.',
        tags: ['eval'],
        headers: createActorsHeadersSchema,
        body: createActorsBodySchema,
        response: { 200: createActorsResponseSchema, 400: errorResponseSchema, 401: errorResponseSchema, 429: rateLimitedResponseSchema },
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

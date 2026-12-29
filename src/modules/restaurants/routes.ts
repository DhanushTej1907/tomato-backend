// HTTP only: check the token, ask the service.
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponseSchema, rateLimitedResponseSchema } from '../../lib/errors.js';
import { authenticate } from '../auth/guards.js';
import { restaurantsResponseSchema } from './schemas.js';
import { listRestaurants } from './service.js';

export async function restaurantRoutes(fastify: FastifyInstance): Promise<void> {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get(
    '',
    {
      onRequest: authenticate,
      schema: {
        summary: 'List restaurants (extra)',
        description: 'Any login. Restaurants a customer can order from; test restaurants made by /api/eval/actors are left out.',
        tags: ['restaurants'],
        security: [{ bearerAuth: [] }],
        response: { 200: restaurantsResponseSchema, 401: errorResponseSchema, 429: rateLimitedResponseSchema },
      },
    },
    async () => listRestaurants(),
  );
}

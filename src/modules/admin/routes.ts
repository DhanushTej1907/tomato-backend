// HTTP only. Reading is allowed for the read-only admin too.
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponseSchema, rateLimitedResponseSchema } from '../../lib/errors.js';
import { requireRole } from '../auth/guards.js';
import { delaysQuerySchema, delaysResponseSchema } from './schemas.js';
import { listDelays } from './service.js';

export async function adminRoutes(fastify: FastifyInstance): Promise<void> {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/delays',
    {
      onRequest: requireRole('admin'),
      schema: {
        summary: 'Late orders and why',
        description: 'Admin only. Open orders from the last 24 hours that are late, longest wait first, with a count per reason. The rules are in ARCHITECTURE.md, "Delay reasons".',
        tags: ['admin'],
        security: [{ bearerAuth: [] }],
        querystring: delaysQuerySchema,
        response: {
          200: delaysResponseSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          429: rateLimitedResponseSchema,
        },
      },
    },
    async (request) => listDelays(request.query.limit),
  );
}

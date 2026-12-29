// HTTP only: check the role and the body, then hand over to the service.
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponseSchema, rateLimitedResponseSchema } from '../../lib/errors.js';
import { requireRole } from '../auth/guards.js';
import { askBodySchema, askResponseSchema } from './schemas.js';
import { askSupport, type SupportSettings } from './service.js';

export async function supportRoutes(fastify: FastifyInstance, settings: SupportSettings): Promise<void> {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.post(
    '/ask',
    {
      config: { rateLimit: 'support' },
      onRequest: requireRole('customer', 'admin'),
      schema: {
        summary: 'Ask about an order',
        description:
          'Answers questions such as "where is my order?" and "why is it late?". Customers ask about their own orders, admins about any. ' +
          'The status, arrival time and delay reason always come from our own data and are also returned in `facts`; an AI only words the reply. ' +
          'Without the AI a fixed template answers, and `answered_by` says which one it was. ' +
          'The question is sent to Google Gemini when the AI is on, so do not include private data.',
        tags: ['support'],
        security: [{ bearerAuth: [] }],
        body: askBodySchema,
        response: {
          200: askResponseSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          429: rateLimitedResponseSchema,
        },
      },
    },
    async (request) => askSupport(settings, request.user, request.body, request.log),
  );
}

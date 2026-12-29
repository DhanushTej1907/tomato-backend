// HTTP only: validate, call the service, sign the token, answer.
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponseSchema, rateLimitedResponseSchema } from '../../lib/errors.js';
import { authenticate } from './guards.js';
import { identitySchema, loginBodySchema, loginResponseSchema } from './schemas.js';
import { login } from './service.js';

export async function authRoutes(fastify: FastifyInstance): Promise<void> {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.post(
    '/login',
    {
      schema: {
        summary: 'Log in with email and password',
        description: 'Returns a JWT. Send it as `Authorization: Bearer <token>`, or paste it into the Authorize button.',
        tags: ['auth'],
        body: loginBodySchema,
        response: { 200: loginResponseSchema, 401: errorResponseSchema, 429: rateLimitedResponseSchema },
      },
    },
    async (request) => {
      const result = await login(request.body.email, request.body.password);
      const token = app.jwt.sign(result.claims);
      return {
        token,
        token_type: 'Bearer' as const,
        user: {
          id: result.user.id,
          role: result.user.role,
          name: result.user.name,
          rider_id: result.claims.rider_id,
          restaurant_id: result.claims.restaurant_id,
          read_only: result.claims.read_only,
        },
      };
    },
  );

  app.get(
    '/me',
    {
      preHandler: authenticate,
      schema: {
        summary: 'Who am I? (extra)',
        description: 'Shows what your token says. Handy for checking the Authorize button.',
        tags: ['auth'],
        security: [{ bearerAuth: [] }],
        response: { 200: identitySchema, 401: errorResponseSchema, 429: rateLimitedResponseSchema },
      },
    },
    async (request) => ({
      id: request.user.userId,
      role: request.user.role,
      rider_id: request.user.riderId,
      restaurant_id: request.user.restaurantId,
      read_only: request.user.readOnly,
    }),
  );
}

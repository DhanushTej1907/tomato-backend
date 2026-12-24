// HTTP only: check the token, validate, call the location store or dispatch, answer.
// Accept and decline (Prompt 7B) join this file.
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { AppError, errorResponseSchema } from '../../lib/errors.js';
import { assertOwnRider, requireRole } from '../auth/guards.js';
import { listLiveOffers } from '../dispatch/offers.js';
import { offersResponseSchema } from '../dispatch/schemas.js';
import { recordPing } from './location.js';
import { locationAcceptedSchema, locationBodySchema, pointFromBody, riderIdParamsSchema } from './schemas.js';

export async function riderRoutes(fastify: FastifyInstance): Promise<void> {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.post(
    '/:id/location',
    {
      // Before body validation, so a request with no token gets 401, not a 400 about its body.
      onRequest: requireRole('rider'),
      schema: {
        summary: "Report a rider's position",
        description:
          'Rider only, and only for the rider id in the token. Send it about every 5 s. ' +
          'A rider with no ping for 60 s is offline and gets no offers. ' +
          'Stored in Redis only (one round trip); answers 202. ' +
          'latitude/longitude are accepted as aliases of lat/lng. ' +
          '503 LOCATION_UNAVAILABLE means the location store is down: send the next ping as usual.',
        tags: ['riders'],
        security: [{ bearerAuth: [] }],
        params: riderIdParamsSchema,
        body: locationBodySchema,
        response: {
          202: locationAcceptedSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          503: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      // The token is signed, so its rider id is proof enough: no Postgres lookup on this path.
      assertOwnRider(request.user, request.params.id);
      const { lat, lng } = pointFromBody(request.body);
      try {
        await recordPing(request.params.id, lat, lng);
      } catch (error) {
        // Redis is down or slow (each command gives up after 2 s). That is an outage, not
        // a bug, so the client gets 503 and can simply ping again. Only this call is
        // caught: a bug anywhere else still shows up as a 500.
        request.log.warn({ reason: (error as Error).message }, 'location store unavailable');
        throw new AppError(503, 'LOCATION_UNAVAILABLE', 'Location store is unavailable, try again shortly');
      }
      return reply.status(202).send({ received: true as const });
    },
  );

  app.get(
    '/:id/offers',
    {
      onRequest: requireRole('rider'),
      schema: {
        summary: "A rider's open offers",
        description:
          'Rider only, and only for the rider id in the token. Lists offers this rider can still accept: ' +
          'pending, inside their 30 s, for an order that is READY and has no rider yet. ' +
          'A rider holds at most one offer at a time. Riders must keep pinging their location to get offers.',
        tags: ['riders'],
        security: [{ bearerAuth: [] }],
        params: riderIdParamsSchema,
        response: {
          200: offersResponseSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
        },
      },
    },
    async (request) => {
      assertOwnRider(request.user, request.params.id);
      const live = await listLiveOffers(request.params.id);
      return { offers: live.map((offer) => ({ offer_id: offer.offerId, order_id: offer.orderId })) };
    },
  );
}

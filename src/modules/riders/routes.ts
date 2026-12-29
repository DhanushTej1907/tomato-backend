// HTTP only: check the token, validate, call the location store or dispatch, answer.
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { AppError, errorResponseSchema, rateLimitedResponseSchema } from '../../lib/errors.js';
import { assertOwnRider, requireRole } from '../auth/guards.js';
import { acceptOffer, declineOffer } from '../dispatch/accept.js';
import { listLiveOffers } from '../dispatch/offers.js';
import { acceptResponseSchema, declineResponseSchema, offersQuerySchema, offersResponseSchema } from '../dispatch/schemas.js';
import { formatOrder } from '../orders/service.js';
import { recordPing } from './location.js';
import {
  locationAcceptedSchema,
  locationBodySchema,
  offerParamsSchema,
  pointFromBody,
  riderIdParamsSchema,
} from './schemas.js';

export async function riderRoutes(fastify: FastifyInstance): Promise<void> {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.post(
    '/:id/location',
    {
      config: { rateLimit: 'location' },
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
          429: rateLimitedResponseSchema,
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
          'A rider holds at most one offer at a time. Riders must keep pinging their location to get offers. ' +
          'With `details=true` each offer also has its time left, the restaurant and both stops.',
        tags: ['riders'],
        security: [{ bearerAuth: [] }],
        params: riderIdParamsSchema,
        querystring: offersQuerySchema,
        response: {
          200: offersResponseSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          429: rateLimitedResponseSchema,
        },
      },
    },
    async (request) => {
      assertOwnRider(request.user, request.params.id);
      const live = await listLiveOffers(request.params.id);
      const { details } = request.query;
      return {
        offers: live.map((offer) => ({
          offer_id: offer.offerId,
          order_id: offer.orderId,
          ...(details && {
            expires_at: offer.expiresAt.toISOString(),
            expires_in_ms: offer.expiresInMs,
            restaurant_name: offer.restaurantName,
            pickup: offer.pickup,
            drop: offer.drop,
          }),
        })),
      };
    },
  );

  app.post(
    '/:id/offers/:offerId/accept',
    {
      onRequest: requireRole('rider'),
      schema: {
        summary: 'Accept an offer',
        description:
          'Rider only, and only for the rider id in the token. Assigns the order to this rider if, in one ' +
          'transaction, the offer is still pending and inside its time (database clock), the order still ' +
          'has no rider, and the rider is below capacity. Exactly one of any number of parallel accepts wins. ' +
          'No body. Errors: 404 OFFER_NOT_FOUND; 403 FORBIDDEN (another rider\'s offer or rider id); ' +
          '409 OFFER_EXPIRED, OFFER_ALREADY_ACCEPTED (a repeated accept), OFFER_DECLINED, OFFER_CANCELLED, ' +
          'ORDER_ALREADY_ASSIGNED, ORDER_CANCELLED, ORDER_NOT_READY, RIDER_AT_CAPACITY.',
        tags: ['riders'],
        security: [{ bearerAuth: [] }],
        params: offerParamsSchema,
        response: {
          200: acceptResponseSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          409: errorResponseSchema,
          429: rateLimitedResponseSchema,
        },
      },
    },
    async (request) => {
      assertOwnRider(request.user, request.params.id);
      const { offerId, order } = await acceptOffer(request.params.id, request.params.offerId);
      return { offer_id: offerId, order_id: order.id, status: 'ACCEPTED' as const, order: formatOrder(order) };
    },
  );

  app.post(
    '/:id/offers/:offerId/decline',
    {
      onRequest: requireRole('rider'),
      schema: {
        summary: 'Decline an offer',
        description:
          'Rider only, and only for the rider id in the token. Not in the brief: our own endpoint. Closes the ' +
          'pending offer and offers the order to the next rider at once. No body. Errors: 404 OFFER_NOT_FOUND; ' +
          '403 FORBIDDEN; 409 OFFER_EXPIRED, OFFER_ALREADY_ACCEPTED, OFFER_DECLINED (a repeated decline), OFFER_CANCELLED.',
        tags: ['riders'],
        security: [{ bearerAuth: [] }],
        params: offerParamsSchema,
        response: {
          200: declineResponseSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          409: errorResponseSchema,
          429: rateLimitedResponseSchema,
        },
      },
    },
    async (request) => {
      assertOwnRider(request.user, request.params.id);
      const { offerId, orderId } = await declineOffer(request.params.id, request.params.offerId);
      return { offer_id: offerId, order_id: orderId, status: 'DECLINED' as const };
    },
  );
}

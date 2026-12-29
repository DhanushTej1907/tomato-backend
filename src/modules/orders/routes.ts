// HTTP only: check the token, validate, call the service, answer.
//
// The auth checks run in onRequest, before body validation, so a request with no token
// gets 401 rather than a 400 about its body.
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponseSchema, rateLimitedResponseSchema } from '../../lib/errors.js';
import { authenticate, requireRole } from '../auth/guards.js';
import {
  changeStatusBodySchema,
  createOrderBodySchema,
  createOrderHeadersSchema,
  listOrdersQuerySchema,
  listOrdersResponseSchema,
  orderDetailsResponseSchema,
  orderIdParamsSchema,
  orderResponseSchema,
} from './schemas.js';
import { assertCanViewOrder, changeOrderStatus, createOrder, formatOrder, getOrder, listOrders } from './service.js';
import { transitionsAsMarkdown } from './transitions.js';
import { liveViewForOrder } from '../tracking/view.js';

export async function orderRoutes(fastify: FastifyInstance): Promise<void> {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // '' rather than '/', so the path is exactly /api/orders as in the brief (and in /docs).
  app.post(
    '',
    {
      config: { rateLimit: 'orders' },
      onRequest: requireRole('customer'),
      schema: {
        summary: 'Place an order (idempotent)',
        description:
          'Customer only. Needs an Idempotency-Key header. The same key with the same body returns the ' +
          'original order (201, with header Idempotent-Replayed: true); the same key with a different body ' +
          'gives 422 IDEMPOTENCY_KEY_REUSED. The total is computed by the server and returned in rupees.',
        tags: ['orders'],
        security: [{ bearerAuth: [] }],
        headers: createOrderHeadersSchema,
        body: createOrderBodySchema,
        response: {
          201: orderResponseSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          422: errorResponseSchema,
          429: rateLimitedResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { order, replayed } = await createOrder(
        request.user,
        request.headers['idempotency-key'],
        request.body,
      );
      if (replayed) reply.header('idempotent-replayed', 'true');
      // 201 both times: a retry gets the same answer the first request got.
      return reply.status(201).send(formatOrder(order));
    },
  );

  app.get(
    '',
    {
      onRequest: authenticate,
      schema: {
        summary: 'List your orders (extra)',
        description:
          "The token decides what you see: a customer's own orders, a restaurant's orders, the orders assigned to a " +
          'rider, or every order except demos for an admin. Newest first. For the next page, add `limit` to `offset`; a page with ' +
          'fewer than `limit` orders is the last one.',
        tags: ['orders'],
        security: [{ bearerAuth: [] }],
        querystring: listOrdersQuerySchema,
        response: {
          200: listOrdersResponseSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          429: rateLimitedResponseSchema,
        },
      },
    },
    async (request) => listOrders(request.user, request.query),
  );

  app.get(
    '/:id',
    {
      onRequest: authenticate,
      schema: {
        summary: 'Get an order',
        description:
          "Visible to the order's customer, its restaurant, its assigned rider, and admins. " +
          '`rider` (live position) and `eta` are null until a rider is assigned and after delivery or ' +
          'cancellation; if the location store is down, location_status is UNAVAILABLE. ' +
          '`pickup` is where the restaurant is. Two orders with the same `batch_id` are one route: the rider ' +
          'collects both, then delivers the one they accepted first. ' +
          'For live updates use GET /api/orders/{id}/track.',
        tags: ['orders'],
        security: [{ bearerAuth: [] }],
        params: orderIdParamsSchema,
        response: {
          200: orderDetailsResponseSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          429: rateLimitedResponseSchema,
        },
      },
    },
    async (request) => {
      const order = await getOrder(request.params.id);
      assertCanViewOrder(request.user, order);
      const live = await liveViewForOrder(order);
      return { ...formatOrder(order), ...live };
    },
  );

  app.post(
    '/:id/status',
    {
      onRequest: authenticate,
      schema: {
        summary: 'Change the status of an order',
        description:
          'Only the moves in this table are allowed, and only by a party to the order (its customer, ' +
          'its restaurant, its assigned rider, or an admin). The read-only admin cannot change anything.\n\n' +
          transitionsAsMarkdown() +
          '\n\nAsking for the status the order already has returns 200 and changes nothing. ' +
          'Any other move gives 409 INVALID_TRANSITION. A restaurant asking for ACCEPTED before payment ' +
          'gets 409 PAYMENT_PENDING. A restaurant cancelling a READY order that a rider already has ' +
          'gets 409 RIDER_ALREADY_ASSIGNED (only an admin can cancel it then).',
        tags: ['orders'],
        security: [{ bearerAuth: [] }],
        params: orderIdParamsSchema,
        body: changeStatusBodySchema,
        response: {
          200: orderResponseSchema,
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
      const { order } = await changeOrderStatus(request.user, request.params.id, request.body.status);
      return formatOrder(order);
    },
  );
}

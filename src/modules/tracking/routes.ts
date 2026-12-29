// HTTP only: check the token and access, then hand the connection to the tracking hub.
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { errorResponseSchema, rateLimitedResponseSchema } from '../../lib/errors.js';
import { authenticateWithQueryToken } from '../auth/guards.js';
import { orderIdParamsSchema } from '../orders/schemas.js';
import { assertCanViewOrder, getOrder } from '../orders/service.js';
import { closeAllStreams, openStream, setTrackingLogger } from './hub.js';
import { TRACK_EVENTS_MARKDOWN, trackQuerySchema } from './schemas.js';
import { sseOut, startSse } from './sse.js';
import { TrackStream } from './stream.js';

export async function trackingRoutes(fastify: FastifyInstance): Promise<void> {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  setTrackingLogger(app.log);

  // preClose runs when app.close() starts, before Fastify waits for open connections. An
  // open stream never ends by itself, so without this a shutdown would hang until the
  // 10 s force-exit in server.ts. Clients reconnect, to the new instance during a deploy.
  app.addHook('preClose', async () => closeAllStreams());

  app.get(
    '/:id/track',
    {
      // Token checked before anything else, from the header or ?token=.
      onRequest: authenticateWithQueryToken,
      schema: {
        summary: 'Track an order live (Server-Sent Events)',
        description:
          "Open to the order's customer, its restaurant, its assigned rider and admins. Send the token " +
          'as a Bearer header or as ?token= (for EventSource). 401, 403 and 404 come as normal JSON errors ' +
          'before the stream starts.\n\n' +
          TRACK_EVENTS_MARKDOWN,
        tags: ['orders'],
        security: [{ bearerAuth: [] }],
        params: orderIdParamsSchema,
        querystring: trackQuerySchema,
        response: {
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          429: rateLimitedResponseSchema,
        },
      },
    },
    async (request, reply) => {
      // Before the stream starts, so a failure is still a normal JSON error (404, 403).
      const order = await getOrder(request.params.id);
      assertCanViewOrder(request.user, order);

      // From here we write the response ourselves; Fastify will not touch it.
      reply.hijack();
      const res = reply.raw;
      startSse(res, reply.getHeaders());
      const stream = new TrackStream(order.id, sseOut(res, request.log));
      // Listen for the client leaving BEFORE loading anything: someone who leaves during the
      // snapshot load is removed at once, and openStream then adds nothing back.
      res.on('close', () => stream.close());
      // Not awaited: the stream lives on after this handler returns. openStream never
      // throws; the catch is a second guard so no rejected promise is ever left unhandled.
      void openStream(stream).catch((error: Error) => {
        request.log.error({ reason: error.message }, 'tracking: unexpected error');
        stream.close();
      });
      return reply;
    },
  );
}

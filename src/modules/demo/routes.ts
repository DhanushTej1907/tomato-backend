// The website's "Try the demo" and demo payment. Registered only when DEMO_ENABLED=true (see
// buildApp). When it is off, these routes do not exist: callers get the normal 404.
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { clientIp } from '../../lib/client-ip.js';
import { errorResponseSchema, rateLimitedResponseSchema } from '../../lib/errors.js';
import { createCounter } from '../../lib/rate-limit.js';
import { requireRole } from '../auth/guards.js';
import type { TokenClaims } from '../auth/tokens.js';
import { demoLimitResponseSchema, demoPayBodySchema, demoPayResponseSchema, demoSessionResponseSchema } from './schemas.js';
import { cancelAbandonedDemoOrders, createDemoSession, demoLimitReached, payForDemo, type DemoSettings } from './service.js';

const HOUR_MS = 60 * 60_000;

export async function demoRoutes(fastify: FastifyInstance, settings: DemoSettings & { behindRender: boolean }): Promise<void> {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // In memory, like the rate limits. The limit per day is the one that counts in Postgres.
  const startsPerIp = createCounter(HOUR_MS);

  // One clean-up a little after each demo ends. No repeating timer: while nobody uses the demo,
  // nothing runs and Neon can sleep. A restart loses these timers; the next demo's start cleans up.
  const timers = new Set<NodeJS.Timeout>();
  app.addHook('onClose', async () => timers.forEach((timer) => clearTimeout(timer)));
  function cleanUpAfterThisDemo(): void {
    const timer = setTimeout(
      () => {
        timers.delete(timer);
        void cancelAbandonedDemoOrders(settings.sessionMinutes, app.log);
      },
      settings.sessionMinutes * 60_000 + 5_000,
    );
    timer.unref(); // this timer alone does not keep the process alive
    timers.add(timer);
  }

  app.post(
    '/session',
    {
      schema: {
        summary: 'Start a demo (extra)',
        description:
          'No login and no body. Creates a customer, a restaurant and a rider for one visitor and returns their tokens, so one ' +
          'browser can play a whole delivery through the normal endpoints: order, pay with POST /api/demo/pay, mark READY, ' +
          'accept the offer, pick up, deliver. Only this rider gets offers for this restaurant, and only for it. ' +
          'Only available when DEMO_ENABLED=true.',
        tags: ['demo'],
        response: { 201: demoSessionResponseSchema, 429: demoLimitResponseSchema },
      },
    },
    async (request, reply) => {
      startsPerIp.sweep();
      const retryAfter = startsPerIp.hit(clientIp(request, settings.behindRender), settings.sessionsPerIpHour);
      if (retryAfter !== null) throw demoLimitReached('ip_hour', retryAfter);

      await cancelAbandonedDemoOrders(settings.sessionMinutes, request.log);
      const session = await createDemoSession(settings, request.log);
      cleanUpAfterThisDemo();

      const sign = (claims: TokenClaims) => app.jwt.sign(claims, { expiresIn: `${settings.sessionMinutes}m` });
      const { customer, restaurant, rider } = session;
      return reply.status(201).send({
        session_id: session.sessionId,
        expires_at: new Date(Date.now() + settings.sessionMinutes * 60_000).toISOString(),
        customer: { id: customer.id, token: sign(customer.claims) },
        restaurant: { id: restaurant.id, token: sign(restaurant.claims), name: restaurant.name, location: restaurant.location },
        rider: { id: rider.id, token: sign(rider.claims), location: rider.location },
        drop: session.drop,
      });
    },
  );

  app.post(
    '/pay',
    {
      onRequest: requireRole('customer'),
      schema: {
        summary: 'Pay for your own order, as a demo (extra)',
        description:
          'A pretend payment: no money moves. Customer only, and only for their own order. The server makes and signs the payment ' +
          'event itself and handles it exactly like POST /api/payments/webhook, so the order goes PLACED -> ACCEPTED. ' +
          'Paying twice answers duplicate: true and changes nothing. Only available when DEMO_ENABLED=true.',
        tags: ['demo'],
        security: [{ bearerAuth: [] }],
        body: demoPayBodySchema,
        response: {
          200: demoPayResponseSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          429: rateLimitedResponseSchema,
        },
      },
    },
    async (request) => ({ demo: true as const, ...(await payForDemo(request.user, request.body.order_id)) }),
  );
}

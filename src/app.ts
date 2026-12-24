// buildApp() creates a fully configured Fastify app without starting it.
// server.ts starts it on a port; tests call app.inject() and never open a port.
import { randomUUID } from 'node:crypto';
import type { Writable } from 'node:stream';
import Fastify, { type FastifyRequest } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import { config } from './config.js';
import { errorHandler, notFoundHandler } from './lib/errors.js';
import { authRoutes } from './modules/auth/routes.js';
import { formatUser } from './modules/auth/tokens.js';
import { evalRoutes } from './modules/eval/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';

/** Hides the value of ?token=... so tokens never reach the logs (CLAUDE.md, "Security"). */
export function maskTokenInUrl(url: string): string {
  return url.replace(/([?&]token=)[^&]*/gi, '$1[REDACTED]');
}

export interface BuildAppOptions {
  /** Whether POST /api/eval/actors exists. Defaults to EVAL_ENABLED; tests can override it. */
  evalEnabled?: boolean;
  /** Tests only: write log lines here, at level info, to check what reaches the logs. */
  logStream?: Writable;
}

export async function buildApp({ evalEnabled = config.EVAL_ENABLED, logStream }: BuildAppOptions = {}) {
  const app = Fastify({
    // Render's proxy sits in front of us; trust its X-Forwarded-For so request.ip is the
    // real client, which the rate limiter will key on.
    trustProxy: true,
    // Our own UUID for every request. It appears in each log line, in the x-request-id
    // header and in error bodies, so one id links a client's report to our logs.
    genReqId: () => randomUUID(),
    logger: {
      level: logStream ? 'info' : config.LOG_LEVEL,
      ...(logStream ? { stream: logStream } : {}),
      // Log a few safe request fields. Headers are deliberately left out, so the
      // Authorization header (a bearer token) is never written to the logs.
      serializers: {
        req: (request: FastifyRequest) => ({
          method: request.method,
          url: maskTokenInUrl(request.url),
          remoteAddress: request.ip,
        }),
      },
    },
  }).withTypeProvider<ZodTypeProvider>();

  // Route schemas are Zod schemas: Zod checks requests and shapes responses.
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  // JWTs signed and checked with JWT_SECRET (HMAC-SHA256). Only HS256 is accepted, so a
  // token cannot pick a weaker algorithm for itself. formatUser turns the verified payload
  // into request.user.
  await app.register(fastifyJwt, {
    secret: config.JWT_SECRET,
    sign: { algorithm: 'HS256', expiresIn: config.JWT_EXPIRES_IN },
    verify: { algorithms: ['HS256'] },
    formatUser,
  });

  // OpenAPI description built from every route's Zod schema, and a try-it page at /docs.
  // Registered before any route, so it sees them all.
  await app.register(fastifySwagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Tomato:Live dispatch API',
        description:
          'Food-delivery dispatch backend. Errors always look like {"error": {"code", "message", "details", "request_id"}}. ' +
          'Log in with POST /api/auth/login, then click Authorize and paste the token.',
        version: '0.1.0',
      },
      // Gives /docs its Authorize button. Routes that need a token list `bearerAuth`.
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        },
      },
    },
    transform: jsonSchemaTransform,
  });
  await app.register(fastifySwaggerUi, { routePrefix: '/docs' });

  // For the uptime pinger. It touches neither Postgres nor Redis (CLAUDE.md rule 11),
  // so pinging it every 10 minutes keeps Render awake while Neon is free to sleep.
  app.get(
    '/health',
    {
      schema: {
        summary: 'Liveness check',
        description: 'Answers from memory. Touches no database.',
        tags: ['system'],
        response: {
          200: z
            .object({ status: z.literal('ok'), uptime_s: z.number().int() })
            .meta({ examples: [{ status: 'ok', uptime_s: 12 }] }),
        },
      },
    },
    async () => ({ status: 'ok' as const, uptime_s: Math.floor(process.uptime()) }),
  );

  // The bare live link opens the API docs instead of a 404. Hidden from /docs: it is a
  // convenience, not part of the API.
  app.get('/', { schema: { hide: true } }, async (_request, reply) => reply.redirect('/docs', 302));

  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(orderRoutes, { prefix: '/api/orders' });
  // GET /api/orders/:id/track. Its own plugin: it keeps long-lived streams and closes them on shutdown.
  await app.register(trackingRoutes, { prefix: '/api/orders' });
  await app.register(riderRoutes, { prefix: '/api/riders' });
  // Its own plugin scope: it reads raw bytes instead of JSON, and only it does.
  await app.register(paymentRoutes, { prefix: '/api/payments' });
  if (evalEnabled) {
    await app.register(evalRoutes, { prefix: '/api/eval' });
  }

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;

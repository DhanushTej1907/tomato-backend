// buildApp() creates a fully configured Fastify app without starting it.
// server.ts starts it on a port; tests call app.inject() and never open a port.
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyRequest } from 'fastify';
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

/** Hides the value of ?token=... so tokens never reach the logs (CLAUDE.md, "Security"). */
function maskTokenInUrl(url: string): string {
  return url.replace(/([?&]token=)[^&]*/gi, '$1[REDACTED]');
}

export async function buildApp() {
  const app = Fastify({
    // Render's proxy sits in front of us; trust its X-Forwarded-For so request.ip is the
    // real client, which the rate limiter will key on.
    trustProxy: true,
    // Our own UUID for every request. It appears in each log line, in the x-request-id
    // header and in error bodies, so one id links a client's report to our logs.
    genReqId: () => randomUUID(),
    logger: {
      level: config.LOG_LEVEL,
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

  // OpenAPI description built from every route's Zod schema, and a try-it page at /docs.
  // Registered before any route, so it sees them all.
  await app.register(fastifySwagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Tomato:Live dispatch API',
        description: 'Food-delivery dispatch backend. Errors always look like {"error": {"code", "message", "details", "request_id"}}.',
        version: '0.1.0',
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

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;

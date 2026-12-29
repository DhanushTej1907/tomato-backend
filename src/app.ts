// buildApp() creates a fully configured Fastify app without starting it.
// server.ts starts it on a port; tests call app.inject() and never open a port.
import { randomUUID } from 'node:crypto';
import type { Writable } from 'node:stream';
import Fastify, { type FastifyRequest } from 'fastify';
import fastifyCors from '@fastify/cors';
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
import { clientIp } from './lib/client-ip.js';
import { errorHandler, notFoundHandler } from './lib/errors.js';
import { registerRateLimit, type RateLimits } from './lib/rate-limit.js';
import { adminRoutes } from './modules/admin/routes.js';
import { authRoutes } from './modules/auth/routes.js';
import { formatUser } from './modules/auth/tokens.js';
import { demoRoutes } from './modules/demo/routes.js';
import type { DemoSettings } from './modules/demo/service.js';
import { evalRoutes } from './modules/eval/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { restaurantRoutes } from './modules/restaurants/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { geminiChat } from './modules/support/llm.js';
import { supportRoutes } from './modules/support/routes.js';
import type { SupportSettings } from './modules/support/service.js';
import { trackingRoutes } from './modules/tracking/routes.js';

/** Hides the value of ?token=... so tokens never reach the logs (CLAUDE.md, "Security"). */
export function maskTokenInUrl(url: string): string {
  return url.replace(/([?&]token=)[^&]*/gi, '$1[REDACTED]');
}

export interface BuildAppOptions {
  /** Whether POST /api/eval/actors exists. Defaults to EVAL_ENABLED; tests can override it. */
  evalEnabled?: boolean;
  /** Tests only: the X-Eval-Key that endpoint asks for. Defaults to EVAL_KEY; null: none. */
  evalKey?: string | null;
  /** Whether the demo routes exist. Defaults to DEMO_ENABLED; tests can override it. */
  demoEnabled?: boolean;
  /** Tests only: small demo limits. */
  demo?: Partial<DemoSettings>;
  /** Tests only: write log lines here, at level info, to check what reaches the logs. */
  logStream?: Writable;
  /** Tests only: small limits, so a test need not send hundreds of requests. */
  rateLimits?: Partial<RateLimits>;
  /** Tests only: behave as on Render, where CF-Connecting-IP can be trusted. */
  behindRender?: boolean;
  /** Tests only: a fake AI, a small daily limit or a short timeout. */
  support?: Partial<SupportSettings>;
}

export async function buildApp({
  evalEnabled = config.EVAL_ENABLED,
  evalKey = config.EVAL_KEY ?? null,
  demoEnabled = config.DEMO_ENABLED,
  demo = {},
  logStream,
  rateLimits = {},
  behindRender = config.RENDER,
  support = {},
}: BuildAppOptions = {}) {
  const app = Fastify({
    // Never read X-Forwarded-For: a caller can put a made-up address in it. The real client's
    // IP comes from lib/client-ip.ts.
    trustProxy: false,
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
          remoteAddress: clientIp(request, behindRender),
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

  // CORS: which websites' pages may read our answers. The browser enforces it, so it protects
  // nothing by itself (curl ignores it); tokens do that. Requests without an Origin header are
  // not affected. No cookies are used, so `credentials` stays off.
  // Before the rate limiter: a page can then read a 429 too, and the browser's own OPTIONS
  // questions ("may I send this?") are answered here and use up nobody's limit.
  await app.register(fastifyCors, {
    origin: config.CORS_ORIGINS,
    methods: ['GET', 'POST'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'],
    exposedHeaders: ['Retry-After', 'X-Request-Id', 'Idempotent-Replayed'],
    maxAge: 600, // the browser remembers the answer for 10 minutes and asks less often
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

  // After JWT (it checks tokens) and before every route. /health and the webhook opt out.
  const limits: RateLimits = {
    location: config.RATE_LIMIT_LOCATION,
    orders: config.RATE_LIMIT_ORDERS,
    support: config.RATE_LIMIT_SUPPORT,
    user: config.RATE_LIMIT_USER,
    ip: config.RATE_LIMIT_IP,
    ...rateLimits,
  };
  registerRateLimit(app, limits, behindRender);

  // OpenAPI description built from every route's Zod schema, and a try-it page at /docs.
  // Registered before any route, so it sees them all.
  await app.register(fastifySwagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'RiderFlow API',
        description:
          'Real-time food delivery dispatch platform. Errors always look like {"error": {"code", "message", "details", "request_id"}}. ' +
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
      config: { rateLimit: 'none' }, // the uptime pinger and Render's health check must always get in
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
  await app.register(restaurantRoutes, { prefix: '/api/restaurants' });
  await app.register(riderRoutes, { prefix: '/api/riders' });
  // Its own plugin scope: it reads raw bytes instead of JSON, and only it does.
  await app.register(paymentRoutes, { prefix: '/api/payments' });
  await app.register(supportRoutes, {
    prefix: '/api/support',
    // Without a key there is no AI, and the template answers.
    startChat: config.GEMINI_API_KEY ? geminiChat({ apiKey: config.GEMINI_API_KEY, model: config.GEMINI_MODEL }) : null,
    model: config.GEMINI_MODEL,
    maxRequestsPerDay: config.GEMINI_DAILY_REQUESTS,
    maxDemoRequestsPerDay: config.DEMO_AI_DAILY_REQUESTS,
    timeoutMs: 10_000,
    ...support,
  });
  await app.register(adminRoutes, { prefix: '/api/admin' });
  if (evalEnabled) {
    await app.register(evalRoutes, { prefix: '/api/eval', evalKey });
  }
  if (demoEnabled) {
    await app.register(demoRoutes, {
      prefix: '/api/demo',
      behindRender,
      sessionMinutes: config.DEMO_SESSION_MINUTES,
      sessionsPerDay: config.DEMO_SESSIONS_PER_DAY,
      sessionsPerIpHour: config.DEMO_SESSIONS_PER_IP_HOUR,
      ...demo,
    });
  }

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;

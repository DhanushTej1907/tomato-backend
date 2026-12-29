// Rate limiting: how many requests one caller may send per minute.
//
// For each caller we remember a count and when their minute ends. Over the limit the answer is
// 429 until that minute ends; then the count starts again. The counts live in this process's
// memory and cost no Redis commands, so they are right for one server only (ARCHITECTURE.md,
// "Rate limiting").
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TokenClaims } from '../modules/auth/tokens.js';
import { clientIp } from './client-ip.js';
import { AppError } from './errors.js';

export interface RateLimits {
  /** Location pings, per user. */
  location: number;
  /** Creating orders, per user. */
  orders: number;
  /** Questions to AI support, per user. */
  support: number;
  /** Everything else, per user. */
  user: number;
  /** Every request without a valid token, per IP address. */
  ip: number;
}

// Lets a route write `config: { rateLimit: 'location' }`. Without it, a route counts as 'user'.
declare module 'fastify' {
  interface FastifyContextConfig {
    rateLimit?: 'location' | 'orders' | 'support' | 'none';
  }
}

export const WINDOW_MS = 60_000;

/** Counts hits per key in fixed windows of `windowMs`. */
export function createCounter(windowMs: number) {
  const entries = new Map<string, { count: number; endsAtMs: number }>();
  return {
    /** Counts one request. Returns null if it is allowed, or the seconds to wait. */
    hit(key: string, max: number): number | null {
      // No await between reading and writing the entry, so two requests can never both take
      // the last free place: Node runs this function to its end before anything else.
      const nowMs = Date.now();
      let entry = entries.get(key);
      if (!entry || entry.endsAtMs <= nowMs) {
        entry = { count: 0, endsAtMs: nowMs + windowMs };
        entries.set(key, entry);
      }
      entry.count++;
      // Rounded up, so a client that waits exactly this long is never too early.
      return entry.count <= max ? null : Math.ceil((entry.endsAtMs - nowMs) / 1_000);
    },
    /** Deletes finished entries, so callers who left do not fill the memory. */
    sweep(): void {
      const nowMs = Date.now();
      for (const [key, entry] of entries) if (entry.endsAtMs <= nowMs) entries.delete(key);
    },
    size: () => entries.size,
  };
}

/**
 * Adds the limiter in front of every route. It runs before the login check, so requests with
 * a bad token are counted too.
 */
export function registerRateLimit(app: FastifyInstance, limits: RateLimits, behindRender: boolean): void {
  const counter = createCounter(WINDOW_MS);
  const sweepTimer = setInterval(() => counter.sweep(), WINDOW_MS);
  sweepTimer.unref(); // this timer alone does not keep the process alive
  app.addHook('onClose', async () => clearInterval(sweepTimer));

  app.addHook('onRequest', async (request, reply) => {
    // An unknown URL (404) has no route settings and is counted like any other request.
    const routeBucket = request.routeOptions.config?.rateLimit ?? 'user';
    if (routeBucket === 'none') return;

    const userId = verifiedUserId(app, request);
    const bucket = userId ? routeBucket : 'ip';
    // The bucket is part of the key, so a rider's pings never use up their other requests.
    const key = `${bucket} ${userId ?? clientIp(request, behindRender)}`;
    const retryAfter = counter.hit(key, limits[bucket]);
    if (retryAfter === null) return;

    reply.header('retry-after', retryAfter);
    throw new AppError(429, 'RATE_LIMITED', `Too many requests, try again in ${retryAfter} s`, { retry_after: retryAfter });
  });
}

/**
 * The user id from the token, only if its signature is valid. An unchecked id would let
 * anyone use up somebody else's limit. request.user is not set here: the guards do that.
 */
function verifiedUserId(app: FastifyInstance, request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  const { token: queryToken } = request.query as { token?: unknown }; // the tracking stream's ?token=
  const token = header ? /^Bearer\s+(\S+)$/i.exec(header)?.[1] : queryToken;
  if (typeof token !== 'string' || token === '') return null;
  try {
    return app.jwt.verify<TokenClaims>(token).sub;
  } catch {
    return null; // bad or expired: counted by IP, and the guard answers 401
  }
}

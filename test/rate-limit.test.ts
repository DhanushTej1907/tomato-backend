// Rate limiting: who is counted, what a refusal looks like, and what is never limited.
// Waiting a minute is done with a fake clock (only Date is faked, so sockets still work).
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App, type BuildAppOptions } from '../src/app.js';
import { parseEnv } from '../src/config.js';
import { closeDb } from '../src/db/client.js';
import { normalizeIp } from '../src/lib/client-ip.js';
import { createCounter } from '../src/lib/rate-limit.js';
import { closeQueue } from '../src/queue/queue.js';
import { closeRedis } from '../src/redis.js';
import { bearer, handMadeJwt, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { insertOrder } from './support/factories.js';
import { resetRedis } from './support/redis.js';
import { openSse } from './support/sse.js';

let app: App;
async function start(options: BuildAppOptions): Promise<void> {
  app = await buildApp(options);
}

afterEach(async () => {
  vi.useRealTimers();
  await app?.close();
});
afterAll(async () => {
  await closeQueue();
  await closeRedis();
  await closeDb();
});

const newToken = (id: string = randomUUID()) => tokenFor(app, { id, role: 'customer', readOnly: false });
const me = (headers: Record<string, string> = {}) => app.inject({ method: 'GET', url: '/api/auth/me', headers });
/** Sends `count` requests one after another and returns their status codes. */
async function statuses(count: number, send: () => Promise<{ statusCode: number }>): Promise<number[]> {
  const codes: number[] = [];
  for (let i = 0; i < count; i++) codes.push((await send()).statusCode);
  return codes;
}

describe('a limit', () => {
  it('answers 429 in our error shape, and works again after the wait it names', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await start({ rateLimits: { user: 3 } });
    const headers = bearer(newToken());
    expect(await statuses(3, () => me(headers))).toEqual([200, 200, 200]);

    vi.advanceTimersByTime(20_000);
    const refused = await me(headers);
    expect(refused.statusCode).toBe(429);
    expect(refused.headers['retry-after']).toBe('40');
    expect(refused.json()).toEqual({
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many requests, try again in 40 s',
        details: { retry_after: 40 },
        request_id: refused.headers['x-request-id'],
      },
    });

    vi.advanceTimersByTime(39_000);
    expect((await me(headers)).statusCode).toBe(429); // refused requests do not extend the wait
    vi.advanceTimersByTime(1_000);
    expect(await statuses(4, () => me(headers))).toEqual([200, 200, 200, 429]);
  });

  it("does not let one user use up another's, even from the same IP", async () => {
    await start({ rateLimits: { user: 2 } });
    const [a, b] = [bearer(newToken()), bearer(newToken())];
    expect(await statuses(4, () => me(a))).toEqual([200, 200, 429, 429]);
    expect(await statuses(3, () => me(b))).toEqual([200, 200, 429]);
  });

  it('counts pings, new orders and other requests apart', async () => {
    await start({ rateLimits: { location: 1, orders: 1, user: 1 } });
    const headers = bearer(newToken()); // a customer: 403 for pings, 400 for an empty order
    const ping = () => app.inject({ method: 'POST', url: `/api/riders/${randomUUID()}/location`, headers });
    const order = () => app.inject({ method: 'POST', url: '/api/orders', headers, payload: {} });
    expect(await statuses(2, ping)).toEqual([403, 429]);
    expect(await statuses(2, order)).toEqual([400, 429]);
    expect(await statuses(2, () => me(headers))).toEqual([200, 429]);
  });

  it('counts a bad token by IP, never against the user it names', async () => {
    await start({ rateLimits: { user: 1, ip: 2 } });
    const victim = randomUUID();
    const forged = bearer(handMadeJwt('not-the-secret', { sub: victim, role: 'customer' }));
    expect(await statuses(3, () => me(forged))).toEqual([401, 401, 429]);
    expect((await me()).statusCode).toBe(429); // no token: the same IP limit
    expect((await me(bearer(newToken(victim)))).statusCode).toBe(200);
  });

  it('covers unknown URLs', async () => {
    await start({ rateLimits: { ip: 1 } });
    expect(await statuses(2, () => app.inject({ method: 'GET', url: '/nope' }))).toEqual([404, 429]);
  });
});

describe('never limited', () => {
  it('/health and the payment webhook, even after the IP has used up its limit', async () => {
    await start({ rateLimits: { ip: 1 } });
    expect(await statuses(2, () => me())).toEqual([401, 429]);
    const webhook = () => app.inject({ method: 'POST', url: '/api/payments/webhook', payload: '{}' });
    expect(new Set(await statuses(20, webhook))).toEqual(new Set([400])); // no signature, but no 429
    expect(new Set(await statuses(20, () => app.inject({ method: 'GET', url: '/health' })))).toEqual(new Set([200]));
  });

  it('a rider at twice the normal rate, with the default limits', async () => {
    await resetDb();
    await resetRedis();
    vi.useFakeTimers({ toFake: ['Date'] });
    const defaults = parseEnv({
      DATABASE_URL: 'postgres://u:p@localhost/x', REDIS_URL: 'redis://localhost', JWT_SECRET: 'x'.repeat(32), PAYMENT_WEBHOOK_SECRET: 'x',
    });
    await start({ rateLimits: { location: defaults.RATE_LIMIT_LOCATION, user: defaults.RATE_LIMIT_USER } });
    const riderId = randomUUID();
    const headers = bearer(tokenFor(app, { id: randomUUID(), role: 'rider', readOnly: false }, { riderId }));
    const url = `/api/riders/${riderId}`;

    const codes = new Set<number>();
    for (let second = 0; second < 120; second++) {
      // Every second instead of every 2 s; a ping every 2.5 s instead of every 5 s.
      codes.add((await app.inject({ method: 'GET', url: `${url}/offers`, headers })).statusCode);
      if (second % 5 === 0 || second % 5 === 2) {
        codes.add((await app.inject({ method: 'POST', url: `${url}/location`, headers, payload: { lat: 12.9, lng: 77.5 } })).statusCode);
      }
      vi.advanceTimersByTime(1_000);
    }
    expect(codes).toEqual(new Set([200, 202]));
    await resetRedis();
  });

  it('refuses to start with a limit a normal rider could reach', () => {
    const base = { DATABASE_URL: 'postgres://u:p@localhost/x', REDIS_URL: 'redis://localhost', JWT_SECRET: 'x'.repeat(32), PAYMENT_WEBHOOK_SECRET: 'x' };
    expect(() => parseEnv({ ...base, RATE_LIMIT_LOCATION: '12' })).toThrow(/RATE_LIMIT_LOCATION/);
    expect(() => parseEnv({ ...base, RATE_LIMIT_USER: '30' })).toThrow(/RATE_LIMIT_USER/);
  });
});

it('an open live stream counts as one request, against the user in ?token=', async () => {
  await resetDb();
  await start({ rateLimits: { user: 2, ip: 0 } });
  const order = await insertOrder();
  const token = newToken(order.customerId);
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const stream = await openSse(`${base}/api/orders/${order.id}/track?token=${token}`);
  expect(stream.response.status).toBe(200);
  for (let i = 0; i < 3; i++) await stream.next('heartbeat'); // stays open and keeps sending
  expect(await statuses(2, () => me(bearer(token)))).toEqual([200, 429]);
  expect(stream.ended()).toBe(false); // the limit does not cut a stream that is already open
  stream.close();
});

describe('the client IP', () => {
  const from = (ip: string) => ({ 'cf-connecting-ip': ip });

  it('ignores a made-up X-Forwarded-For, on Render too', async () => {
    await start({ rateLimits: { ip: 1 }, behindRender: true });
    const fake = (n: number) => ({ ...from('203.0.113.7'), 'x-forwarded-for': `198.51.100.${n}` });
    expect((await me(fake(1))).statusCode).toBe(401);
    expect((await me(fake(2))).statusCode).toBe(429);
  });

  it('comes from CF-Connecting-IP on Render', async () => {
    await start({ rateLimits: { ip: 1 }, behindRender: true });
    expect((await me(from('203.0.113.7'))).statusCode).toBe(401);
    expect((await me(from('203.0.113.8'))).statusCode).toBe(401);
    expect((await me(from('203.0.113.7'))).statusCode).toBe(429);
  });

  it('is the connection address elsewhere, or when the header is not an IP', async () => {
    await start({ rateLimits: { ip: 1 }, behindRender: false });
    expect((await me(from('203.0.113.7'))).statusCode).toBe(401);
    expect((await me(from('203.0.113.8'))).statusCode).toBe(429);
    await app.close();
    await start({ rateLimits: { ip: 1 }, behindRender: true });
    expect((await me(from('nonsense-1'))).statusCode).toBe(401);
    expect((await me(from('nonsense-2'))).statusCode).toBe(429);
  });

  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:0DB8:1:2::9', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
  ])('names %s as %s', (ip, name) => expect(normalizeIp(ip)).toBe(name));
});

it('deletes finished entries, and only those', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const counter = createCounter(60_000);
  counter.hit('old', 1);
  vi.advanceTimersByTime(30_000);
  counter.hit('new', 1);
  vi.advanceTimersByTime(30_000);
  counter.sweep();
  expect(counter.size()).toBe(1);
  expect(counter.hit('new', 1)).toBe(30); // still remembered
});

it('/docs shows 429 on every route except the two without a limit', async () => {
  await start({ evalEnabled: true });
  const spec = (await app.inject({ method: 'GET', url: '/docs/json' })).json();
  const without: string[] = [];
  for (const [path, methods] of Object.entries<Record<string, any>>(spec.paths)) {
    for (const [method, route] of Object.entries(methods)) {
      if (!route.responses['429']) without.push(`${method} ${path}`);
      else expect(route.responses['429'].description).toContain('Retry-After');
    }
  }
  expect(without.sort()).toEqual(['get /health', 'post /api/payments/webhook']);
});

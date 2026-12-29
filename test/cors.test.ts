// CORS: which websites may read our answers. app.inject() is enough for the headers; the live
// stream writes its own response, so it is tested over a real connection.
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App, type BuildAppOptions } from '../src/app.js';
import { parseEnv } from '../src/config.js';
import { closeDb } from '../src/db/client.js';
import { closeRedis } from '../src/redis.js';
import { tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { insertOrder } from './support/factories.js';
import { openSse } from './support/sse.js';
import { testEnv } from './support/test-env.js';

const SITE = 'http://localhost:5173'; // allowed by default
const STRANGER = 'https://other-site.example';

let app: App;
async function start(options: BuildAppOptions = {}): Promise<void> {
  app = await buildApp(options);
}
beforeEach(resetDb);
afterEach(async () => {
  await app?.close();
});
afterAll(async () => {
  await closeRedis();
  await closeDb();
});

const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers });
const preflight = (origin: string) =>
  app.inject({
    method: 'OPTIONS',
    url: '/api/orders',
    headers: {
      origin,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type,idempotency-key',
    },
  });

describe('CORS headers', () => {
  it('allows the website and lets it read our three headers', async () => {
    await start();
    const res = await get('/health', { origin: SITE });
    expect(res.statusCode).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(SITE);
    expect(res.headers['access-control-expose-headers']).toBe('Retry-After, X-Request-Id, Idempotent-Replayed');
    // Without Vary, a cache could give one site's answer to another.
    expect(res.headers.vary).toContain('Origin');
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('does not allow any other website', async () => {
    await start();
    for (const origin of [STRANGER, 'http://localhost:9999', `${SITE}.evil.example`, 'null']) {
      const res = await get('/health', { origin });
      expect(res.headers['access-control-allow-origin'], origin).toBeUndefined();
    }
  });

  it('changes nothing for callers without an Origin, such as curl or the simulator', async () => {
    await start();
    const res = await get('/health');
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('ok');
  });

  it("answers the browser's OPTIONS question with the methods and headers the site needs", async () => {
    await start();
    const res = await preflight(SITE);
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(SITE);
    expect(res.headers['access-control-allow-methods']).toBe('GET, POST');
    expect(res.headers['access-control-allow-headers']).toBe('Authorization, Content-Type, Idempotency-Key');
    expect((await preflight(STRANGER)).headers['access-control-allow-origin']).toBeUndefined();
  });

  it('is also on errors, so the page can read them: 401, 404 and 429', async () => {
    await start({ rateLimits: { ip: 2 } });
    const answers = [
      await get('/api/auth/me', { origin: SITE }),
      await get('/api/nothing-here', { origin: SITE }),
      await get('/api/auth/me', { origin: SITE }),
    ];
    expect(answers.map((res) => res.statusCode)).toEqual([401, 404, 429]);
    for (const res of answers) expect(res.headers['access-control-allow-origin']).toBe(SITE);
    expect(answers[2]!.headers['retry-after']).toBeDefined();
  });

  it('does not count OPTIONS questions in the rate limit', async () => {
    await start({ rateLimits: { ip: 1 } });
    for (let i = 0; i < 5; i++) expect((await preflight(SITE)).statusCode).toBe(204);
    expect((await get('/api/auth/me')).statusCode).toBe(401);
  });
});

describe('the live stream from another address', () => {
  it('can be read by the website, but not by another site', async () => {
    await start();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    const order = await insertOrder();
    const token = tokenFor(app, { id: order.customerId, role: 'customer', readOnly: false });
    // The same request a browser's EventSource makes: token in the URL, Origin in a header.
    const url = `http://127.0.0.1:${port}/api/orders/${order.id}/track?token=${token}`;

    const site = await openSse(url, { origin: SITE });
    expect(site.response.headers.get('access-control-allow-origin')).toBe(SITE);
    expect((await site.next()).event).toBe('snapshot');
    site.close();

    // The server still answers; the missing header is what makes the browser hide it.
    const stranger = await openSse(url, { origin: STRANGER });
    expect(stranger.response.headers.get('access-control-allow-origin')).toBeNull();
    stranger.close();
  });
});

describe('CORS_ORIGINS', () => {
  const parse = (value: string) => parseEnv({ ...testEnv, CORS_ORIGINS: value });

  it('defaults to the two local addresses of Vite', () => {
    expect(parseEnv(testEnv).CORS_ORIGINS).toEqual(['http://localhost:5173', 'http://localhost:4173']);
  });

  it('takes several addresses, with spaces', () => {
    expect(parse('https://site.example, http://localhost:5173').CORS_ORIGINS).toEqual([
      'https://site.example',
      'http://localhost:5173',
    ]);
  });

  it('refuses *, a path, a final slash, a missing https:// and an empty entry', () => {
    for (const bad of ['*', 'https://site.example/app', 'https://site.example/', 'site.example', 'https://site.example,']) {
      expect(() => parse(bad), bad).toThrow(/CORS_ORIGINS/);
    }
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('GET /health', () => {
  let app: App;

  beforeAll(async () => {
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns ok and the uptime', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(Number.isInteger(body.uptime_s)).toBe(true);
  });

  it('sends a request id header', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.headers['x-request-id']).toMatch(UUID);
  });

  it('GET / redirects to /docs and is not listed in the OpenAPI document', async () => {
    const res = await app.inject({ method: 'GET', url: '/' });

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/docs');
    const spec = (await app.inject({ method: 'GET', url: '/docs/json' })).json();
    expect(spec.paths['/']).toBeUndefined();
  });

  it('other unknown routes still give our 404 error format', async () => {
    for (const url of ['/index.html', '/api', '/docsx']) {
      const res = await app.inject({ method: 'GET', url });

      expect(res.statusCode, url).toBe(404);
      expect(res.json()).toEqual({
        error: { code: 'NOT_FOUND', message: expect.any(String), details: null, request_id: res.headers['x-request-id'] },
      });
    }
  });

  it('is listed in the OpenAPI document behind /docs', async () => {
    const res = await app.inject({ method: 'GET', url: '/docs/json' });

    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.paths['/health'].get.summary).toBe('Liveness check');
  });
});

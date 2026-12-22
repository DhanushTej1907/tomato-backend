import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildApp, type App } from '../src/app.js';
import { AppError } from '../src/lib/errors.js';

// Every error body must have exactly this shape.
function expectErrorShape(body: unknown, requestId: unknown) {
  expect(body).toEqual({
    error: {
      code: expect.any(String),
      message: expect.any(String),
      details: expect.anything(),
      request_id: requestId,
    },
  });
}

describe('error format', () => {
  let app: App;

  beforeAll(async () => {
    app = await buildApp();
    // Throwaway routes for this test only; production code has none of these.
    app.post(
      '/test/echo',
      { schema: { body: z.object({ name: z.string(), qty: z.number().int().positive() }) } },
      async (request) => request.body,
    );
    app.get('/test/conflict', async () => {
      throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order already has a rider');
    });
    app.get('/test/crash', async () => {
      throw new Error('secret db detail: password=hunter2');
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('unknown route gives 404 NOT_FOUND with the request id', async () => {
    const res = await app.inject({ method: 'GET', url: '/nope?token=abc' });

    expect(res.statusCode).toBe(404);
    const body = res.json();
    // details is null here; toEqual with expect.anything() rejects null, so check it apart.
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.error.details).toBeNull();
    expect(body.error.request_id).toBe(res.headers['x-request-id']);
    expect(body.error.message).not.toContain('token');
  });

  it('bad body gives 400 VALIDATION_ERROR naming the field', async () => {
    const res = await app.inject({ method: 'POST', url: '/test/echo', payload: { name: 'x', qty: -1 } });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expectErrorShape(body, res.headers['x-request-id']);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details).toEqual([{ path: 'body.qty', message: expect.any(String) }]);
  });

  it('ignores unknown body fields', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/test/echo',
      payload: { name: 'x', qty: 2, extra: true },
    });

    expect(res.statusCode).toBe(200);
  });

  it('malformed JSON gives 400 in our shape', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/test/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{"name": ',
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.code).toBe('BAD_REQUEST');
    expect(body.error.request_id).toBe(res.headers['x-request-id']);
  });

  it('AppError keeps its status and code', async () => {
    const res = await app.inject({ method: 'GET', url: '/test/conflict' });

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: 'ORDER_ALREADY_ASSIGNED',
      message: 'Order already has a rider',
    });
  });

  it('unexpected error gives 500 without leaking the message or a stack', async () => {
    const res = await app.inject({ method: 'GET', url: '/test/crash' });

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatchObject({ code: 'INTERNAL_ERROR', message: 'Internal server error' });
    expect(res.body).not.toContain('secret');
    expect(res.body).not.toContain('stack');
    expect(res.body).not.toContain('errors.test');
  });
});

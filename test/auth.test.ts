import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { config } from '../src/config.js';
import { closeDb } from '../src/db/client.js';
import { claimsFor } from '../src/modules/auth/tokens.js';
import {
  assertCanWrite,
  assertOwnRider,
  requireRole,
} from '../src/modules/auth/guards.js';
import { NO_LOGIN_PASSWORD_HASH } from '../src/modules/auth/service.js';
import {
  countTestLoginUsers,
  seedTestLogins,
  TEST_LOGIN_PASSWORD,
} from '../src/modules/auth/test-logins.js';
import { bearer, handMadeJwt, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { insertRider, insertUser } from './support/factories.js';

let app: App;

beforeAll(async () => {
  app = await buildApp();
  // Small routes that exist only in this test, to exercise the guards before the real
  // routes that use them (orders, riders) are built.
  app.get('/test/restaurant-only', { preHandler: requireRole('restaurant') }, async () => ({ ok: true }));
  app.get<{ Params: { id: string } }>(
    '/test/riders/:id',
    { preHandler: requireRole('rider') },
    async (request) => {
      assertOwnRider(request.user, request.params.id);
      return { ok: true };
    },
  );
  app.post('/test/admin-write', { preHandler: requireRole('admin') }, async (request) => {
    assertCanWrite(request.user);
    return { ok: true };
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await closeDb();
});

beforeEach(resetDb);

async function loginAs(email: string, password = TEST_LOGIN_PASSWORD) {
  return app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
}

describe('POST /api/auth/login', () => {
  beforeEach(seedTestLogins);

  it('logs in each seeded role and puts the right ids in the token', async () => {
    for (const role of ['customer', 'restaurant', 'rider', 'admin']) {
      const res = await loginAs(`${role}@tomato.test`);
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.token_type).toBe('Bearer');
      expect(body.user.role).toBe(role);

      const claims = app.jwt.decode<Record<string, unknown>>(body.token)!;
      expect(claims.role).toBe(role);
      expect(claims.rider_id).toBe(role === 'rider' ? body.user.rider_id : null);
      expect(claims.restaurant_id).toBe(role === 'restaurant' ? body.user.restaurant_id : null);
      expect(claims.read_only).toBe(role === 'admin');
      // Expires in 7 days by default: long enough for any grading session.
      expect((claims.exp as number) - (claims.iat as number)).toBe(7 * 24 * 3600);
    }
  });

  it('gives riders and restaurants a real id in the token', async () => {
    const rider = (await loginAs('rider@tomato.test')).json();
    const restaurant = (await loginAs('restaurant@tomato.test')).json();

    expect(rider.user.rider_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(restaurant.user.restaurant_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('accepts the email in any case', async () => {
    const res = await loginAs('Rider@Tomato.Test');

    expect(res.statusCode).toBe(200);
  });

  it('refuses a wrong password with 401 INVALID_CREDENTIALS', async () => {
    const res = await loginAs('rider@tomato.test', 'wrong-password');

    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('INVALID_CREDENTIALS');
  });

  it('answers an unknown email exactly like a wrong password', async () => {
    const wrongPassword = (await loginAs('rider@tomato.test', 'wrong-password')).json().error;
    const unknownEmail = (await loginAs('nobody@tomato.test')).json().error;

    expect(unknownEmail.code).toBe(wrongPassword.code);
    expect(unknownEmail.message).toBe(wrongPassword.message);
  });

  it('never lets a password-less (eval) user log in', async () => {
    await insertUser({ email: 'eval@eval.test', passwordHash: NO_LOGIN_PASSWORD_HASH });

    expect((await loginAs('eval@eval.test', NO_LOGIN_PASSWORD_HASH)).statusCode).toBe(401);
    expect((await loginAs('eval@eval.test', '')).statusCode).toBe(400);
  });

  it('refuses a missing body field with 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'rider@tomato.test' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });
});

describe('seedTestLogins', () => {
  it('can run twice without failing or making duplicates', async () => {
    await seedTestLogins();
    await seedTestLogins();

    expect(await countTestLoginUsers()).toBe(4);
    expect((await loginAs('restaurant@tomato.test')).statusCode).toBe(200);
  });
});

describe('checking a token: GET /api/auth/me', () => {
  it('refuses a request with no token', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/auth/me' });

    expect(res.statusCode).toBe(401);
    expect(res.json().error).toMatchObject({ code: 'UNAUTHORIZED', message: 'Missing bearer token' });
  });

  it('refuses a token that is not a JWT', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/auth/me', headers: bearer('garbage') });

    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHORIZED');
  });

  it('refuses a header that is not "Bearer <token>"', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: 'Basic abc' },
    });

    expect(res.statusCode).toBe(401);
  });

  it('accepts a hand-made token signed with our secret (so the helper below is valid)', async () => {
    const user = await insertUser();
    const now = Math.floor(Date.now() / 1000);
    const token = handMadeJwt(config.JWT_SECRET, { ...claimsFor(user), iat: now, exp: now + 60 });

    const res = await app.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(token) });

    expect(res.statusCode).toBe(200);
  });

  it('refuses a token signed with another secret', async () => {
    const now = Math.floor(Date.now() / 1000);
    const forged = handMadeJwt('some-other-secret-that-is-at-least-32-chars', {
      sub: randomUUID(),
      role: 'admin',
      rider_id: null,
      restaurant_id: null,
      read_only: false,
      iat: now,
      exp: now + 3600,
    });

    const res = await app.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(forged) });

    expect(res.statusCode).toBe(401);
  });

  it('refuses a real token whose payload was changed', async () => {
    const user = await insertUser({ role: 'customer' });
    const [header, , signature] = tokenFor(app, user).split('.');
    // Same signature, but the payload now claims to be an admin.
    const fakePayload = Buffer.from(
      JSON.stringify({ sub: user.id, role: 'admin', rider_id: null, restaurant_id: null, read_only: false }),
    ).toString('base64url');

    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: bearer(`${header}.${fakePayload}.${signature}`),
    });

    expect(res.statusCode).toBe(401);
  });

  it('refuses an expired token', async () => {
    const user = await insertUser();
    const now = Math.floor(Date.now() / 1000);
    // Correctly signed, but issued two hours ago and valid for one hour.
    const expired = handMadeJwt(config.JWT_SECRET, { ...claimsFor(user), iat: now - 7200, exp: now - 3600 });

    const res = await app.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(expired) });

    expect(res.statusCode).toBe(401);
    expect(res.json().error.message).toBe('Invalid or expired token');
  });

  it('returns who the token belongs to', async () => {
    const user = await insertUser({ role: 'rider' });
    const rider = await insertRider({ userId: user.id });

    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: bearer(tokenFor(app, user, { riderId: rider.id })),
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      id: user.id,
      role: 'rider',
      rider_id: rider.id,
      restaurant_id: null,
      read_only: false,
    });
  });
});

describe('guards', () => {
  it('refuses the wrong role with 403', async () => {
    const customer = await insertUser({ role: 'customer' });

    const res = await app.inject({
      method: 'GET',
      url: '/test/restaurant-only',
      headers: bearer(tokenFor(app, customer)),
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it("refuses another rider's id with 403, and allows the rider's own", async () => {
    const me = await insertRider();
    const other = await insertRider();
    const myUser = { id: me.userId, role: 'rider' as const, readOnly: false };
    const headers = bearer(tokenFor(app, myUser, { riderId: me.id }));

    const mine = await app.inject({ method: 'GET', url: `/test/riders/${me.id}`, headers });
    const theirs = await app.inject({ method: 'GET', url: `/test/riders/${other.id}`, headers });

    expect(mine.statusCode).toBe(200);
    expect(theirs.statusCode).toBe(403);
    expect(theirs.json().error.code).toBe('FORBIDDEN');
  });

  it('refuses any change from the read-only admin, and allows a full admin', async () => {
    await seedTestLogins();
    const publicAdmin = (await loginAs('admin@tomato.test')).json().token;
    const fullAdmin = await insertUser({ role: 'admin', readOnly: false });

    const refused = await app.inject({ method: 'POST', url: '/test/admin-write', headers: bearer(publicAdmin) });
    const allowed = await app.inject({
      method: 'POST',
      url: '/test/admin-write',
      headers: bearer(tokenFor(app, fullAdmin)),
    });

    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe('READ_ONLY_ADMIN');
    expect(allowed.statusCode).toBe(200);
  });
});

describe('OpenAPI', () => {
  it('has a bearer scheme, so /docs shows an Authorize button', async () => {
    const spec = (await app.inject({ method: 'GET', url: '/docs/json' })).json();

    expect(spec.components.securitySchemes.bearerAuth).toMatchObject({ type: 'http', scheme: 'bearer' });
    expect(spec.paths['/api/auth/me'].get.security).toEqual([{ bearerAuth: [] }]);
    expect(spec.paths['/api/auth/login'].post.summary).toBeTruthy();
  });
});

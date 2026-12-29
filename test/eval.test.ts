import { inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { parseEnv } from '../src/config.js';
import { closeDb, db } from '../src/db/client.js';
import { restaurants, riders } from '../src/db/schema.js';
import { haversineKm } from '../src/lib/geo.js';
import { findNearby } from '../src/modules/riders/location.js';
import { closeRedis, redis } from '../src/redis.js';
import { bearer } from './support/auth.js';
import { resetDb } from './support/db.js';
import { resetRedis } from './support/redis.js';
import { testEnv } from './support/test-env.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NEAR = { lat: 12.9716, lng: 77.5946 };

let app: App;

beforeAll(async () => {
  app = await buildApp({ evalEnabled: true });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await closeDb();
  await closeRedis();
});

beforeEach(async () => {
  await resetDb();
  await resetRedis();
});
afterEach(() => vi.restoreAllMocks());

const createActors = (payload: object) =>
  app.inject({ method: 'POST', url: '/api/eval/actors', payload });

describe('POST /api/eval/actors', () => {
  it('returns exactly the shape the brief gives', async () => {
    const res = await createActors({ riders: 3, restaurants: 2, customers: 4, near: NEAR, rider_capacity: 2 });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(body.riders).toHaveLength(3);
    expect(body.restaurants).toHaveLength(2);
    expect(body.customers).toHaveLength(4);
    for (const rider of body.riders) {
      expect(Object.keys(rider).sort()).toEqual(['capacity', 'id', 'token']);
      expect(rider.id).toMatch(UUID);
      expect(rider.capacity).toBe(2);
    }
    for (const actor of [...body.restaurants, ...body.customers]) {
      expect(Object.keys(actor).sort()).toEqual(['id', 'token']);
      expect(actor.id).toMatch(UUID);
    }
  });

  it('gives each actor a working token with the right role and id', async () => {
    const body = (await createActors({ riders: 1, restaurants: 1, customers: 1, near: NEAR })).json();

    const me = async (token: string) =>
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(token) })).json();

    const rider = await me(body.riders[0].token);
    expect(rider).toMatchObject({ role: 'rider', rider_id: body.riders[0].id, read_only: false });

    const restaurant = await me(body.restaurants[0].token);
    expect(restaurant).toMatchObject({ role: 'restaurant', restaurant_id: body.restaurants[0].id });

    const customer = await me(body.customers[0].token);
    expect(customer).toMatchObject({ role: 'customer', id: body.customers[0].id });
  });

  it('stores riders with the asked capacity and places restaurants within 2 km of "near"', async () => {
    const body = (await createActors({ riders: 20, restaurants: 30, near: NEAR, rider_capacity: 3 })).json();

    const riderRows = await db
      .select()
      .from(riders)
      .where(inArray(riders.id, body.riders.map((r: { id: string }) => r.id)));
    expect(riderRows).toHaveLength(20);
    expect(riderRows.every((row) => row.capacity === 3 && row.activeLoad === 0)).toBe(true);

    const restaurantRows = await db
      .select()
      .from(restaurants)
      .where(inArray(restaurants.id, body.restaurants.map((r: { id: string }) => r.id)));
    expect(restaurantRows).toHaveLength(30);
    for (const row of restaurantRows) {
      expect(haversineKm(NEAR, row)).toBeLessThanOrEqual(2.001);
    }
  });

  it('gives every rider a starting position near "near", so they are online at once', async () => {
    const body = (await createActors({ riders: 25, near: NEAR })).json();

    const found = await findNearby(NEAR.lat, NEAR.lng, 3);

    expect(found.map((r) => r.riderId).sort()).toEqual(body.riders.map((r: { id: string }) => r.id).sort());
    expect(found.every((r) => r.distanceKm <= 2.01)).toBe(true);
  });

  it('still returns every actor when Redis fails after the commit', async () => {
    vi.spyOn(redis, 'pipeline').mockImplementation(() => {
      throw new Error('Connection is closed');
    });

    const res = await createActors({ riders: 3, customers: 1, near: NEAR });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.riders).toHaveLength(3);
    const riderRows = await db
      .select()
      .from(riders)
      .where(inArray(riders.id, body.riders.map((r: { id: string }) => r.id)));
    expect(riderRows).toHaveLength(3);
  });

  it('uses defaults for missing fields and ignores unknown ones', async () => {
    const res = await createActors({ riders: 1, surprise: 'ignored' });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.riders[0].capacity).toBe(2);
    expect(body.restaurants).toEqual([]);
    expect(body.customers).toEqual([]);
  });

  it('refuses counts above the maximum, and bad coordinates, with 400', async () => {
    const tooMany = await createActors({ riders: 501 });
    const badNear = await createActors({ riders: 1, near: { lat: 91, lng: 0 } });
    // Riders go into Redis GEO, which cannot store latitudes beyond ±85.05°.
    const beyondGeoLimit = await createActors({ riders: 1, near: { lat: 86, lng: 0 } });

    expect(tooMany.statusCode).toBe(400);
    expect(tooMany.json().error.code).toBe('VALIDATION_ERROR');
    expect(badNear.statusCode).toBe(400);
    expect(beyondGeoLimit.statusCode).toBe(400);
  });

  it('is in /docs, with the brief field names', async () => {
    const spec = (await app.inject({ method: 'GET', url: '/docs/json' })).json();
    const route = spec.paths['/api/eval/actors'].post;

    const bodySchema = route.requestBody.content['application/json'].schema;
    expect(Object.keys(bodySchema.properties).sort()).toEqual([
      'customers',
      'near',
      'restaurants',
      'rider_capacity',
      'riders',
    ]);
  });
});

describe('POST /api/eval/actors when EVAL_ENABLED is not true', () => {
  let disabledApp: App;

  beforeAll(async () => {
    disabledApp = await buildApp({ evalEnabled: false });
    await disabledApp.ready();
  });

  afterAll(async () => {
    await disabledApp.close();
  });

  it('answers 404 in our error shape, as if the route did not exist', async () => {
    const res = await disabledApp.inject({ method: 'POST', url: '/api/eval/actors', payload: { riders: 1 } });

    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('is not listed in /docs', async () => {
    const spec = (await disabledApp.inject({ method: 'GET', url: '/docs/json' })).json();

    expect(spec.paths['/api/eval/actors']).toBeUndefined();
  });
});

describe('POST /api/eval/actors with an EVAL_KEY', () => {
  const evalKey = 'made-up-eval-key-for-tests';
  let locked: App;
  beforeAll(async () => {
    locked = await buildApp({ evalEnabled: true, evalKey });
  });
  afterAll(() => locked.close());
  const create = (headers: Record<string, string>, payload: object = { customers: 1 }) =>
    locked.inject({ method: 'POST', url: '/api/eval/actors', headers, payload });

  it('works with the right key', async () => {
    const res = await create({ 'x-eval-key': evalKey });
    expect(res.statusCode).toBe(200);
    expect(res.json().customers).toHaveLength(1);
  });

  it('answers 401 without it or with a wrong one, before looking at the body, and creates nothing', async () => {
    const wrong = [{}, { 'x-eval-key': '' }, { 'x-eval-key': evalKey.slice(0, -1) }, { 'x-eval-key': `${evalKey}x` }, { 'x-eval-key': evalKey.toUpperCase() }];
    for (const headers of wrong) {
      for (const payload of [{ restaurants: 1 }, { restaurants: 'many' }]) {
        const res = await create(headers as Record<string, string>, payload);
        expect(res.statusCode).toBe(401);
        expect(res.json().error.code).toBe('UNAUTHORIZED');
        expect(res.body).not.toContain(evalKey);
      }
    }
    expect(await db.select().from(restaurants)).toEqual([]);
  });

  it('refuses a key that is short or has spaces at startup, without printing it', () => {
    for (const bad of ['short', 'has a space in the middle']) {
      const parse = () => parseEnv({ ...testEnv, EVAL_KEY: bad });
      expect(parse).toThrow(/EVAL_KEY: must be 16/);
      expect(parse).toThrow(expect.objectContaining({ message: expect.not.stringContaining(bad) }));
    }
    expect(parseEnv({ ...testEnv, EVAL_KEY: '' }).EVAL_KEY).toBeUndefined();
  });
});

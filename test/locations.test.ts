// Rider locations: the ping endpoint and the Redis location store. The clock is injected
// (every store function takes nowMs), so "silent for 60 s" is tested without sleeping.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { haversineKm } from '../src/lib/geo.js';
import {
  findNearby,
  getPosition,
  getPositions,
  lastPingAt,
  recordPing,
  recordPings,
  removeStale,
  ridersActive,
} from '../src/modules/riders/location.js';
import { sweepOnce } from '../src/modules/riders/sweeper.js';
import { closeRedis, redis } from '../src/redis.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetRedis } from './support/redis.js';

const CENTER = { lat: 12.9716, lng: 77.5946 };
// About 1 km of latitude, in degrees.
const KM = 1 / 111.32;

let app: App;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await closeRedis();
});

beforeEach(resetRedis);
afterEach(() => vi.restoreAllMocks());

// The route trusts the signed token alone, so no database rows are needed.
const riderToken = (riderId: string) =>
  tokenFor(app, { id: randomUUID(), role: 'rider', readOnly: false }, { riderId });

const ping = (riderId: string, payload: object, token = riderToken(riderId)) =>
  app.inject({ method: 'POST', url: `/api/riders/${riderId}/location`, headers: bearer(token), payload });

/** A stand-in for redis.pipeline() whose exec() does what the test says. */
function fakePipeline(exec: () => Promise<unknown>) {
  const fake = { geoadd: () => fake, zadd: () => fake, exec };
  return fake as unknown as ReturnType<typeof redis.pipeline>;
}

describe('POST /api/riders/:id/location', () => {
  it('answers 202 and stores the position in Redis', async () => {
    const riderId = randomUUID();

    const res = await ping(riderId, { lat: 12.97, lng: 77.59 });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ received: true });
    const position = await getPosition(riderId);
    // Redis GEO stores points on a grid, accurate to well under a metre.
    expect(position?.lat).toBeCloseTo(12.97, 4);
    expect(position?.lng).toBeCloseTo(77.59, 4);
    expect(position?.online).toBe(true);
  });

  it('accepts latitude/longitude as aliases, and lat/lng win if both are sent', async () => {
    const aliasRider = randomUUID();
    const bothRider = randomUUID();

    const alias = await ping(aliasRider, { latitude: 12.95, longitude: 77.6 });
    const both = await ping(bothRider, { lat: 12.9, latitude: 13.5, lng: 77.5, longitude: 78 });

    expect(alias.statusCode).toBe(202);
    expect(both.statusCode).toBe(202);
    const aliasPosition = await getPosition(aliasRider);
    expect(aliasPosition?.lat).toBeCloseTo(12.95, 4);
    expect(aliasPosition?.lng).toBeCloseTo(77.6, 4);
    const bothPosition = await getPosition(bothRider);
    expect(bothPosition?.lat).toBeCloseTo(12.9, 4);
    expect(bothPosition?.lng).toBeCloseTo(77.5, 4);
  });

  it("refuses another rider's id with 403, and stores nothing", async () => {
    const me = randomUUID();
    const someoneElse = randomUUID();

    const res = await ping(someoneElse, { lat: 12.97, lng: 77.59 }, riderToken(me));

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect(await getPosition(someoneElse)).toBeNull();
  });

  it('needs a rider token: none is 401, a customer is 403', async () => {
    const riderId = randomUUID();
    const customerToken = tokenFor(app, { id: randomUUID(), role: 'customer', readOnly: false });

    const noToken = await app.inject({
      method: 'POST',
      url: `/api/riders/${riderId}/location`,
      payload: { lat: 12.97, lng: 77.59 },
    });
    const customer = await ping(riderId, { lat: 12.97, lng: 77.59 }, customerToken);

    expect(noToken.statusCode).toBe(401);
    expect(customer.statusCode).toBe(403);
  });

  it.each([
    ['lat above 90', { lat: 91, lng: 77.59 }],
    ['lat beyond the Redis GEO limit', { lat: 86, lng: 77.59 }],
    ['lng above 180', { lat: 12.97, lng: 181 }],
    ['missing lng', { lat: 12.97 }],
    ['an empty body', {}],
    ['lat as a string', { lat: '12.97', lng: 77.59 }],
    ['latitude alias out of range', { latitude: 91, longitude: 77.59 }],
  ])('refuses %s with 400 VALIDATION_ERROR', async (_name, payload) => {
    const riderId = randomUUID();

    const res = await ping(riderId, payload);

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(await getPosition(riderId)).toBeNull();
  });

  it('refuses a rider id that is not a UUID with 400', async () => {
    const res = await ping('not-a-uuid', { lat: 12.97, lng: 77.59 }, riderToken('not-a-uuid'));

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('answers 503 in the error shape when a Redis call fails, and /health still answers 200', async () => {
    const riderId = randomUUID();
    vi.spyOn(redis, 'pipeline').mockReturnValue(fakePipeline(() => Promise.reject(new Error('Command timed out'))));

    const res = await ping(riderId, { lat: 12.97, lng: 77.59 });
    const health = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      error: {
        code: 'LOCATION_UNAVAILABLE',
        message: 'Location store is unavailable, try again shortly',
        details: null,
        request_id: expect.any(String),
      },
    });
    expect(health.statusCode).toBe(200);
  });

  it('answers 503 when a command inside the pipeline fails (ioredis does not throw for those)', async () => {
    const riderId = randomUUID();
    vi.spyOn(redis, 'pipeline').mockReturnValue(
      fakePipeline(async () => [
        [new Error('OOM command not allowed'), null],
        [null, 1],
      ]),
    );

    const res = await ping(riderId, { lat: 12.97, lng: 77.59 });

    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('LOCATION_UNAVAILABLE');
  });

  it('is in /docs with a 202 response and the lat/lng example', async () => {
    const spec = (await app.inject({ method: 'GET', url: '/docs/json' })).json();
    const route = spec.paths['/api/riders/{id}/location'].post;

    expect(route.responses['202']).toBeDefined();
    expect(route.responses['503']).toBeDefined();
    // The swagger plugin moves the schema's example up to the media type.
    const json = route.requestBody.content['application/json'];
    expect(json.example).toEqual({ lat: 12.9716, lng: 77.5946 });
    expect(Object.keys(json.schema.properties)).toEqual(['lat', 'lng', 'latitude', 'longitude']);
  });
});

describe('location store', () => {
  it('finds riders nearest first, with their distances', async () => {
    const [near, middle, far] = [randomUUID(), randomUUID(), randomUUID()];
    // Recorded out of order on purpose.
    await recordPing(far, CENTER.lat + 2.5 * KM, CENTER.lng);
    await recordPing(near, CENTER.lat + 0.5 * KM, CENTER.lng);
    await recordPing(middle, CENTER.lat, CENTER.lng + 1.5 * KM);

    const found = await findNearby(CENTER.lat, CENTER.lng, 3);

    expect(found.map((rider) => rider.riderId)).toEqual([near, middle, far]);
    for (const rider of found) {
      // Redis and our haversine use slightly different Earth radii: allow 1%.
      expect(rider.distanceKm).toBeCloseTo(haversineKm(CENTER, rider), 1);
    }
  });

  it('leaves out riders beyond the radius', async () => {
    const inside = randomUUID();
    const outside = randomUUID();
    await recordPing(inside, CENTER.lat + 1 * KM, CENTER.lng);
    await recordPing(outside, CENTER.lat + 4 * KM, CENTER.lng);

    const found = await findNearby(CENTER.lat, CENTER.lng, 3);

    expect(found.map((rider) => rider.riderId)).toEqual([inside]);
  });

  it('leaves out a rider silent for 60 s, without sleeping', async () => {
    const now = Date.now();
    const recent = randomUUID();
    const silent = randomUUID();
    await recordPing(recent, CENTER.lat, CENTER.lng, now - 59_000);
    await recordPing(silent, CENTER.lat, CENTER.lng, now - 61_000);

    const found = await findNearby(CENTER.lat, CENTER.lng, 3, now);

    expect(found.map((rider) => rider.riderId)).toEqual([recent]);
    expect((await getPosition(silent, now))?.online).toBe(false);
  });

  it('treats a rider as offline at exactly 60 s', async () => {
    const now = Date.now();
    const riderId = randomUUID();
    await recordPing(riderId, CENTER.lat, CENTER.lng, now - 60_000);

    expect(await findNearby(CENTER.lat, CENTER.lng, 3, now)).toEqual([]);
  });

  it('records many riders in one pipeline, and an empty list sends nothing', async () => {
    const pipelineSpy = vi.spyOn(redis, 'pipeline');
    const ids = [randomUUID(), randomUUID(), randomUUID()];

    await recordPings([]);
    expect(pipelineSpy).not.toHaveBeenCalled();

    await recordPings(ids.map((riderId) => ({ riderId, ...CENTER })));
    expect(pipelineSpy).toHaveBeenCalledTimes(1);
    expect(await redis.zcard('riders:seen')).toBe(3);
  });

  it('returns [] without calling ZMSCORE when nobody is in range', async () => {
    await recordPing(randomUUID(), CENTER.lat, CENTER.lng);
    const zmscoreSpy = vi.spyOn(redis, 'zmscore');

    // Delhi, about 1,700 km away.
    const found = await findNearby(28.6139, 77.209, 3);

    expect(found).toEqual([]);
    expect(zmscoreSpy).not.toHaveBeenCalled();
  });

  it('removeStale deletes only riders silent for 30 min, from both keys', async () => {
    const now = Date.now();
    const fresh = randomUUID();
    const offline = randomUUID(); // silent 90 s: offline, but its last position is kept
    const forgotten = randomUUID(); // silent 31 min
    await recordPing(fresh, CENTER.lat, CENTER.lng, now - 10_000);
    await recordPing(offline, CENTER.lat, CENTER.lng, now - 90_000);
    await recordPing(forgotten, CENTER.lat, CENTER.lng, now - 31 * 60_000);

    const removed = await removeStale(now);

    expect(removed).toBe(1);
    expect((await redis.zrange('riders:seen', 0, -1)).sort()).toEqual([fresh, offline].sort());
    // riders:geo is a sorted set underneath, so ZRANGE lists its members.
    expect((await redis.zrange('riders:geo', 0, -1)).sort()).toEqual([fresh, offline].sort());
    // Kept, but still offline for dispatch.
    expect((await getPosition(offline, now))?.online).toBe(false);
  });

  it('silent riders, however many and however close, do not hide an online rider', async () => {
    const now = Date.now();
    // 30 riders silent for 2 min, standing right at the restaurant.
    await recordPings(
      Array.from({ length: 30 }, () => ({ riderId: randomUUID(), ...CENTER })),
      now - 120_000,
    );
    const online = randomUUID();
    await recordPing(online, CENTER.lat + 2 * KM, CENTER.lng, now);

    const found = await findNearby(CENTER.lat, CENTER.lng, 3, now);

    expect(found.map((rider) => rider.riderId)).toEqual([online]);
  });

  it('getPositions reads several riders in one pipeline, and an empty list sends nothing', async () => {
    const now = Date.now();
    const a = randomUUID();
    const b = randomUUID();
    await recordPing(a, CENTER.lat, CENTER.lng, now);
    await recordPing(b, CENTER.lat + KM, CENTER.lng, now - 120_000);
    const pipelineSpy = vi.spyOn(redis, 'pipeline');

    expect((await getPositions([])).size).toBe(0);
    expect(pipelineSpy).not.toHaveBeenCalled();

    const positions = await getPositions([a, b, randomUUID()], now);
    expect(pipelineSpy).toHaveBeenCalledTimes(1);
    expect([...positions.keys()].sort()).toEqual([a, b].sort());
    expect(positions.get(a)).toMatchObject({ lastSeenMs: now, online: true });
    expect(positions.get(b)).toMatchObject({ lastSeenMs: now - 120_000, online: false });
  });

  it('removeStale sends no writes when nobody is stale', async () => {
    const now = Date.now();
    await recordPing(randomUUID(), CENTER.lat, CENTER.lng, now);
    const pipelineSpy = vi.spyOn(redis, 'pipeline');

    expect(await removeStale(now)).toBe(0);
    expect(pipelineSpy).not.toHaveBeenCalled();
  });
});

describe('location sweeper', () => {
  it('does nothing while no rider is active, and sweeps while one is', async () => {
    const now = Date.now();
    const stale = randomUUID();
    // The newest ping this process has seen is now (other tests pinged just before), so
    // ten minutes from now riders are no longer active.
    await recordPing(randomUUID(), CENTER.lat, CENTER.lng, now);
    await recordPing(stale, CENTER.lat, CENTER.lng, now - 31 * 60_000);

    const whileIdle = await sweepOnce(now + 600_000);
    expect(whileIdle).toBe(0);
    expect(await redis.zscore('riders:seen', stale)).not.toBeNull();

    const whileActive = await sweepOnce(now);
    expect(whileActive).toBe(1);
    expect(await redis.zscore('riders:seen', stale)).toBeNull();
  });

  it('sends Redis no command once nobody has pinged for 75 s, though silent riders are still stored', async () => {
    const now = Date.now();
    await recordPing(randomUUID(), CENTER.lat, CENTER.lng, now);
    const last = lastPingAt();
    const zrangeSpy = vi.spyOn(redis, 'zrangebyscore');
    const pipelineSpy = vi.spyOn(redis, 'pipeline');

    expect(await sweepOnce(last + 76_000)).toBe(0);

    expect(zrangeSpy).not.toHaveBeenCalled();
    expect(pipelineSpy).not.toHaveBeenCalled();
    expect(await redis.zcard('riders:seen')).toBe(1);
  });
});

describe('idle mode with the 30 min retention', () => {
  it('still starts 75 s after the last ping, while positions are still stored', async () => {
    await recordPing(randomUUID(), CENTER.lat, CENTER.lng);
    const last = lastPingAt();

    expect(ridersActive(last + 75_000)).toBe(true);
    expect(ridersActive(last + 76_000)).toBe(false);
    // Nothing removed the position: idle mode does not depend on the store being empty.
    expect(await redis.zcard('riders:geo')).toBe(1);
  });
});

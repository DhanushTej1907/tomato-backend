// GET /api/orders/:id/track over a real HTTP connection (app.listen on a free port, then
// fetch), plus the live part of GET /api/orders/:id. Heartbeats run every 0.5 s in tests
// (test-env.ts), so "within one heartbeat" takes well under a second.
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { closeDb, db, pool } from '../src/db/client.js';
import { orders } from '../src/db/schema.js';
import { events } from '../src/events.js';
import type { Role } from '../src/modules/auth/tokens.js';
import { recordPing } from '../src/modules/riders/location.js';
import { trackingStatsForTests } from '../src/modules/tracking/hub.js';
import { closeRedis, redis } from '../src/redis.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { CENTER, kmNorth, resetDispatchMemory, waitFor } from './support/dispatch.js';
import { insertOffer, insertOrder, insertRestaurant, insertRider, insertUser } from './support/factories.js';
import { resetRedis } from './support/redis.js';
import { openSse, type SseClient } from './support/sse.js';

// No dispatch in this file: the hooks are spies, so no BullMQ queue is used.
vi.mock('../src/modules/dispatch/hooks.js', () => ({
  onOrderReady: vi.fn(async () => {}),
  onCapacityFreed: vi.fn(async () => 0),
  onOrderCancelled: vi.fn(() => {}),
  onOfferDeclined: vi.fn(async () => {}),
  searchWaitingOrders: vi.fn(async () => 0),
  ACCEPT_SEARCH_LIMIT: 2,
}));

let app: App;
let baseUrl: string;
const clients: SseClient[] = [];

async function listen(target: App): Promise<string> {
  await target.listen({ port: 0, host: '127.0.0.1' });
  return `http://127.0.0.1:${(target.server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  app = await buildApp();
  baseUrl = await listen(app);
});

afterAll(async () => {
  await app.close();
  await closeRedis();
  await closeDb();
});

beforeEach(async () => {
  await resetDb();
  await resetRedis();
  resetDispatchMemory();
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) client.close();
  // Every test leaves the hub empty again.
  await waitFor(async () => trackingStatsForTests().streams === 0, 3_000, 'all streams to close');
});

// The customer's drop point, 3 km south of the restaurant (which is at CENTER).
const DROP = kmNorth(-3);

/** An order at a fresh restaurant, plus a token for each party. */
async function fixture(status: (typeof orders.$inferSelect)['status'], { withRider = false } = {}) {
  const restaurant = await insertRestaurant();
  const rider = await insertRider({ activeLoad: withRider ? 1 : 0 });
  const order = await insertOrder({
    restaurantId: restaurant.id,
    status,
    dropLat: DROP.lat,
    dropLng: DROP.lng,
    paymentStatus: status === 'PLACED' ? 'PENDING' : 'PAID',
    riderId: withRider ? rider.id : null,
  });
  const token = (role: Role) => {
    if (role === 'customer') return tokenFor(app, { id: order.customerId, role, readOnly: false });
    if (role === 'restaurant')
      return tokenFor(app, { id: restaurant.ownerUserId, role, readOnly: false }, { restaurantId: restaurant.id });
    if (role === 'rider') return tokenFor(app, { id: rider.userId, role, readOnly: false }, { riderId: rider.id });
    return tokenFor(app, { id: randomUUID(), role, readOnly: false });
  };
  return { restaurant, rider, order, token };
}

async function track(orderId: string, token: string | null, { viaQuery = true, url = baseUrl } = {}) {
  const query = token && viaQuery ? `?token=${encodeURIComponent(token)}` : '';
  const headers: Record<string, string> = token && !viaQuery ? { authorization: `Bearer ${token}` } : {};
  const client = await openSse(`${url}/api/orders/${orderId}/track${query}`, headers);
  clients.push(client);
  return client;
}

const setStatus = (orderId: string, status: string, token: string) =>
  app.inject({ method: 'POST', url: `/api/orders/${orderId}/status`, headers: bearer(token), payload: { status } });

const ping = (riderId: string, point: { lat: number; lng: number }, token: string) =>
  app.inject({ method: 'POST', url: `/api/riders/${riderId}/location`, headers: bearer(token), payload: point });

describe('the stream', () => {
  it('starts with a snapshot, then sends a status change', async () => {
    const { order, token } = await fixture('ACCEPTED');
    const stream = await track(order.id, token('customer'));

    expect(stream.response.status).toBe(200);
    const snapshot = await stream.next();
    expect(snapshot.event).toBe('snapshot');
    expect(snapshot.data).toMatchObject({ order_id: order.id, status: 'ACCEPTED', rider: null, eta: null });

    expect((await setStatus(order.id, 'READY', token('restaurant'))).statusCode).toBe(200);
    expect((await stream.next()).data).toMatchObject({ order_id: order.id, status: 'READY' });
    expect(stream.events[1]!.event).toBe('status');
  });

  it('sends headers that stop proxies buffering, and keeps headers set before the stream (x-request-id)', async () => {
    const { order, token } = await fixture('ACCEPTED');
    const stream = await track(order.id, token('customer'), { viaQuery: false });

    expect(stream.response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(stream.response.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(stream.response.headers.get('x-accel-buffering')).toBe('no');
    expect(stream.response.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    await stream.next('snapshot');
  });

  it('shows the rider on accept; each ping moves them and the ETA falls', async () => {
    const { order, rider, token } = await fixture('READY');
    const offer = await insertOffer({ orderId: order.id, riderId: rider.id });
    const stream = await track(order.id, token('customer'));
    expect((await stream.next()).data.rider).toBeNull();

    const accept = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${offer.id}/accept`,
      headers: bearer(token('rider')),
    });
    expect(accept.statusCode).toBe(200);
    const assigned = await stream.next('location');
    expect(assigned.data.rider).toMatchObject({ id: rider.id, location: null, location_status: 'UNKNOWN' });

    const etas: number[] = [];
    for (const km of [5, 3, 1]) {
      expect((await ping(rider.id, kmNorth(km), token('rider'))).statusCode).toBe(202);
      const moved = await stream.next('location');
      expect(moved.data.rider).toMatchObject({ location_status: 'LIVE', location: { stale: false } });
      expect(moved.data.rider.location.lat).toBeCloseTo(kmNorth(km).lat, 5);
      etas.push((await stream.next('eta')).data.eta.minutes);
    }
    // rider -> restaurant -> customer: (5 + 3), (3 + 3), (1 + 3) km x 1.3 / 20 km/h.
    expect(etas).toEqual([32, 24, 16]);
  });

  it('shows a position over 60 s old as stale, with its time and a stale ETA', async () => {
    const { order, rider, token } = await fixture('READY', { withRider: true });
    const pingedAt = Date.now() - 90_000;
    await recordPing(rider.id, CENTER.lat, CENTER.lng, pingedAt);

    const snapshot = await (await track(order.id, token('customer'))).next('snapshot');

    expect(snapshot.data.rider).toMatchObject({
      id: rider.id,
      location_status: 'STALE',
      location: { stale: true, updated_at: new Date(pingedAt).toISOString() },
    });
    expect(snapshot.data.eta).toMatchObject({ stale: true });
  });

  it('a heartbeat picks up changes nobody announced here (made on another server)', async () => {
    const { order, rider, token } = await fixture('READY', { withRider: true });
    const stream = await track(order.id, token('customer'));
    expect((await stream.next()).data.rider.location_status).toBe('UNKNOWN');

    // Written straight to Postgres and Redis, as the other instance during a deploy would.
    await db.update(orders).set({ status: 'PICKED_UP' }).where(eq(orders.id, order.id));
    const point = kmNorth(1);
    await redis.pipeline().geoadd('riders:geo', point.lng, point.lat, rider.id).zadd('riders:seen', Date.now(), rider.id).exec();

    expect((await stream.next('status')).data.status).toBe('PICKED_UP');
    expect((await stream.next('location')).data.rider.location_status).toBe('LIVE');
    await stream.next('heartbeat');
  });

  it('still sends status while Redis is down, with the location unavailable', async () => {
    const { order, token } = await fixture('READY', { withRider: true });
    vi.spyOn(redis, 'pipeline').mockImplementation(() => {
      throw new Error('Redis is down');
    });

    const stream = await track(order.id, token('customer'));
    const snapshot = await stream.next('snapshot');

    expect(snapshot.data).toMatchObject({ status: 'READY', eta: null });
    expect(snapshot.data.rider).toMatchObject({ location: null, location_status: 'UNAVAILABLE' });
    // Heartbeats keep coming.
    await stream.next('heartbeat');
  });

  it('on DELIVERED sends the final status, no rider, and closes', async () => {
    const { order, rider, token } = await fixture('PICKED_UP', { withRider: true });
    await recordPing(rider.id, DROP.lat, DROP.lng);
    const stream = await track(order.id, token('customer'));
    expect((await stream.next()).data.rider.location_status).toBe('LIVE');

    expect((await setStatus(order.id, 'DELIVERED', token('rider'))).statusCode).toBe(200);

    const final = await stream.next();
    expect(final).toMatchObject({ event: 'status', data: { status: 'DELIVERED' } });
    await stream.waitForEnd();
    expect(stream.events.map((e) => e.event).filter((name) => name !== 'heartbeat')).toEqual(['snapshot', 'status']);
  });

  it('on CANCELLED (admin, rider assigned) sends the final status and closes', async () => {
    const { order, token } = await fixture('READY', { withRider: true });
    const admin = await insertUser({ role: 'admin' });
    const stream = await track(order.id, token('restaurant'));
    await stream.next('snapshot');

    const adminToken = tokenFor(app, { id: admin.id, role: 'admin', readOnly: false });
    expect((await setStatus(order.id, 'CANCELLED', adminToken)).statusCode).toBe(200);

    expect((await stream.next()).data.status).toBe('CANCELLED');
    await stream.waitForEnd();
  });

  it('opening a finished order sends the snapshot and closes', async () => {
    const { order, token } = await fixture('DELIVERED', { withRider: true });
    const stream = await track(order.id, token('customer'));

    expect((await stream.next()).data).toMatchObject({ status: 'DELIVERED', rider: null, eta: null });
    await stream.waitForEnd();
  });

  it('the assigned rider can track their order', async () => {
    const { order, token } = await fixture('READY', { withRider: true });
    expect((await (await track(order.id, token('rider'), { viaQuery: false })).next()).event).toBe('snapshot');
  });
});

describe('who may open it (normal JSON errors, before the stream)', () => {
  const expectError = async (client: SseClient, status: number, code: string) => {
    expect(client.response.status).toBe(status);
    expect(client.response.headers.get('content-type')).toContain('application/json');
    const body = (await client.response.json()) as { error: { code: string; request_id: string } };
    expect(body.error.code).toBe(code);
    expect(body.error.request_id).toBeTruthy();
  };

  it('401 without a token, and with a bad ?token=', async () => {
    const { order } = await fixture('ACCEPTED');
    await expectError(await track(order.id, null), 401, 'UNAUTHORIZED');
    await expectError(await track(order.id, 'not-a-jwt'), 401, 'UNAUTHORIZED');
  });

  it('403 for a stranger, 404 for an unknown order', async () => {
    const { order } = await fixture('ACCEPTED');
    const stranger = await insertUser({ role: 'customer' });
    const strangerToken = tokenFor(app, { id: stranger.id, role: 'customer', readOnly: false });
    await expectError(await track(order.id, strangerToken), 403, 'FORBIDDEN');
    await expectError(await track(randomUUID(), strangerToken), 404, 'ORDER_NOT_FOUND');
  });

  it('?token= works only on the tracking route', async () => {
    const { order, token } = await fixture('ACCEPTED');
    const res = await fetch(`${baseUrl}/api/orders/${order.id}?token=${token('customer')}`);
    expect(res.status).toBe(401);
  });
});

describe('cleanup', () => {
  it('leaves no listeners, entries or timer once clients leave', async () => {
    const { order, rider, token } = await fixture('READY', { withRider: true });
    const other = await fixture('ACCEPTED');
    const streams = [
      await track(order.id, token('customer')),
      await track(order.id, token('restaurant')),
      await track(other.order.id, other.token('customer')),
    ];
    for (const stream of streams) await stream.next('snapshot');
    expect(trackingStatsForTests()).toEqual({ streams: 3, orders: 2, riders: 1, heartbeatRunning: true });
    expect(events.listenerCount('riderMoved')).toBe(1);

    for (const stream of streams) stream.close();

    await waitFor(async () => trackingStatsForTests().streams === 0, 3_000, 'streams to close');
    expect(trackingStatsForTests()).toEqual({ streams: 0, orders: 0, riders: 0, heartbeatRunning: false });
    expect(events.listenerCount('orderUpdated')).toBe(0);
    expect(events.listenerCount('riderMoved')).toBe(0);
    // A ping for that rider now reaches nobody, and fails nothing.
    expect((await ping(rider.id, CENTER, token('rider'))).statusCode).toBe(202);
  });

  it('app.close() ends open streams at once', async () => {
    const other = await buildApp();
    const url = await listen(other);
    const { order, token } = await fixture('ACCEPTED');
    const stream = await track(order.id, token('customer'), { url });
    await stream.next('snapshot');

    const started = Date.now();
    await other.close();

    await stream.waitForEnd(2_000);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(trackingStatsForTests().streams).toBe(0);
  });

  it('never writes the ?token= value to the logs', async () => {
    const lines: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk: Buffer) => lines.push(chunk.toString()));
    const logged = await buildApp({ logStream });
    const url = await listen(logged);
    const { order, token } = await fixture('ACCEPTED');
    const secret = token('customer');

    const stream = await track(order.id, secret, { url });
    await stream.next('snapshot');
    stream.close();
    await (await track(order.id, `${secret}x`, { url })).response.text();
    await logged.close();

    const output = lines.join('');
    expect(output).toContain('/track?token=[REDACTED]');
    expect(output).not.toContain(secret);
  });
});

describe('Postgres failures', () => {
  it('a failed snapshot read ends the stream cleanly, and the server keeps working', async () => {
    const { order, token } = await fixture('ACCEPTED');
    const realQuery = pool.query.bind(pool) as (...args: unknown[]) => unknown;
    let calls = 0;
    // Call 1 is the access check (getOrder); call 2, the snapshot read, fails.
    vi.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) =>
      ++calls === 2 ? Promise.reject(new Error('connection terminated')) : realQuery(...args)) as never);

    const stream = await track(order.id, token('customer'));

    expect(stream.response.status).toBe(200);
    await stream.waitForEnd();
    expect(stream.events).toEqual([]);
    vi.restoreAllMocks();
    expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
  });

  it('a failed heartbeat read is logged, heartbeats go on, and the next tick catches up', async () => {
    const { order, token } = await fixture('ACCEPTED');
    const stream = await track(order.id, token('customer'));
    await stream.next('snapshot');

    // The next query (a heartbeat's re-read) fails once.
    const querySpy = vi.spyOn(pool, 'query').mockRejectedValueOnce(new Error('connection terminated') as never);
    await waitFor(async () => querySpy.mock.calls.length > 0, 3_000, 'a heartbeat read');
    await stream.next('heartbeat');
    vi.restoreAllMocks();

    // A change made without an announcement arrives with a later heartbeat.
    await db.update(orders).set({ status: 'READY' }).where(eq(orders.id, order.id));
    expect((await stream.next('status')).data.status).toBe('READY');
  });
});

describe('GET /api/orders/:id: rider and ETA', () => {
  it('shows the rider position and ETA while a rider carries the order', async () => {
    const { order, rider, token } = await fixture('PICKED_UP', { withRider: true });
    await recordPing(rider.id, kmNorth(1).lat, kmNorth(1).lng);

    const res = await app.inject({ method: 'GET', url: `/api/orders/${order.id}`, headers: bearer(token('customer')) });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id: order.id,
      rider_id: rider.id,
      rider: { id: rider.id, location_status: 'LIVE', location: { stale: false } },
      // 4 km rider -> customer x 1.3 / 20 km/h = 15.6 min, rounded up.
      eta: { minutes: 16, stale: false },
    });
  });

  it('rider and eta are null before assignment and after delivery; UNAVAILABLE if Redis is down', async () => {
    const before = await fixture('ACCEPTED');
    const after = await fixture('DELIVERED', { withRider: true });
    const carrying = await fixture('READY', { withRider: true });
    const get = (f: typeof before) =>
      app.inject({ method: 'GET', url: `/api/orders/${f.order.id}`, headers: bearer(f.token('customer')) });

    expect((await get(before)).json()).toMatchObject({ rider: null, eta: null });
    expect((await get(after)).json()).toMatchObject({ rider_id: after.rider.id, rider: null, eta: null });

    vi.spyOn(redis, 'pipeline').mockImplementation(() => {
      throw new Error('Redis is down');
    });
    const down = await get(carrying);
    expect(down.statusCode).toBe(200);
    expect(down.json()).toMatchObject({ rider: { location_status: 'UNAVAILABLE' }, eta: null });
  });
});

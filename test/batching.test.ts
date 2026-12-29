// Batching end to end on the local Postgres and Redis: who gets the offer, when two orders become
// a batch, both ETAs, cancels, and the races around it. No worker runs here: each test runs the
// search itself with runFindRider, so "offered in the first search" means exactly that.
import type { AddressInfo } from 'node:net';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { closeDb, db, pool } from '../src/db/client.js';
import { orders, riders } from '../src/db/schema.js';
import { routeKm } from '../src/lib/eta.js';
import type { Point } from '../src/lib/geo.js';
import { setDispatchLogger } from '../src/modules/dispatch/log.js';
import { runFindRider } from '../src/modules/dispatch/service.js';
import { recordPing } from '../src/modules/riders/location.js';
import { loadFacts } from '../src/modules/support/facts.js';
import { closeQueue } from '../src/queue/queue.js';
import { closeRedis } from '../src/redis.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { CENTER, kmFrom, pendingOffer, resetDispatchMemory, sleep, waitFor } from './support/dispatch.js';
import { insertOffer, insertOrder, insertRestaurant, insertRider, insertUser } from './support/factories.js';
import { expectNoInvariantBreaks } from './support/invariants.js';
import { resetRedis } from './support/redis.js';
import { openSse, type SseClient } from './support/sse.js';

let app: App;
let baseUrl: string;
const clients: SseClient[] = [];

beforeAll(async () => {
  app = await buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  setDispatchLogger(app.log);
});

afterAll(async () => {
  setDispatchLogger(null);
  await closeQueue();
  await app.close();
  await closeRedis();
  await closeDb();
});

beforeEach(async () => {
  await resetDb();
  await resetRedis();
  resetDispatchMemory();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) client.close();
});

type Rider = typeof riders.$inferSelect;
type Restaurant = Awaited<ReturnType<typeof insertRestaurant>>;

const DROP1 = kmFrom(CENTER, 3, 0);
const DROP2 = kmFrom(CENTER, 3, 1); // 26.5 % detour: fits
const WRONG_WAY = kmFrom(CENTER, -3, 0);

const riderToken = (rider: Rider) => tokenFor(app, { id: rider.userId, role: 'rider', readOnly: false }, { riderId: rider.id });
const adminToken = async () => tokenFor(app, await insertUser({ role: 'admin' }));

async function riderAt(point: Point, fields: Parameters<typeof insertRider>[0] = {}): Promise<Rider> {
  const rider = await insertRider(fields);
  await recordPing(rider.id, point.lat, point.lng);
  return rider;
}

const readyOrder = (restaurant: Restaurant, drop: Point) =>
  insertOrder({ restaurantId: restaurant.id, status: 'READY', paymentStatus: 'PAID', dropLat: drop.lat, dropLng: drop.lng });

const accept = (rider: Rider, offerId: string) =>
  app.inject({ method: 'POST', url: `/api/riders/${rider.id}/offers/${offerId}/accept`, headers: bearer(riderToken(rider)) });

const setStatus = (token: string, orderId: string, status: string) =>
  app.inject({ method: 'POST', url: `/api/orders/${orderId}/status`, headers: bearer(token), payload: { status } });

/** Offers the order straight to this rider, who accepts. Returns the order from the reply. */
async function give(rider: Rider, orderId: string) {
  const offer = await insertOffer({ orderId, riderId: rider.id });
  const res = await accept(rider, offer.id);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().order;
}

/** One search, then the rider who got the offer. */
async function offeredTo(orderId: string): Promise<string | undefined> {
  await runFindRider({ orderId, round: 1, attempt: 0 }, `test-${orderId}`);
  return (await pendingOffer(orderId))?.riderId;
}

const orderRow = async (id: string) => (await db.select().from(orders).where(eq(orders.id, id)))[0]!;
const loadOf = async (id: string) => (await db.select().from(riders).where(eq(riders.id, id)))[0]!.activeLoad;
const read = async (orderId: string) =>
  (await app.inject({ method: 'GET', url: `/api/orders/${orderId}`, headers: bearer(await adminToken()) })).json();
const etaOf = async (orderId: string) => (await read(orderId)).eta?.minutes ?? null;
const minutes = (...points: Point[]) => Math.ceil(((routeKm(points) * 1.3) / 20) * 60);

/** A rider 1 km south of the restaurant who accepted two orders that fit on one route. */
async function batch(fields: Parameters<typeof insertRider>[0] = {}) {
  const position = kmFrom(CENTER, -1, 0);
  const rider = await riderAt(position, fields);
  const restaurant = await insertRestaurant();
  const first = await readyOrder(restaurant, DROP1);
  const second = await readyOrder(restaurant, DROP2);
  await give(rider, first.id);
  const reply = await give(rider, second.id);
  return { rider, position, restaurant, first, second, reply };
}

describe('who gets the offer', () => {
  it('same restaurant and a similar drop: the rider who already has the first order, although a free one is nearer', async () => {
    const restaurant = await insertRestaurant();
    const onTheWay = await riderAt(kmFrom(CENTER, 0, 2));
    await give(onTheWay, (await readyOrder(restaurant, DROP1)).id);
    await riderAt(kmFrom(CENTER, 0, 0.3)); // free, nearer

    expect(await offeredTo((await readyOrder(restaurant, DROP2)).id)).toBe(onTheWay.id);
  });

  it.each([[0.4, 'busy'], [0.6, 'free']] as const)('a second restaurant %s km away: the %s rider', async (km, expected) => {
    const busy = await riderAt(kmFrom(CENTER, 0, 2));
    const free = await riderAt(kmFrom(CENTER, 0, -0.3));
    await give(busy, (await readyOrder(await insertRestaurant(), DROP1)).id);

    // The same drop, so only the distance between the restaurants can decide.
    const second = await readyOrder(await insertRestaurant(kmFrom(CENTER, 0, km)), DROP1);
    expect(await offeredTo(second.id)).toBe(expected === 'busy' ? busy.id : free.id);
  });

  it('a large detour: a free rider instead, although the busy one is nearer', async () => {
    const restaurant = await insertRestaurant();
    const busy = await riderAt(kmFrom(CENTER, 0, 0.3));
    const free = await riderAt(kmFrom(CENTER, 0, 2));
    await give(busy, (await readyOrder(restaurant, DROP1)).id);

    expect(await offeredTo((await readyOrder(restaurant, WRONG_WAY)).id)).toBe(free.id);
  });

  it('a first order that is already picked up: a free rider', async () => {
    const restaurant = await insertRestaurant();
    const busy = await riderAt(kmFrom(CENTER, 0, 0.3));
    const free = await riderAt(kmFrom(CENTER, 0, 2));
    const first = await readyOrder(restaurant, DROP1);
    await give(busy, first.id);
    await setStatus(riderToken(busy), first.id, 'PICKED_UP');

    expect(await offeredTo((await readyOrder(restaurant, DROP2)).id)).toBe(free.id);
  });

  it('a full rider is never chosen, however well the order fits', async () => {
    const restaurant = await insertRestaurant();
    const full = await riderAt(kmFrom(CENTER, 0, 0.3), { capacity: 1 });
    await give(full, (await readyOrder(restaurant, DROP1)).id);
    const second = await readyOrder(restaurant, DROP2);

    expect(await offeredTo(second.id)).toBeUndefined();
    const free = await riderAt(kmFrom(CENTER, 0, 2));
    expect(await offeredTo(second.id)).toBe(free.id);
  });

  it('no batch possible: offered in the very first search, also when only a busy rider is there', async () => {
    const restaurant = await insertRestaurant();
    const only = await riderAt(kmFrom(CENTER, 0, 1));
    const first = await readyOrder(restaurant, DROP1);
    expect(await offeredTo(first.id)).toBe(only.id);
    await accept(only, (await pendingOffer(first.id))!.id);

    expect(await offeredTo((await readyOrder(restaurant, WRONG_WAY)).id)).toBe(only.id);
  });
});

describe('forming a batch', () => {
  it('gives both orders one batch_id, in the accept reply and in GET', async () => {
    const { rider, first, second, reply } = await batch();

    expect(reply.batch_id).toEqual(expect.any(String));
    expect((await read(first.id)).batch_id).toBe(reply.batch_id);
    expect(await read(second.id)).toMatchObject({ batch_id: reply.batch_id, pickup: CENTER });
    expect(await loadOf(rider.id)).toBe(2);
    await expectNoInvariantBreaks();
  });

  it('not when the first order was picked up while the offer was open: two ordinary orders', async () => {
    const rider = await riderAt(CENTER);
    const restaurant = await insertRestaurant();
    const first = await readyOrder(restaurant, DROP1);
    const second = await readyOrder(restaurant, DROP2);
    await give(rider, first.id);
    const offer = await insertOffer({ orderId: second.id, riderId: rider.id });
    await setStatus(riderToken(rider), first.id, 'PICKED_UP');

    const res = await accept(rider, offer.id);

    expect(res.statusCode).toBe(200);
    expect(res.json().order).toMatchObject({ rider_id: rider.id, batch_id: null });
    expect((await orderRow(first.id)).batchId).toBeNull();
  });

  it('not when the detour is too large, and not with three orders', async () => {
    const rider = await riderAt(CENTER, { capacity: 3 });
    const restaurant = await insertRestaurant();
    await give(rider, (await readyOrder(restaurant, DROP1)).id);
    expect((await give(rider, (await readyOrder(restaurant, WRONG_WAY)).id)).batch_id).toBeNull();
    expect((await give(rider, (await readyOrder(restaurant, DROP2)).id)).batch_id).toBeNull();
  });

  it('a failure while forming it never fails the accept', async () => {
    const rider = await riderAt(CENTER);
    const restaurant = await insertRestaurant();
    await give(rider, (await readyOrder(restaurant, DROP1)).id);
    // Postgres itself now refuses every batch_id.
    await db.execute(sql`ALTER TABLE orders ADD CONSTRAINT test_no_batch CHECK (batch_id IS NULL)`);
    try {
      const order = await give(rider, (await readyOrder(restaurant, DROP2)).id);
      expect(order).toMatchObject({ rider_id: rider.id, batch_id: null });
      expect(await loadOf(rider.id)).toBe(2);
    } finally {
      await db.execute(sql`ALTER TABLE orders DROP CONSTRAINT test_no_batch`);
    }
  });
});

describe('both ETAs', () => {
  it("the second order's ETA counts the first drop, at every stage", async () => {
    const { rider, position, first, second } = await batch();
    const token = riderToken(rider);
    const both = async () => [await etaOf(first.id), await etaOf(second.id)];

    expect(await both()).toEqual([minutes(position, CENTER, DROP1), minutes(position, CENTER, DROP1, DROP2)]);
    await setStatus(token, first.id, 'PICKED_UP');
    await setStatus(token, second.id, 'PICKED_UP');
    expect(await both()).toEqual([minutes(position, DROP1), minutes(position, DROP1, DROP2)]);
    await setStatus(token, first.id, 'DELIVERED');
    expect(await both()).toEqual([null, minutes(position, DROP2)]);
  });

  it('AI support and the delays list use the same ETA', async () => {
    const { first, second } = await batch();
    const facts = await loadFacts([first.id, second.id]);
    for (const { orderId, eta } of facts) expect(eta?.minutes).toBe(await etaOf(orderId));
    expect(facts).toHaveLength(2);
  });

  it('open streams get the new ETA when the batch forms and when the first drop is done, and pings need no Postgres', async () => {
    const position = kmFrom(CENTER, -1, 0);
    const rider = await riderAt(position);
    const restaurant = await insertRestaurant();
    const restaurant2 = await insertRestaurant(kmFrom(CENTER, 0, 0.4));
    const first = await readyOrder(restaurant, DROP1);
    const drop2 = kmFrom(CENTER, 3.5, 0.8); // 12.7 % detour from the second restaurant
    const second = await readyOrder(restaurant2, drop2);
    await give(rider, first.id);
    const headers = { authorization: `Bearer ${await adminToken()}` };
    const open = async (id: string) => {
      const client = await openSse(`${baseUrl}/api/orders/${id}/track`, headers);
      clients.push(client);
      return client;
    };
    const [stream1, stream2] = [await open(first.id), await open(second.id)];
    const lastEta = (stream: SseClient) =>
      stream.events.findLast((event) => event.event === 'eta' || event.event === 'snapshot')?.data.eta?.minutes ?? null;
    await waitFor(async () => lastEta(stream1) === minutes(position, CENTER, DROP1), 3_000, 'the single ETA');

    await give(rider, second.id);
    await waitFor(async () => lastEta(stream1) === minutes(position, CENTER, restaurant2, DROP1), 3_000, 'the first ETA with the second pickup');
    // The very first ETA of the second order already counts the first drop.
    const firstEta = await stream2.next('eta');
    expect(firstEta.data.eta.minutes).toBe(minutes(position, CENTER, restaurant2, DROP1, drop2));

    const moved = kmFrom(CENTER, 2, 0);
    const query = vi.spyOn(pool, 'query');
    const connect = vi.spyOn(pool, 'connect');
    // Between two heartbeats (0.5 s here), so none of their reads is counted.
    await stream2.next('heartbeat');
    query.mockClear();
    connect.mockClear();
    await recordPing(rider.id, moved.lat, moved.lng);
    expect(query).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    await waitFor(async () => lastEta(stream2) === minutes(moved, CENTER, restaurant2, DROP1, drop2), 3_000, 'the ETA after a ping');

    const token = riderToken(rider);
    for (const [id, status] of [[first.id, 'PICKED_UP'], [second.id, 'PICKED_UP'], [first.id, 'DELIVERED']] as const) {
      expect((await setStatus(token, id, status)).statusCode).toBe(200);
    }
    await waitFor(async () => lastEta(stream2) === minutes(moved, drop2), 3_000, 'the ETA after the first drop');
  });
});

describe('one of the two is cancelled', () => {
  it.each(['first', 'second'] as const)('the %s: the other goes on alone, with a shorter or equal ETA', async (which) => {
    const { rider, position, ...pair } = await batch();
    const cancelled = pair[which];
    const other = which === 'first' ? pair.second : pair.first;
    const otherDrop = which === 'first' ? DROP2 : DROP1;

    expect((await setStatus(await adminToken(), cancelled.id, 'CANCELLED')).statusCode).toBe(200);

    expect(await etaOf(cancelled.id)).toBeNull();
    expect(await etaOf(other.id)).toBe(minutes(position, CENTER, otherDrop));
    expect(await loadOf(rider.id)).toBe(1);
    expect(await orderRow(other.id)).toMatchObject({ status: 'READY', riderId: rider.id });
    await expectNoInvariantBreaks();
  });

  it('the rider can then form a new batch, with a new batch_id', async () => {
    const { rider, position, restaurant, first, second, reply } = await batch();
    await setStatus(await adminToken(), first.id, 'CANCELLED');
    const third = await readyOrder(restaurant, DROP2);
    expect(await offeredTo(third.id)).toBe(rider.id);

    const res = await accept(rider, (await pendingOffer(third.id))!.id);

    const { batch_id: batchId } = res.json().order;
    expect(batchId).toEqual(expect.any(String));
    expect(batchId).not.toBe(reply.batch_id);
    expect((await orderRow(second.id)).batchId).toBe(batchId);
    expect((await orderRow(first.id)).batchId).toBe(reply.batch_id); // history
    expect(await etaOf(third.id)).toBe(minutes(position, CENTER, DROP2, DROP2));
  });
});

describe('races while a batch forms', () => {
  const ROUNDS = 60;

  it('against a cancel of the first or second order: no deadlock, no error, every rule holds', async () => {
    const restaurant = await insertRestaurant();
    const admin = await adminToken();
    let batched = 0;
    for (let round = 0; round < ROUNDS; round++) {
      const rider = await insertRider();
      const first = await readyOrder(restaurant, DROP1);
      const second = await readyOrder(restaurant, DROP2);
      await give(rider, first.id);
      const offer = await insertOffer({ orderId: second.id, riderId: rider.id });
      const target = round % 2 === 0 ? first : second;

      const [accepted, cancelled] = await Promise.all([
        sleep(Math.random() * 6).then(() => accept(rider, offer.id)),
        sleep(Math.random() * 60).then(() => setStatus(admin, target.id, 'CANCELLED')),
      ]);

      expect(cancelled.statusCode, cancelled.body).toBe(200);
      // Only a cancel of the offered order itself can refuse the accept.
      expect(target === first ? [200] : [200, 409], accepted.body).toContain(accepted.statusCode);
      const [a, b] = [await orderRow(first.id), await orderRow(second.id)];
      expect(a.batchId).toBe(b.batchId); // both or neither
      if (a.batchId) batched++;
    }
    console.log(`batch vs cancel: ${batched} of ${ROUNDS} formed the batch first`);
    expect(batched).toBeGreaterThan(0);
    expect(batched).toBeLessThan(ROUNDS);
    await expectNoInvariantBreaks();
  }, 60_000);

  it('waits for a pickup that has not committed yet, and then forms no batch', async () => {
    const rider = await insertRider();
    const restaurant = await insertRestaurant();
    const first = await readyOrder(restaurant, DROP1);
    const second = await readyOrder(restaurant, DROP2);
    await give(rider, first.id);
    const offer = await insertOffer({ orderId: second.id, riderId: rider.id });
    const pickup = await pool.connect();
    try {
      await pickup.query('BEGIN');
      await pickup.query("UPDATE orders SET status = 'PICKED_UP' WHERE id = $1", [first.id]);
      const accepting = accept(rider, offer.id);
      await sleep(300);
      await pickup.query('COMMIT');
      const res = await accepting;
      expect(res.statusCode).toBe(200);
      expect(res.json().order.batch_id).toBeNull();
    } finally {
      pickup.release();
    }
  });

  it('against the pickup of the first order: both get the batch_id or neither does', async () => {
    const restaurant = await insertRestaurant();
    let batched = 0;
    for (let round = 0; round < ROUNDS; round++) {
      const rider = await insertRider();
      const first = await readyOrder(restaurant, DROP1);
      const second = await readyOrder(restaurant, DROP2);
      await give(rider, first.id);
      const offer = await insertOffer({ orderId: second.id, riderId: rider.id });

      const [accepted, pickedUp] = await Promise.all([
        sleep(Math.random() * 6).then(() => accept(rider, offer.id)),
        sleep(Math.random() * 60).then(() => setStatus(riderToken(rider), first.id, 'PICKED_UP')),
      ]);

      expect([accepted.statusCode, pickedUp.statusCode]).toEqual([200, 200]);
      const [a, b] = [await orderRow(first.id), await orderRow(second.id)];
      expect(a.batchId).toBe(b.batchId);
      if (a.batchId) batched++;
    }
    console.log(`batch vs pickup: ${batched} of ${ROUNDS} formed the batch first`);
    expect(batched).toBeGreaterThan(0);
    expect(batched).toBeLessThan(ROUNDS);
    await expectNoInvariantBreaks();
  }, 60_000);
});

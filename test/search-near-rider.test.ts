// When a rider gets room for another order, the server searches again at once for orders that
// wait for a rider. It must pick orders this rider could really take: near them. The load
// simulator found that old orders far away used to take every place (README, "Load simulator").
//
// addFindRider (queue a search) and getPosition (read a rider's position from Redis) are
// wrapped in spies that behave like the real ones unless a test says otherwise. No worker
// runs unless a test starts one, so each test sees exactly which searches were queued.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { config } from '../src/config.js';
import { closeDb } from '../src/db/client.js';
import { riders } from '../src/db/schema.js';
import { reconcileOnce } from '../src/modules/dispatch/reconciler.js';
import { startDispatch } from '../src/modules/dispatch/runner.js';
import { requestSearch } from '../src/modules/dispatch/searches.js';
import * as location from '../src/modules/riders/location.js';
import * as queue from '../src/queue/queue.js';
import { closeRedis } from '../src/redis.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { kmNorth, pendingOffer, pingAt, resetDispatchMemory, settle, waitFor } from './support/dispatch.js';
import { insertOffer, insertOrder, insertRestaurant, insertRider, insertUser } from './support/factories.js';
import { resetRedis } from './support/redis.js';

vi.mock('../src/queue/queue.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/queue/queue.js')>();
  return { ...real, addFindRider: vi.fn(real.addFindRider) };
});
vi.mock('../src/modules/riders/location.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/modules/riders/location.js')>();
  return { ...real, getPosition: vi.fn(real.getPosition) };
});
const addFindRider = vi.mocked(queue.addFindRider);
const getPosition = vi.mocked(location.getPosition);

const FAR_KM = 100;
const WIDEST_KM = Math.max(...config.SEARCH_RADIUS_KM);

let app: App;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await queue.closeQueue();
  await app.close();
  await closeRedis();
  await closeDb();
});

beforeEach(async () => {
  await resetDb();
  await resetRedis();
  resetDispatchMemory();
  addFindRider.mockClear();
  getPosition.mockClear();
});

type Rider = typeof riders.$inferSelect;

const post = (rider: Rider, url: string, payload?: object) =>
  app.inject({
    method: 'POST',
    url,
    headers: bearer(tokenFor(app, { id: rider.userId, role: 'rider', readOnly: false }, { riderId: rider.id })),
    ...(payload ? { payload } : {}),
  });

/** A READY order with no rider, at a restaurant `km` north of the rider, waiting for `minutes`. */
async function waitingOrder(km: number, minutes: number): Promise<string> {
  const restaurant = await insertRestaurant(kmNorth(km));
  const order = await insertOrder({
    restaurantId: restaurant.id,
    status: 'READY',
    readyAt: new Date(Date.now() - minutes * 60_000),
  });
  return order.id;
}

/** `count` old orders far away, then one newer order 1 km from the rider. */
async function farOrdersAndOneNear(count: number) {
  const far: string[] = [];
  for (let i = 0; i < count; i++) far.push(await waitingOrder(FAR_KM, 60 - i));
  return { far, near: await waitingOrder(1, 1) };
}

/** A rider at the centre with one order to deliver. */
async function riderAboutToDeliver() {
  const rider = await insertRider({ capacity: 1, activeLoad: 1 });
  const delivering = await insertOrder({ status: 'PICKED_UP', riderId: rider.id });
  return { rider, deliver: () => post(rider, `/api/orders/${delivering.id}/status`, { status: 'DELIVERED' }) };
}

/** The orders searched so far, in the order the searches were queued. */
const searched = () => addFindRider.mock.calls.map(([data]) => data.orderId);

describe('a rider with room again searches for orders near them', () => {
  it('after a delivery: 5 older orders far away do not keep a newer one nearby waiting', async () => {
    const { rider, deliver } = await riderAboutToDeliver();
    await pingAt(rider.id, 0);
    const { near } = await farOrdersAndOneNear(5);

    const res = await deliver();

    expect(res.statusCode, res.body).toBe(200);
    expect(searched()).toEqual([near]);
    expect(addFindRider.mock.calls[0]![2]).toBe(0); // now, not after a delay
  });

  it('after an accept that leaves the rider room', async () => {
    const rider = await insertRider({ capacity: 2 });
    await pingAt(rider.id, 0);
    const accepted = await waitingOrder(0.5, 5);
    const offer = await insertOffer({ orderId: accepted, riderId: rider.id });
    const { near } = await farOrdersAndOneNear(5);

    const res = await post(rider, `/api/riders/${rider.id}/offers/${offer.id}/accept`);

    expect(res.statusCode, res.body).toBe(200);
    // The accept does not wait for this search, so it may come a moment later.
    await waitFor(async () => searched().length > 0, 1_500, 'a search');
    await settle();
    expect(searched()).toEqual([near]);
  });

  it('after an admin cancels an order the rider was assigned to', async () => {
    const rider = await insertRider({ capacity: 1, activeLoad: 1 });
    await pingAt(rider.id, 0);
    const assigned = await insertOrder({ status: 'READY', riderId: rider.id });
    const { near } = await farOrdersAndOneNear(5);
    const admin = await insertUser({ role: 'admin' });

    const res = await app.inject({
      method: 'POST',
      url: `/api/orders/${assigned.id}/status`,
      headers: bearer(tokenFor(app, { id: admin.id, role: 'admin', readOnly: false })),
      payload: { status: 'CANCELLED' },
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(searched()).toEqual([near]);
  });

  it('"near" is the largest radius in SEARCH_RADIUS_KM', async () => {
    const { rider, deliver } = await riderAboutToDeliver();
    await pingAt(rider.id, 0);
    await waitingOrder(WIDEST_KM + 0.1, 10);
    const justInside = await waitingOrder(WIDEST_KM - 0.1, 5);

    await deliver();

    expect(searched()).toEqual([justInside]);
  });

  it('takes the 5 oldest of the near ones, oldest first', async () => {
    const { rider, deliver } = await riderAboutToDeliver();
    await pingAt(rider.id, 0);
    // Inserted newest first, so the insert order cannot make this pass by luck.
    const newestFirst: string[] = [];
    for (let minutes = 1; minutes <= 7; minutes++) newestFirst.push(await waitingOrder(1, minutes));

    await deliver();

    expect(searched()).toEqual(newestFirst.reverse().slice(0, 5));
  });

  it('reads no position from Redis when no order is waiting', async () => {
    const { rider, deliver } = await riderAboutToDeliver();
    await pingAt(rider.id, 0);

    expect((await deliver()).statusCode).toBe(200);

    expect(getPosition).not.toHaveBeenCalled();
    expect(searched()).toEqual([]);
  });
});

describe("the rider's position is missing or Redis is down", () => {
  it('missing: the delivery succeeds, and the reconciler finds every waiting order', async () => {
    const { deliver } = await riderAboutToDeliver(); // never pinged
    const other = await insertRider();
    await pingAt(other.id, 0); // someone is online, so dispatch is not idle
    const { far, near } = await farOrdersAndOneNear(2);

    const res = await deliver();

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().status).toBe('DELIVERED');
    expect(searched()).toEqual([]);
    expect(await reconcileOnce()).toMatchObject({ queued: 3, queueFailed: false });
    expect(searched()).toEqual([...far, near]);
  });

  it('Redis down: the delivery succeeds, and the reconciler finds every waiting order', async () => {
    const { rider, deliver } = await riderAboutToDeliver();
    await pingAt(rider.id, 0);
    const { far, near } = await farOrdersAndOneNear(2);
    getPosition.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    const res = await deliver();

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().status).toBe('DELIVERED');
    expect(searched()).toEqual([]);
    expect(await reconcileOnce()).toMatchObject({ queued: 3, queueFailed: false });
    expect(searched()).toEqual([...far, near]);
  });

  it('Redis down during an accept: the accept succeeds', async () => {
    const rider = await insertRider({ capacity: 2 });
    await pingAt(rider.id, 0);
    const accepted = await waitingOrder(0.5, 5);
    const offer = await insertOffer({ orderId: accepted, riderId: rider.id });
    const near = await waitingOrder(1, 1);
    getPosition.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    const res = await post(rider, `/api/riders/${rider.id}/offers/${offer.id}/accept`);

    expect(res.statusCode, res.body).toBe(200);
    await settle();
    expect(await reconcileOnce()).toMatchObject({ queued: 1 });
    expect(searched()).toEqual([near]);
  });

  it("the order's own retry still finds the rider", async () => {
    const { rider, deliver } = await riderAboutToDeliver();
    const dispatch = startDispatch(app.log);
    try {
      await pingAt(rider.id, 0);
      await settle();
      const near = await waitingOrder(1, 1);
      await requestSearch({ orderId: near, round: 1, attempt: 0 }, 800); // its normal retry
      getPosition.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

      expect((await deliver()).statusCode).toBe(200);

      const offer = await waitFor(() => pendingOffer(near), 4_000, 'an offer from the retry');
      expect(offer.riderId).toBe(rider.id);
    } finally {
      await dispatch.stop();
    }
  });
});

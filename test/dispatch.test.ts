// Dispatch with the real worker running on the local Redis and Postgres. Timings are short
// (test-env.ts): offers last 2 s and retries wait 0.2-0.3 s.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { closeDb, db, pool } from '../src/db/client.js';
import { offers, orders } from '../src/db/schema.js';
import { onOrderReady } from '../src/modules/dispatch/hooks.js';
import { createOffer } from '../src/modules/dispatch/offers.js';
import { reconcileOnce } from '../src/modules/dispatch/reconciler.js';
import { startDispatch, type DispatchHandle } from '../src/modules/dispatch/runner.js';
import { requestSearch, recentlyRequested } from '../src/modules/dispatch/searches.js';
import { radiusKmFor, runFindRider, runOfferTimeout } from '../src/modules/dispatch/service.js';
import { recordPing } from '../src/modules/riders/location.js';
import { closeQueue } from '../src/queue/queue.js';
import { closeRedis, redis } from '../src/redis.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import {
  CENTER,
  offersFor,
  pendingOffer,
  pingAt,
  resetDispatchMemory,
  settle,
  sleep,
  waitFor,
} from './support/dispatch.js';
import { insertOffer, insertOrder, insertRestaurant, insertRider } from './support/factories.js';
import { resetRedis } from './support/redis.js';

let app: App;
let dispatch: DispatchHandle;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  dispatch = startDispatch(app.log);
});

afterAll(async () => {
  // Stop the worker before closing what its jobs use, so no worker outlives this file.
  await dispatch.stop();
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

/** A READY order at a fresh restaurant (at CENTER), with its search queued like the real hook does. */
async function readyOrder() {
  const restaurant = await insertRestaurant();
  const order = await insertOrder({ restaurantId: restaurant.id, status: 'READY' });
  return order;
}

async function riderAt(km: number, fields: Parameters<typeof insertRider>[0] = {}) {
  const rider = await insertRider(fields);
  await pingAt(rider.id, km);
  return rider;
}

const riderToken = (rider: { id: string; userId: string }) =>
  tokenFor(app, { id: rider.userId, role: 'rider', readOnly: false }, { riderId: rider.id });

const getOffers = (rider: { id: string; userId: string }, asRider = rider) =>
  app.inject({ method: 'GET', url: `/api/riders/${rider.id}/offers`, headers: bearer(riderToken(asRider)) });

const delayedJobs = () => redis.zcard('bull:dispatch:delayed');

describe('radiusKmFor: the radius never shrinks', () => {
  it('widens 3, 5, 8 km in round 1 and stays at 8 km from round 2 on', () => {
    expect([0, 1, 2, 3, 4, 5].map((attempt) => radiusKmFor(1, attempt))).toEqual([3, 5, 8, 8, 8, 8]);
    for (const round of [2, 3, 4]) {
      expect([0, 1, 2, 3, 4, 5].map((attempt) => radiusKmFor(round, attempt))).toEqual([8, 8, 8, 8, 8, 8]);
    }
  });
});

describe('making offers', () => {
  it('offers a READY order to the nearest rider first, and GET offers shows it in the brief\'s shape', async () => {
    const far = await riderAt(2);
    const nearest = await riderAt(0.5);
    const middle = await riderAt(1);
    const order = await readyOrder();

    await onOrderReady(order.id);
    const offer = await waitFor(() => pendingOffer(order.id), 5_000, 'an offer');

    expect(offer.riderId).toBe(nearest.id);
    expect(offer.round).toBe(1);
    const res = await getOffers(nearest);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual({ offers: [{ offer_id: offer.id, order_id: order.id }] });
    expect((await getOffers(far)).json()).toStrictEqual({ offers: [] });
    expect((await getOffers(middle)).json()).toStrictEqual({ offers: [] });
  });

  it('works end to end from POST status READY', async () => {
    const rider = await riderAt(1);
    const restaurant = await insertRestaurant();
    const order = await insertOrder({ restaurantId: restaurant.id, status: 'ACCEPTED', paymentStatus: 'PAID' });
    const token = tokenFor(
      app,
      { id: restaurant.ownerUserId, role: 'restaurant', readOnly: false },
      { restaurantId: restaurant.id },
    );

    const res = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: bearer(token),
      payload: { status: 'READY' },
    });

    expect(res.statusCode).toBe(200);
    const offer = await waitFor(() => pendingOffer(order.id), 5_000, 'an offer');
    expect(offer.riderId).toBe(rider.id);
  });

  it('moves to the next rider when an offer times out', async () => {
    const first = await riderAt(0.5);
    const second = await riderAt(1);
    const order = await readyOrder();

    await onOrderReady(order.id);
    const firstOffer = await waitFor(() => pendingOffer(order.id), 5_000, 'the first offer');
    expect(firstOffer.riderId).toBe(first.id);

    const secondOffer = await waitFor(
      async () => (await offersFor(order.id)).find((o) => o.status === 'PENDING' && o.riderId === second.id),
      6_000,
      'the offer to the second rider',
    );
    const all = await offersFor(order.id);
    expect(all.find((o) => o.id === firstOffer.id)!.status).toBe('EXPIRED');
    expect(secondOffer.round).toBe(1);
    expect((await getOffers(first)).json()).toStrictEqual({ offers: [] });
  });

  it('offers an order with nobody nearby once a rider appears (riders elsewhere keep retries going)', async () => {
    await riderAt(20); // far away, but pinging: riders are active, so retries continue
    const order = await readyOrder();

    await onOrderReady(order.id);
    await sleep(800); // several retries find nobody
    expect(await offersFor(order.id)).toHaveLength(0);

    const near = await riderAt(1);
    const offer = await waitFor(() => pendingOffer(order.id), 5_000, 'an offer once a rider appears');
    expect(offer.riderId).toBe(near.id);
  });

  it('offers the order again to a lone rider in a later round after their offer expired', async () => {
    const lone = await riderAt(1);
    const order = await readyOrder();

    await onOrderReady(order.id);
    const first = await waitFor(() => pendingOffer(order.id), 5_000, 'the first offer');
    expect(first.round).toBe(1);

    const again = await waitFor(
      async () => (await offersFor(order.id)).find((o) => o.status === 'PENDING' && o.round > 1),
      8_000,
      'a new round',
    );
    expect(again.riderId).toBe(lone.id);
  });

  it('keeps searching at 8 km in later rounds: a rider 7 km away is offered again in rounds 2 and 3', async () => {
    const distant = await riderAt(7);
    const order = await readyOrder();

    await onOrderReady(order.id);
    const round3 = await waitFor(
      async () => (await offersFor(order.id)).find((o) => o.round === 3),
      15_000,
      'an offer in round 3',
    );

    expect(round3.riderId).toBe(distant.id);
    const rounds = (await offersFor(order.id)).map((o) => o.round).sort();
    expect(rounds).toEqual([1, 2, 3]);
  }, 20_000);

  it('skips a full rider, an INACTIVE rider and a rider holding another offer', async () => {
    await riderAt(0.3, { capacity: 1, activeLoad: 1 });
    await riderAt(0.4, { status: 'INACTIVE' });
    const busy = await riderAt(0.5);
    const otherOrder = await readyOrder();
    await insertOffer({ orderId: otherOrder.id, riderId: busy.id });
    const free = await riderAt(2);
    const order = await readyOrder();

    await onOrderReady(order.id);
    const offer = await waitFor(() => pendingOffer(order.id), 5_000, 'an offer');

    expect(offer.riderId).toBe(free.id);
  });

  // Positions are kept for 30 min so tracking can show a stale one, but "offline" is still
  // 60 s: findNearby checks the last ping itself.
  it('never offers to a rider silent for over 60 s, even standing at the restaurant', async () => {
    const silent = await insertRider();
    await recordPing(silent.id, CENTER.lat, CENTER.lng, Date.now() - 61_000);
    const live = await riderAt(2);
    const order = await readyOrder();

    await onOrderReady(order.id);
    const offer = await waitFor(() => pendingOffer(order.id), 5_000, 'an offer');

    expect(offer.riderId).toBe(live.id);
    // The silent rider's position is still stored; it just does not count.
    expect(await redis.zscore('riders:geo', silent.id)).not.toBeNull();
    expect((await offersFor(order.id)).every((o) => o.riderId !== silent.id)).toBe(true);
  });

  it('makes no offer when the only rider nearby has been silent for over 60 s', async () => {
    const silent = await insertRider();
    await recordPing(silent.id, CENTER.lat, CENTER.lng, Date.now() - 61_000);
    await riderAt(20); // far away but pinging, so retries keep running instead of idling
    const order = await readyOrder();

    await onOrderReady(order.id);
    await sleep(800); // several retries

    expect(await offersFor(order.id)).toHaveLength(0);
  });

  it('tries the next rider when the nearest one gets another offer at the same moment (23505 on the rider index)', async () => {
    const nearest = await riderAt(0.5);
    const next = await riderAt(1);
    await settle();
    const order = await readyOrder();
    const otherOrder = await readyOrder();

    // Another transaction gives `nearest` an offer but has not committed yet, so the
    // candidate query still sees them as free.
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(
        "INSERT INTO offers (order_id, rider_id, expires_at) VALUES ($1, $2, now() + interval '30 seconds')",
        [otherOrder.id, nearest.id],
      );
      const search = runFindRider({ orderId: order.id, round: 1, attempt: 0 }, 'test-job');
      await sleep(200); // the worker's insert is now waiting on the unique index
      await other.query('COMMIT');
      await search;
    } finally {
      other.release();
    }

    const offer = await pendingOffer(order.id);
    expect(offer!.riderId).toBe(next.id);
  });

  it('createOffer maps the unique indexes to RIDER_BUSY and ALREADY_OFFERED, and refuses a non-READY order', async () => {
    const rider = await riderAt(1);
    const otherRider = await riderAt(1);
    await settle();
    const order = await readyOrder();
    const otherOrder = await readyOrder();
    await insertOffer({ orderId: otherOrder.id, riderId: rider.id });

    expect(await createOffer(order.id, rider.id, 1)).toEqual({ kind: 'RIDER_BUSY' });
    expect((await createOffer(order.id, otherRider.id, 1)).kind).toBe('OFFERED');
    const third = await insertRider();
    expect(await createOffer(order.id, third.id, 1)).toEqual({ kind: 'ALREADY_OFFERED' });

    const cancelled = await insertOrder({ status: 'CANCELLED' });
    expect(await createOffer(cancelled.id, third.id, 1)).toEqual({ kind: 'ORDER_GONE' });
    expect(await offersFor(cancelled.id)).toHaveLength(0);
  });
});

describe('offer timeout', () => {
  it('an early timeout job leaves the offer PENDING and comes back; the database clock decides', async () => {
    const rider = await riderAt(1); // riders active, so the worker runs
    await settle();
    const order = await readyOrder();
    const created = await createOffer(order.id, rider.id, 1);
    if (created.kind !== 'OFFERED') throw new Error('expected an offer');

    // Run the timeout at once, about 2 s too early.
    await runOfferTimeout({ offerId: created.offerId, orderId: order.id, round: 1, attempt: 0 });

    expect((await pendingOffer(order.id))?.id).toBe(created.offerId);
    expect(await delayedJobs()).toBeGreaterThan(0);
    // The re-queued job expires it once the database says the 2 s are over.
    await waitFor(
      async () => (await offersFor(order.id)).find((o) => o.id === created.offerId && o.status === 'EXPIRED'),
      5_000,
      'the offer to expire',
    );
  });
});

describe('GET /api/riders/:id/offers', () => {
  it('hides expired offers and offers on orders that are not READY or already have a rider', async () => {
    const rider = await insertRider();
    const expiredOn = await readyOrder();
    await insertOffer({ orderId: expiredOn.id, riderId: rider.id, expiresAt: sql`now() - interval '1 second'` });
    expect((await getOffers(rider)).json()).toStrictEqual({ offers: [] });

    await db.delete(offers);
    const cancelled = await insertOrder({ status: 'CANCELLED' });
    await insertOffer({ orderId: cancelled.id, riderId: rider.id });
    expect((await getOffers(rider)).json()).toStrictEqual({ offers: [] });

    await db.delete(offers);
    const assigned = await readyOrder();
    const other = await insertRider({ activeLoad: 1 });
    await db.update(orders).set({ riderId: other.id }).where(sql`${orders.id} = ${assigned.id}`);
    await insertOffer({ orderId: assigned.id, riderId: rider.id });
    expect((await getOffers(rider)).json()).toStrictEqual({ offers: [] });
  });

  it("refuses another rider's id with 403 and a missing token with 401", async () => {
    const rider = await insertRider();
    const stranger = await insertRider();

    expect((await getOffers(rider, stranger)).statusCode).toBe(403);
    const noToken = await app.inject({ method: 'GET', url: `/api/riders/${rider.id}/offers` });
    expect(noToken.statusCode).toBe(401);
  });
});

describe('reconciler', () => {
  it('re-queues an order whose job Redis lost, once the search is 60 s old', async () => {
    const rider = await riderAt(1);
    await settle();
    const order = await readyOrder();
    // A search was requested (10 s out, so the worker does not run it first), then Redis
    // lost every queue key. Rider positions stay: only the jobs are gone.
    await requestSearch({ orderId: order.id, round: 1, attempt: 0 }, 10_000);
    await redis.del(...(await redis.keys('bull:dispatch:*')));

    const soon = await reconcileOnce(Date.now());
    expect(soon).toMatchObject({ queued: 0, skippedRecent: 1 });

    const later = await reconcileOnce(Date.now() + 61_000);
    expect(later).toMatchObject({ queued: 1 });
    const offer = await waitFor(() => pendingOffer(order.id), 5_000, 'an offer');
    expect(offer.riderId).toBe(rider.id);
  });

  it('expires an offer whose timeout job never came, and searches again at once', async () => {
    const stale = await insertRider();
    const rider = await riderAt(1);
    await settle();
    const order = await readyOrder();
    const old = await insertOffer({ orderId: order.id, riderId: stale.id, expiresAt: sql`now() - interval '10 seconds'` });

    const result = await reconcileOnce();

    expect(result.expiredOffers).toBe(1);
    const offer = await waitFor(() => pendingOffer(order.id), 5_000, 'a new offer');
    expect(offer.riderId).toBe(rider.id);
    expect((await offersFor(order.id)).find((o) => o.id === old.id)!.status).toBe('EXPIRED');
  });

  it('after a restart, offers a lone rider asked in rounds 1 to 5 the order in round 6 on the first search', async () => {
    const lone = await riderAt(1);
    await settle();
    const order = await readyOrder();
    for (let round = 1; round <= 5; round++) {
      await insertOffer({
        orderId: order.id,
        riderId: lone.id,
        round,
        status: 'EXPIRED',
        expiresAt: sql`now() - interval '1 minute'`,
      });
    }
    // The restart: memory is empty. The rider's next ping wakes dispatch, and that
    // reconciler run makes the first search.
    resetDispatchMemory();
    await pingAt(lone.id, 1);

    const offer = await waitFor(() => pendingOffer(order.id), 5_000, 'an offer in round 6');
    expect(offer).toMatchObject({ riderId: lone.id, round: 6 });
    expect(await offersFor(order.id)).toHaveLength(6);
  });

  it('does not queue orders that are not READY, already have a rider, or have a PENDING offer', async () => {
    await riderAt(1);
    await settle();
    await insertOrder({ status: 'ACCEPTED' });
    const assignedRider = await insertRider({ activeLoad: 1 });
    await insertOrder({ status: 'READY', riderId: assignedRider.id });
    const offered = await readyOrder();
    await insertOffer({ orderId: offered.id, riderId: (await insertRider()).id });

    const result = await reconcileOnce();

    expect(result).toMatchObject({ queued: 0, expiredOffers: 0 });
    expect(recentlyRequested(offered.id)).toBe(false);
  });
});

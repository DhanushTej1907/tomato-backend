// Accepting and declining offers over HTTP, the races around them, and giving capacity back.
// No worker runs in this file: jobs that get queued just sit in Redis, so the spy on
// addFindRider counts exactly what each request queued.
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { closeDb, db } from '../src/db/client.js';
import { offers, orderEvents, orders, riders } from '../src/db/schema.js';
import { setDispatchLogger } from '../src/modules/dispatch/log.js';
import { reconcileOnce } from '../src/modules/dispatch/reconciler.js';
import { recentlyRequested, requestSearch } from '../src/modules/dispatch/searches.js';
import { runOfferTimeout } from '../src/modules/dispatch/service.js';
import * as queue from '../src/queue/queue.js';
import { closeRedis } from '../src/redis.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { pingAt, resetDispatchMemory, sleep, waitFor } from './support/dispatch.js';
import { insertOffer, insertOrder, insertRestaurant, insertRider, insertUser } from './support/factories.js';
import { expectNoInvariantBreaks, openOrdersOf } from './support/invariants.js';
import { resetRedis } from './support/redis.js';

// addFindRider is wrapped in a spy that behaves like the real one unless a test says otherwise.
vi.mock('../src/queue/queue.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/queue/queue.js')>();
  return { ...real, addFindRider: vi.fn(real.addFindRider) };
});
const addFindRider = vi.mocked(queue.addFindRider);
const realAddFindRider = (await vi.importActual<typeof import('../src/queue/queue.js')>('../src/queue/queue.js'))
  .addFindRider;
const redisDown = () => Promise.reject(new Error('connect ECONNREFUSED'));
const redisHangs = () => new Promise<void>(() => {});

let app: App;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  setDispatchLogger(app.log); // silent in tests
});

afterAll(async () => {
  setDispatchLogger(null);
  await queue.closeQueue();
  await app.close();
  await closeRedis();
  await closeDb();
});

beforeEach(async () => {
  await resetDb();
  await resetRedis();
  resetDispatchMemory();
  addFindRider.mockReset();
  addFindRider.mockImplementation(realAddFindRider);
});

type Rider = typeof riders.$inferSelect;

const riderToken = (rider: Rider) => tokenFor(app, { id: rider.userId, role: 'rider', readOnly: false }, { riderId: rider.id });

const accept = (rider: Rider, offerId: string, asRider = rider) =>
  app.inject({
    method: 'POST',
    url: `/api/riders/${rider.id}/offers/${offerId}/accept`,
    headers: bearer(riderToken(asRider)),
  });

const decline = (rider: Rider, offerId: string, asRider = rider) =>
  app.inject({
    method: 'POST',
    url: `/api/riders/${rider.id}/offers/${offerId}/decline`,
    headers: bearer(riderToken(asRider)),
  });

const setStatus = (token: string, orderId: string, status: string) =>
  app.inject({ method: 'POST', url: `/api/orders/${orderId}/status`, headers: bearer(token), payload: { status } });

/** A READY order at a fresh restaurant, a rider, and a PENDING offer of the order to the rider. */
async function offered(riderFields: Partial<typeof riders.$inferInsert> = {}) {
  const restaurant = await insertRestaurant();
  const order = await insertOrder({ restaurantId: restaurant.id, status: 'READY', paymentStatus: 'PAID' });
  const rider = await insertRider(riderFields);
  const offer = await insertOffer({ orderId: order.id, riderId: rider.id });
  const restaurantToken = tokenFor(
    app,
    { id: restaurant.ownerUserId, role: 'restaurant', readOnly: false },
    { restaurantId: restaurant.id },
  );
  return { restaurant, order, rider, offer, restaurantToken };
}

async function adminToken() {
  return tokenFor(app, await insertUser({ role: 'admin' }));
}

const loadOf = async (riderId: string) =>
  (await db.select({ load: riders.activeLoad }).from(riders).where(eq(riders.id, riderId)))[0]!.load;
const orderRow = async (orderId: string) => (await db.select().from(orders).where(eq(orders.id, orderId)))[0]!;
const offerRow = async (offerId: string) => (await db.select().from(offers).where(eq(offers.id, offerId)))[0]!;

/** READY orders with no rider and no offer, waiting for a search. The first is the oldest (ready_at). */
async function waitingOrders(n: number) {
  const restaurant = await insertRestaurant();
  const list = [];
  for (let i = 0; i < n; i++) {
    const readyAt = new Date(Date.now() - (n - i) * 60_000);
    list.push(await insertOrder({ restaurantId: restaurant.id, status: 'READY', readyAt }));
  }
  return list;
}

describe('accepting an offer', () => {
  it('assigns the order: 200, rider_id on the order (also in GET /api/orders/:id), active_load 1, offer ACCEPTED', async () => {
    const { order, rider, offer } = await offered();

    const res = await accept(rider, offer.id);

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      offer_id: offer.id,
      order_id: order.id,
      status: 'ACCEPTED',
      order: { id: order.id, status: 'READY', rider_id: rider.id },
    });
    // The assigned rider may now read the order, and sees themselves on it.
    const read = await app.inject({ method: 'GET', url: `/api/orders/${order.id}`, headers: bearer(riderToken(rider)) });
    expect(read.statusCode).toBe(200);
    expect(read.json().rider_id).toBe(rider.id);
    expect(await loadOf(rider.id)).toBe(1);
    expect((await offerRow(offer.id)).status).toBe('ACCEPTED');
    expect((await orderRow(order.id)).assignedAt).not.toBeNull();
  });

  it('a late accept gets 409 OFFER_EXPIRED even though the timeout job has not run, and changes nothing', async () => {
    const { order, rider } = await offered();
    // Still PENDING, but 1 s past its end by the database clock.
    await db.delete(offers);
    const late = await insertOffer({ orderId: order.id, riderId: rider.id, expiresAt: sql`now() - interval '1 second'` });

    const res = await accept(rider, late.id);

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('OFFER_EXPIRED');
    expect((await offerRow(late.id)).status).toBe('PENDING'); // rolled back, left to the timeout job
    expect((await orderRow(order.id)).riderId).toBeNull();
    expect(await loadOf(rider.id)).toBe(0);
  });

  it('an offer the timeout job already expired also gets 409 OFFER_EXPIRED', async () => {
    const { rider, offer } = await offered();
    await db.update(offers).set({ status: 'EXPIRED' }).where(eq(offers.id, offer.id));
    const res = await accept(rider, offer.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('OFFER_EXPIRED');
  });

  it('accepting twice: the second gets 409 OFFER_ALREADY_ACCEPTED and active_load stays 1', async () => {
    const { rider, offer } = await offered();
    expect((await accept(rider, offer.id)).statusCode).toBe(200);

    const again = await accept(rider, offer.id);

    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('OFFER_ALREADY_ACCEPTED');
    expect(await loadOf(rider.id)).toBe(1);
  });

  it('50 parallel accepts of one offer: exactly one 200, 49 times 409, no 500', async () => {
    const { order, rider, offer } = await offered();

    const results = await Promise.all(Array.from({ length: 50 }, () => accept(rider, offer.id)));

    const codes = results.map((res) => res.statusCode);
    expect(codes.filter((code) => code === 200)).toHaveLength(1);
    expect(codes.filter((code) => code === 409)).toHaveLength(49);
    for (const res of results.filter((r) => r.statusCode === 409)) {
      expect(res.json().error.code).toBe('OFFER_ALREADY_ACCEPTED');
    }
    expect((await orderRow(order.id)).riderId).toBe(rider.id);
    expect(await loadOf(rider.id)).toBe(1);
    await expectNoInvariantBreaks();
  });

  it("refuses: unknown offer 404, another rider's offer 403, another rider's id 403, a bad id 400, no token 401", async () => {
    const { rider, offer } = await offered();
    const stranger = await insertRider();

    const unknown = await accept(rider, '00000000-0000-4000-8000-000000000000');
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe('OFFER_NOT_FOUND');

    // The stranger uses their own rider id, but the offer was made to someone else.
    const notTheirs = await accept(stranger, offer.id);
    expect(notTheirs.statusCode).toBe(403);
    expect(notTheirs.json().error.code).toBe('FORBIDDEN');

    // The stranger puts the real rider's id in the URL.
    const wrongId = await accept(rider, offer.id, stranger);
    expect(wrongId.statusCode).toBe(403);

    const badId = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/not-a-uuid/accept`,
      headers: bearer(riderToken(rider)),
    });
    expect(badId.statusCode).toBe(400);

    const noToken = await app.inject({ method: 'POST', url: `/api/riders/${rider.id}/offers/${offer.id}/accept` });
    expect(noToken.statusCode).toBe(401);

    // None of these touched anything.
    expect((await offerRow(offer.id)).status).toBe('PENDING');
    expect(await loadOf(rider.id)).toBe(0);
  });

  it('a full rider gets 409 RIDER_AT_CAPACITY; the order and the offer are untouched', async () => {
    const { order, rider, offer } = await offered({ capacity: 1, activeLoad: 1 });

    const res = await accept(rider, offer.id);

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('RIDER_AT_CAPACITY');
    expect((await offerRow(offer.id)).status).toBe('PENDING'); // rolled back with the rest
    expect((await orderRow(order.id)).riderId).toBeNull();
    expect(await loadOf(rider.id)).toBe(1);
  });

  it('gives the real reason when the order is the problem: ORDER_ALREADY_ASSIGNED, ORDER_CANCELLED', async () => {
    // States the rules never produce, made by hand, to reach the order guard (step 2).
    const holder = await insertRider({ activeLoad: 1 });
    const assigned = await insertOrder({ status: 'READY', riderId: holder.id });
    const late = await insertRider();
    const offerOnAssigned = await insertOffer({ orderId: assigned.id, riderId: late.id });
    const res1 = await accept(late, offerOnAssigned.id);
    expect(res1.statusCode).toBe(409);
    expect(res1.json().error.code).toBe('ORDER_ALREADY_ASSIGNED');
    expect((await offerRow(offerOnAssigned.id)).status).toBe('PENDING'); // step 1 rolled back

    const cancelled = await insertOrder({ status: 'CANCELLED' });
    const another = await insertRider();
    const offerOnCancelled = await insertOffer({ orderId: cancelled.id, riderId: another.id });
    const res2 = await accept(another, offerOnCancelled.id);
    expect(res2.statusCode).toBe(409);
    expect(res2.json().error.code).toBe('ORDER_CANCELLED');
  });

  it('the unique ACCEPTED index is the backstop: its 23505 becomes 409 ORDER_ALREADY_ASSIGNED, not a 500', async () => {
    // An order that already has an ACCEPTED offer but, through a pretend bug, no rider_id
    // and a second offer PENDING. Step 2 would pass; only the index stops it.
    const order = await insertOrder({ status: 'READY' });
    const first = await insertRider();
    await insertOffer({ orderId: order.id, riderId: first.id, status: 'ACCEPTED' });
    const second = await insertRider();
    const offer = await insertOffer({ orderId: order.id, riderId: second.id });

    const res = await accept(second, offer.id);

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('ORDER_ALREADY_ASSIGNED');
    expect((await orderRow(order.id)).riderId).toBeNull();
    expect(await loadOf(second.id)).toBe(0);
  });

  it('after an accept, the leftover offer-timeout job does nothing: no expiry, no new search', async () => {
    const { order, rider, offer } = await offered();
    expect((await accept(rider, offer.id)).statusCode).toBe(200);
    addFindRider.mockClear();

    await runOfferTimeout({ offerId: offer.id, orderId: order.id, round: 1, attempt: 0 });

    expect((await offerRow(offer.id)).status).toBe('ACCEPTED');
    expect((await orderRow(order.id)).riderId).toBe(rider.id);
    expect(addFindRider).not.toHaveBeenCalled();
  });
});

describe('declining an offer', () => {
  it('closes the offer as DECLINED and queues the next search at once, in the same round', async () => {
    const { order, rider, offer } = await offered();

    const res = await decline(rider, offer.id);

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ offer_id: offer.id, order_id: order.id, status: 'DECLINED' });
    expect((await offerRow(offer.id)).status).toBe('DECLINED');
    // Same round as the offer, so this rider is skipped next time; no delay.
    expect(addFindRider).toHaveBeenCalledWith({ orderId: order.id, round: 1, attempt: 0 }, expect.any(String), 0);
  });

  it('keeps the attempt of the current search, so the radius does not shrink back', async () => {
    const { order, rider, offer } = await offered();
    await requestSearch({ orderId: order.id, round: 1, attempt: 2 }); // the search that made the offer
    addFindRider.mockClear();

    expect((await decline(rider, offer.id)).statusCode).toBe(200);

    expect(addFindRider).toHaveBeenCalledWith({ orderId: order.id, round: 1, attempt: 2 }, expect.any(String), 0);
  });

  it("refuses a repeated decline (409 OFFER_DECLINED), an expired offer (409 OFFER_EXPIRED) and another rider's offer (403)", async () => {
    const { order, rider, offer } = await offered();
    expect((await decline(rider, offer.id)).statusCode).toBe(200);
    const again = await decline(rider, offer.id);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('OFFER_DECLINED');

    // A declined offer cannot be accepted afterwards either.
    const acceptAfter = await accept(rider, offer.id);
    expect(acceptAfter.statusCode).toBe(409);
    expect(acceptAfter.json().error.code).toBe('OFFER_DECLINED');

    const late = await insertOffer({ orderId: order.id, riderId: rider.id, expiresAt: sql`now() - interval '1 second'` });
    const expired = await decline(rider, late.id);
    expect(expired.statusCode).toBe(409);
    expect(expired.json().error.code).toBe('OFFER_EXPIRED');

    const stranger = await insertRider();
    const notTheirs = await decline(stranger, late.id);
    expect(notTheirs.statusCode).toBe(403);
  });
});

describe('accept racing the offer-timeout job', () => {
  // The offer ends 35 ms after it is made; the accept and the timeout job each start after a
  // random 0-40 ms (the accept also spends a few ms on HTTP and the token check). So some
  // accepts land before the end and some after, and the timeout job sometimes runs early (it
  // then answers NOT_DUE and requeues itself).
  const OFFER_LIFE_MS = 35;
  const SPREAD_MS = 40;

  it('100 rounds at the deadline: always exactly one winner, and never an accept after the end', async () => {
    const outcomes = { acceptWon: 0, timeoutWon: 0, timeoutRanEarly: 0 };
    for (let round = 0; round < 100; round++) {
      const restaurant = await insertRestaurant();
      const order = await insertOrder({ restaurantId: restaurant.id, status: 'READY', paymentStatus: 'PAID' });
      const rider = await insertRider();
      const offer = await insertOffer({
        orderId: order.id,
        riderId: rider.id,
        expiresAt: sql`now() + ${OFFER_LIFE_MS} * interval '1 millisecond'`,
      });
      const job = { offerId: offer.id, orderId: order.id, round: 1, attempt: 0 };

      const [acceptRes] = await Promise.all([
        sleep(Math.random() * SPREAD_MS).then(() => accept(rider, offer.id)),
        sleep(Math.random() * SPREAD_MS).then(() => runOfferTimeout(job)),
      ]);
      if ((await offerRow(offer.id)).status === 'PENDING') {
        // The timeout ran before the end (NOT_DUE) and the accept came after it. The worker
        // would run the requeued job after the end; do the same here.
        outcomes.timeoutRanEarly++;
        await sleep(OFFER_LIFE_MS + 5);
        await runOfferTimeout(job);
      }

      const final = await offerRow(offer.id);
      if (acceptRes.statusCode === 200) {
        outcomes.acceptWon++;
        expect(final.status).toBe('ACCEPTED');
        expect((await orderRow(order.id)).riderId).toBe(rider.id);
        expect(await loadOf(rider.id)).toBe(1);
      } else {
        outcomes.timeoutWon++;
        expect(acceptRes.statusCode, acceptRes.body).toBe(409);
        expect(acceptRes.json().error.code).toBe('OFFER_EXPIRED');
        expect(final.status).toBe('EXPIRED');
        expect((await orderRow(order.id)).riderId).toBeNull();
        expect(await loadOf(rider.id)).toBe(0);
      }
    }
    console.info('[race] accept vs offer timeout, 100 rounds:', outcomes);
    // Both outcomes must really happen, or the test proves nothing.
    expect(outcomes.acceptWon).toBeGreaterThan(0);
    expect(outcomes.timeoutWon).toBeGreaterThan(0);
    // Includes acceptedLate: every accepted offer was accepted before its end by the database clock.
    await expectNoInvariantBreaks();
  }, 60_000);
});

describe('accept racing a cancel', () => {
  // The cancel reads the order and runs its checks before its transaction starts, so with
  // equal head starts the accept nearly always wins. A wider random delay for the accept
  // makes both orders, and the close calls in between, happen.
  const ACCEPT_HEAD_START_MS = 15;

  it('admin cancel, 100 rounds: the cancel always wins in the end, the accept 200 or 409, capacity never leaked', async () => {
    const admin = await adminToken();
    const outcomes = { acceptFirst: 0, cancelFirst: 0 };
    for (let round = 0; round < 100; round++) {
      const { order, rider, offer } = await offered();
      const [acceptRes, cancelRes] = await Promise.all([
        sleep(Math.random() * ACCEPT_HEAD_START_MS).then(() => accept(rider, offer.id)),
        sleep(Math.random() * 4).then(() => setStatus(admin, order.id, 'CANCELLED')),
      ]);

      // A deadlock would surface here as a 500 (Postgres error 40P01).
      expect(cancelRes.statusCode, cancelRes.body).toBe(200);
      expect([200, 409], acceptRes.body).toContain(acceptRes.statusCode);
      if (acceptRes.statusCode === 200) outcomes.acceptFirst++;
      else {
        outcomes.cancelFirst++;
        expect(acceptRes.json().error.code).toBe('OFFER_CANCELLED');
      }
      expect((await orderRow(order.id)).status).toBe('CANCELLED');
      // Whoever went first, the cancel gave back what the accept took.
      expect(await openOrdersOf(rider.id)).toBe(0);
      expect(await loadOf(rider.id)).toBe(0);
    }
    console.info('[race] accept vs admin cancel, 100 rounds:', outcomes);
    expect(outcomes.acceptFirst).toBeGreaterThan(0);
    expect(outcomes.cancelFirst).toBeGreaterThan(0);
    await expectNoInvariantBreaks();
  }, 60_000);

  it('restaurant cancel, 100 rounds: exactly one of the two succeeds, and active_load equals the open orders', async () => {
    const outcomes = { acceptWon: 0, cancelWon: 0 };
    for (let round = 0; round < 100; round++) {
      const { order, rider, offer, restaurantToken } = await offered();
      const [acceptRes, cancelRes] = await Promise.all([
        sleep(Math.random() * ACCEPT_HEAD_START_MS).then(() => accept(rider, offer.id)),
        sleep(Math.random() * 4).then(() => setStatus(restaurantToken, order.id, 'CANCELLED')),
      ]);

      const wins = [acceptRes.statusCode, cancelRes.statusCode].filter((code) => code === 200);
      expect(wins, `${acceptRes.body} | ${cancelRes.body}`).toHaveLength(1);

      if (acceptRes.statusCode === 200) {
        // The rider got there first: the restaurant may no longer cancel.
        outcomes.acceptWon++;
        expect(cancelRes.json().error.code).toBe('RIDER_ALREADY_ASSIGNED');
        expect(await openOrdersOf(rider.id)).toBe(1);
        expect(await loadOf(rider.id)).toBe(1);
      } else {
        outcomes.cancelWon++;
        expect(acceptRes.statusCode).toBe(409);
        expect(acceptRes.json().error.code).toBe('OFFER_CANCELLED');
        expect(await openOrdersOf(rider.id)).toBe(0);
        expect(await loadOf(rider.id)).toBe(0);
      }
    }
    console.info('[race] accept vs restaurant cancel, 100 rounds:', outcomes);
    expect(outcomes.acceptWon + outcomes.cancelWon).toBe(100);
    expect(outcomes.acceptWon).toBeGreaterThan(0);
    expect(outcomes.cancelWon).toBeGreaterThan(0);
    await expectNoInvariantBreaks();
  }, 60_000);
});

describe('giving capacity back exactly once', () => {
  it('10 parallel DELIVERED requests: all 200, one change, active_load drops by exactly 1', async () => {
    const rider = await insertRider({ activeLoad: 1 });
    const order = await insertOrder({ status: 'PICKED_UP', riderId: rider.id });
    const token = riderToken(rider);

    const results = await Promise.all(Array.from({ length: 10 }, () => setStatus(token, order.id, 'DELIVERED')));

    expect(results.map((res) => res.statusCode)).toEqual(Array(10).fill(200));
    expect(await loadOf(rider.id)).toBe(0);
    const delivered = await db.select().from(orderEvents).where(eq(orderEvents.orderId, order.id));
    expect(delivered.filter((event) => event.toStatus === 'DELIVERED')).toHaveLength(1);

    // And a repeat later changes nothing either.
    expect((await setStatus(token, order.id, 'DELIVERED')).statusCode).toBe(200);
    expect(await loadOf(rider.id)).toBe(0);
  });

  it('10 parallel admin cancels of an assigned READY order: active_load drops by exactly 1', async () => {
    const { order, rider, offer } = await offered({ capacity: 2 });
    expect((await accept(rider, offer.id)).statusCode).toBe(200);
    const admin = await adminToken();

    const results = await Promise.all(Array.from({ length: 10 }, () => setStatus(admin, order.id, 'CANCELLED')));

    expect(results.map((res) => res.statusCode)).toEqual(Array(10).fill(200));
    expect(await loadOf(rider.id)).toBe(0);
    // rider_id stays on the cancelled order as history.
    expect((await orderRow(order.id)).riderId).toBe(rider.id);
    await expectNoInvariantBreaks();
  });
});

describe('searching for waiting orders when a rider has room', () => {
  it('after an accept that leaves room, queues searches for 2 waiting orders, without delaying the accept', async () => {
    const { rider, offer } = await offered({ capacity: 2 });
    await pingAt(rider.id, 0.5); // riders are active
    await waitingOrders(4);

    const res = await accept(rider, offer.id);

    expect(res.statusCode).toBe(200);
    // It runs after the answer, in the background.
    await waitFor(async () => addFindRider.mock.calls.length >= 2, 2_000, 'two searches');
    await sleep(200);
    expect(addFindRider).toHaveBeenCalledTimes(2);
    for (const [data, , delay] of addFindRider.mock.calls) {
      expect(data).toMatchObject({ round: 1, attempt: 0 });
      expect(delay).toBe(0);
    }
  });

  it('an accept that fills the rider queues nothing', async () => {
    const { rider, offer } = await offered({ capacity: 1 });
    await pingAt(rider.id, 0.5);
    await waitingOrders(2);

    expect((await accept(rider, offer.id)).statusCode).toBe(200);

    await sleep(300);
    expect(addFindRider).not.toHaveBeenCalled();
  });

  it('with room but nothing waiting, an accept sends no job to Redis', async () => {
    const { rider, offer } = await offered({ capacity: 2 });
    await pingAt(rider.id, 0.5);

    expect((await accept(rider, offer.id)).statusCode).toBe(200);

    await sleep(300);
    expect(addFindRider).not.toHaveBeenCalled();
  });

  it('the accept still answers 200 at once when that search fails or Redis hangs', async () => {
    for (const broken of [redisDown, redisHangs]) {
      await resetDb();
      addFindRider.mockReset();
      addFindRider.mockImplementation(broken);
      const { order, rider, offer } = await offered({ capacity: 2 });
      await pingAt(rider.id, 0.5);
      await waitingOrders(1);

      const started = Date.now();
      const res = await accept(rider, offer.id);

      expect(res.statusCode).toBe(200);
      expect(Date.now() - started).toBeLessThan(500);
      expect((await orderRow(order.id)).riderId).toBe(rider.id);
      await waitFor(async () => addFindRider.mock.calls.length > 0, 2_000, 'the background search');
    }
    // Let the hanging add give up (2 s) before the next test resets things.
    await sleep(2_200);
  }, 10_000);

  it('a delivery queues searches at once for up to 5 waiting orders, even ones searched a moment ago', async () => {
    const rider = await insertRider({ capacity: 1, activeLoad: 1 });
    const delivering = await insertOrder({ status: 'PICKED_UP', riderId: rider.id });
    await pingAt(rider.id, 0.5);
    const waiting = await waitingOrders(7);
    // The oldest waiting order is sitting behind a retry a minute away.
    await requestSearch({ orderId: waiting[0]!.id, round: 1, attempt: 1 }, 60_000);
    addFindRider.mockClear();

    const res = await setStatus(riderToken(rider), delivering.id, 'DELIVERED');

    expect(res.statusCode).toBe(200);
    expect(addFindRider).toHaveBeenCalledTimes(5);
    // The order with a waiting retry is searched now (delay 0), keeping its round and attempt.
    expect(addFindRider).toHaveBeenCalledWith({ orderId: waiting[0]!.id, round: 1, attempt: 1 }, expect.any(String), 0);
  });
});

describe('Redis down', () => {
  it('accept, decline and DELIVERED all succeed in Postgres; the reconciler queues the declined order later', async () => {
    addFindRider.mockImplementation(redisDown);

    const first = await offered();
    await pingAt(first.rider.id, 0.5); // so the search after the accept tries Redis too
    await waitingOrders(1);
    const accepted = await accept(first.rider, first.offer.id);
    expect(accepted.statusCode).toBe(200);
    expect(await loadOf(first.rider.id)).toBe(1);

    const second = await offered();
    const declined = await decline(second.rider, second.offer.id);
    expect(declined.statusCode).toBe(200);
    expect((await offerRow(second.offer.id)).status).toBe('DECLINED');
    expect(recentlyRequested(second.order.id)).toBe(false); // not left waiting 60 s

    const third = await insertRider({ activeLoad: 1 });
    const pickedUp = await insertOrder({ status: 'PICKED_UP', riderId: third.id });
    const delivered = await setStatus(riderToken(third), pickedUp.id, 'DELIVERED');
    expect(delivered.statusCode).toBe(200);
    expect(await loadOf(third.id)).toBe(0);

    // Redis is back: the reconciler finds the declined order in Postgres.
    addFindRider.mockImplementation(realAddFindRider);
    addFindRider.mockClear();
    await reconcileOnce();
    expect(addFindRider).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: second.order.id }),
      expect.any(String),
      0,
    );
  });
});

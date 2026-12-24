// Accept, decline and delivery with the real worker running on the local Redis and Postgres.
// Offers last 2 s here (test-env.ts), so "at once" means well under that.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { closeDb } from '../src/db/client.js';
import { riders } from '../src/db/schema.js';
import { onOrderReady } from '../src/modules/dispatch/hooks.js';
import { startDispatch, type DispatchHandle } from '../src/modules/dispatch/runner.js';
import { requestSearch } from '../src/modules/dispatch/searches.js';
import { closeQueue } from '../src/queue/queue.js';
import { closeRedis } from '../src/redis.js';
import { config } from '../src/config.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { offersFor, pendingOffer, pingAt, resetDispatchMemory, settle, sleep, waitFor } from './support/dispatch.js';
import { insertOrder, insertRestaurant, insertRider } from './support/factories.js';
import { resetRedis } from './support/redis.js';

let app: App;
let dispatch: DispatchHandle;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  dispatch = startDispatch(app.log);
});

afterAll(async () => {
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

type Rider = typeof riders.$inferSelect;

const riderToken = (rider: Rider) => tokenFor(app, { id: rider.userId, role: 'rider', readOnly: false }, { riderId: rider.id });
const post = (rider: Rider, url: string, payload?: object) =>
  app.inject({ method: 'POST', url, headers: bearer(riderToken(rider)), ...(payload ? { payload } : {}) });

async function riderAt(km: number, fields: Partial<typeof riders.$inferInsert> = {}) {
  const rider = await insertRider(fields);
  await pingAt(rider.id, km);
  return rider;
}

/** A READY order at a fresh restaurant (at CENTER). */
async function readyOrder() {
  const restaurant = await insertRestaurant();
  return insertOrder({ restaurantId: restaurant.id, status: 'READY' });
}

/** A READY order whose search sits behind a retry a minute away, as after "nobody available". */
async function orderWaitingOnRetry() {
  const order = await readyOrder();
  await requestSearch({ orderId: order.id, round: 1, attempt: 0 }, 60_000);
  return order;
}

const offerTo = (orderId: string, riderId: string) =>
  waitFor(async () => {
    const offer = await pendingOffer(orderId);
    return offer?.riderId === riderId ? offer : null;
  }, 1_500, `an offer of ${orderId} to ${riderId}`);

describe('with the worker running', () => {
  it('a decline moves the order to the next rider at once, long before the offer would have timed out', async () => {
    const nearest = await riderAt(0.5);
    const next = await riderAt(1);
    await settle();
    const order = await readyOrder();
    await onOrderReady(order.id);
    const first = await offerTo(order.id, nearest.id);

    const started = Date.now();
    const res = await post(nearest, `/api/riders/${nearest.id}/offers/${first.id}/decline`);
    expect(res.statusCode, res.body).toBe(200);

    await offerTo(order.id, next.id);
    expect(Date.now() - started).toBeLessThan(config.OFFER_TTL_SECONDS * 1000 * 0.75);
    const all = await offersFor(order.id);
    expect(all.find((offer) => offer.id === first.id)!.status).toBe('DECLINED');
  });

  it('an accept that leaves the rider room offers them a waiting order at once, not at its next retry', async () => {
    const rider = await riderAt(0.5, { capacity: 2 });
    await settle();
    const first = await readyOrder();
    await onOrderReady(first.id);
    const offer = await offerTo(first.id, rider.id);
    // While the rider held that offer, this order's search skipped them and now waits a minute.
    const waiting = await orderWaitingOnRetry();

    const res = await post(rider, `/api/riders/${rider.id}/offers/${offer.id}/accept`);
    expect(res.statusCode, res.body).toBe(200);

    await offerTo(waiting.id, rider.id);
  });

  it('a delivery offers the freed rider a waiting order at once, not at its next retry', async () => {
    const rider = await riderAt(0.5, { capacity: 1, activeLoad: 1 });
    const delivering = await insertOrder({ status: 'PICKED_UP', riderId: rider.id });
    await settle();
    const waiting = await orderWaitingOnRetry();

    const res = await post(rider, `/api/orders/${delivering.id}/status`, { status: 'DELIVERED' });
    expect(res.statusCode, res.body).toBe(200);

    await offerTo(waiting.id, rider.id);
  });

  it('after an accept, the real offer-timeout job comes and goes without changing anything', async () => {
    const rider = await riderAt(0.5);
    await settle();
    const order = await readyOrder();
    await onOrderReady(order.id);
    const offer = await offerTo(order.id, rider.id);
    expect((await post(rider, `/api/riders/${rider.id}/offers/${offer.id}/accept`)).statusCode).toBe(200);

    // Past the offer's end plus the job's margin: the timeout job has run by now.
    await sleep(config.OFFER_TTL_SECONDS * 1000 + 800);

    const all = await offersFor(order.id);
    expect(all).toHaveLength(1); // no new offer for an assigned order
    expect(all[0]!.status).toBe('ACCEPTED');
    const read = await app.inject({ method: 'GET', url: `/api/orders/${order.id}`, headers: bearer(riderToken(rider)) });
    expect(read.json().rider_id).toBe(rider.id);
  });
});

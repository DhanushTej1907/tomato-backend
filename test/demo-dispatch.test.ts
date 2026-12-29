// The rule that keeps demos apart: a rider gets an order only if both belong to the same demo
// session, or both to none. Everybody stands at the same spot, so distance cannot help.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb } from '../src/db/client.js';
import { listDelays } from '../src/modules/admin/service.js';
import { loadOrderForDispatch, ordersNeedingSearch, pickCandidates } from '../src/modules/dispatch/offers.js';
import { listOrders } from '../src/modules/orders/service.js';
import { findNearby } from '../src/modules/riders/location.js';
import { closeQueue } from '../src/queue/queue.js';
import { closeRedis } from '../src/redis.js';
import { resetDb } from './support/db.js';
import { CENTER, pingAt, resetDispatchMemory } from './support/dispatch.js';
import { insertOrder, insertRestaurant, insertRider } from './support/factories.js';
import { resetRedis } from './support/redis.js';

beforeEach(async () => {
  await resetDb();
  await resetRedis();
  resetDispatchMemory();
});
afterAll(async () => {
  await closeQueue();
  await closeRedis();
  await closeDb();
});

/** A rider who just pinged, and a paid READY order, both of this demo session (null: normal). */
async function pair(demoSessionId: string | null) {
  const rider = await insertRider({ demoSessionId });
  await pingAt(rider.id, 0.1);
  const restaurant = await insertRestaurant({ demoSessionId });
  const order = await insertOrder({
    restaurantId: restaurant.id,
    status: 'READY',
    paymentStatus: 'PAID',
    // Late enough for the delays list.
    readyAt: new Date(Date.now() - 10 * 60_000),
  });
  return { rider, order };
}

describe('dispatch keeps demo sessions and normal orders apart', () => {
  it('finds for each order only the rider of the same session, or of none', async () => {
    const pairs = [await pair(null), await pair(randomUUID()), await pair(randomUUID())];
    // Redis finds all three riders for every order; the session decides.
    const nearby = await findNearby(CENTER.lat, CENTER.lng, 3);
    expect(nearby).toHaveLength(3);
    for (const { rider, order } of pairs) {
      const candidates = await pickCandidates(order.id, (await loadOrderForDispatch(order.id))!, 1, nearby);
      expect(candidates.map((candidate) => candidate.riderId)).toEqual([rider.id]);
    }
  });

  it('wakes only orders the freed rider may get; without a rider it returns all', async () => {
    const pairs = [await pair(null), await pair(randomUUID()), await pair(randomUUID())];
    for (const { rider, order } of pairs) {
      const waiting = await ordersNeedingSearch({ near: { ...CENTER, radiusKm: 8 }, forRiderId: rider.id });
      expect(waiting.map((row) => row.orderId)).toEqual([order.id]);
    }
    // The reconciler's call: demo orders are rescued too.
    expect(await ordersNeedingSearch()).toHaveLength(3);
  });
});

describe("the public admin does not see visitors' demos", () => {
  it('in the order list and in the delays', async () => {
    const normal = await pair(null);
    await pair(randomUUID());
    const admin = { userId: randomUUID(), role: 'admin' as const, riderId: null, restaurantId: null, readOnly: true };
    const list = await listOrders(admin, { limit: 50, offset: 0 });
    expect(list.orders.map((order) => order.id)).toEqual([normal.order.id]);
    const delays = await listDelays(50);
    expect(delays.checked).toBe(1);
    expect(delays.orders.map((order) => order.order_id)).toEqual([normal.order.id]);
  });
});

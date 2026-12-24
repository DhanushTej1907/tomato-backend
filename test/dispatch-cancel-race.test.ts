// A cancel of a READY order racing the worker that is creating an offer for it. Both take
// the order lock first (src/db/locks.ts), so one runs entirely before the other.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { closeDb, db, pool } from '../src/db/client.js';
import { createOffer, listLiveOffers } from '../src/modules/dispatch/offers.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { offersFor, sleep } from './support/dispatch.js';
import { insertOrder, insertRestaurant, insertRider, insertUser } from './support/factories.js';

let app: App;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await closeDb();
});

beforeEach(async () => {
  await resetDb();
});

async function readyOrderWithParties() {
  const restaurant = await insertRestaurant();
  const order = await insertOrder({ restaurantId: restaurant.id, status: 'READY' });
  const rider = await insertRider();
  const admin = await insertUser({ role: 'admin' });
  const tokens = {
    admin: tokenFor(app, admin),
    restaurant: tokenFor(
      app,
      { id: restaurant.ownerUserId, role: 'restaurant', readOnly: false },
      { restaurantId: restaurant.id },
    ),
  };
  return { order, rider, tokens };
}

const cancel = (token: string, orderId: string) =>
  app.inject({ method: 'POST', url: `/api/orders/${orderId}/status`, headers: bearer(token), payload: { status: 'CANCELLED' } });

/** Offers left PENDING on an order that is not READY with no rider. Must always be 0. */
async function deadPendingOffers(): Promise<number> {
  const result = await db.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM offers JOIN orders ON orders.id = offers.order_id
    WHERE offers.status = 'PENDING' AND (orders.status <> 'READY' OR orders.rider_id IS NOT NULL)`);
  return result.rows[0]!.count;
}

describe('cancel racing the worker', () => {
  it('the worker waits for the order lock; a cancel that got it first means no offer at all', async () => {
    const { order, rider } = await readyOrderWithParties();
    const holder = await pool.connect();
    try {
      // Play the cancel's part: take the order lock and cancel, but do not commit yet.
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [order.id]);
      await holder.query("UPDATE orders SET status = 'CANCELLED' WHERE id = $1", [order.id]);

      let settled = false;
      const offering = createOffer(order.id, rider.id, 1).finally(() => {
        settled = true;
      });
      await sleep(200);
      expect(settled).toBe(false); // blocked on the lock

      await holder.query('COMMIT');
      expect(await offering).toEqual({ kind: 'ORDER_GONE' });
    } finally {
      holder.release();
    }
    expect(await offersFor(order.id)).toHaveLength(0);
  });

  it('an offer made just before the cancel is cancelled with the order', async () => {
    const { order, rider, tokens } = await readyOrderWithParties();
    const created = await createOffer(order.id, rider.id, 1);
    expect(created.kind).toBe('OFFERED');

    const res = await cancel(tokens.admin, order.id);

    expect(res.statusCode).toBe(200);
    const [offer] = await offersFor(order.id);
    expect(offer!.status).toBe('CANCELLED');
    expect(await listLiveOffers(rider.id)).toEqual([]);
  });

  it('50 parallel rounds of offer vs cancel (admin and restaurant): never a PENDING offer on a cancelled order, no deadlock', async () => {
    for (let round = 0; round < 50; round++) {
      const { order, rider, tokens } = await readyOrderWithParties();
      const token = round % 2 === 0 ? tokens.admin : tokens.restaurant;
      // A random head start of 0-4 ms for either side, so every interleaving gets tried.
      const [offerResult, cancelRes] = await Promise.all([
        sleep(Math.random() * 4).then(() => createOffer(order.id, rider.id, 1)),
        sleep(Math.random() * 4).then(() => cancel(token, order.id)),
      ]);

      expect(cancelRes.statusCode, cancelRes.body).toBe(200);
      expect(['OFFERED', 'ORDER_GONE']).toContain(offerResult.kind);
      expect(await listLiveOffers(rider.id)).toEqual([]);
    }
    expect(await deadPendingOffers()).toBe(0);
  }, 30_000);
});

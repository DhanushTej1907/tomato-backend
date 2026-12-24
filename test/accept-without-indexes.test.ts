// Accept races that the unique indexes normally make impossible to set up: 50 riders holding
// offers for ONE order, and one rider holding 10 offers at once. To build them, this file
// drops the two "one PENDING offer" indexes, so it runs on a temporary database of its own
// that is created here and dropped at the end. No other test file ever sees the change.
//
// Each race runs twice:
//   - with the backstops: the ACCEPTED index and the active_load CHECK are still there;
//   - guards alone: those two are dropped as well, so only the three guarded UPDATEs in
//     accept.ts stand between the requests and a double assignment. If a guard is removed,
//     this phase fails (with the backstops in place, a backstop would hide it).
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Runs before every import below: from here on DATABASE_URL names the temporary database,
// so src/config.ts and the pool in src/db/client.ts point at it. The pool opens no
// connection until the first query, so the database can be created in beforeAll.
const tempDb = await vi.hoisted(async () => {
  const { tempDatabaseUrl } = await import('./support/temp-db.js');
  const previousUrl = process.env.DATABASE_URL;
  const url = tempDatabaseUrl();
  process.env.DATABASE_URL = url;
  return { url, previousUrl };
});

import { buildApp, type App } from '../src/app.js';
import { closeDb, db, pool } from '../src/db/client.js';
import { offers, orders, riders } from '../src/db/schema.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { insertOffer, insertOrder, insertRestaurant, insertRider } from './support/factories.js';
import { expectNoInvariantBreaks, type Invariant } from './support/invariants.js';
import { createTempDatabase, dropTempDatabase } from './support/temp-db.js';

let app: App;

beforeAll(async () => {
  await createTempDatabase(tempDb.url);
  // What makes these races possible at all. Never done outside this database.
  await pool.query('DROP INDEX offers_one_pending_per_order');
  await pool.query('DROP INDEX offers_one_pending_per_rider');
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await closeDb();
  await dropTempDatabase(tempDb.url);
  process.env.DATABASE_URL = tempDb.previousUrl;
});

beforeEach(resetDb);

/** Puts the ACCEPTED index and the load CHECK back (as in the migration), or drops them. */
async function setBackstops(on: boolean): Promise<void> {
  if (on) {
    await pool.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS offers_one_accepted_per_order ON offers (order_id) WHERE status = 'ACCEPTED'`,
    );
    await pool.query('ALTER TABLE riders DROP CONSTRAINT IF EXISTS riders_load_check');
    await pool.query('ALTER TABLE riders ADD CONSTRAINT riders_load_check CHECK (active_load BETWEEN 0 AND capacity)');
  } else {
    await pool.query('DROP INDEX IF EXISTS offers_one_accepted_per_order');
    await pool.query('ALTER TABLE riders DROP CONSTRAINT IF EXISTS riders_load_check');
  }
}

type Rider = typeof riders.$inferSelect;

const accept = (rider: Rider, offerId: string) =>
  app.inject({
    method: 'POST',
    url: `/api/riders/${rider.id}/offers/${offerId}/accept`,
    headers: bearer(tokenFor(app, { id: rider.userId, role: 'rider', readOnly: false }, { riderId: rider.id })),
  });

const loadOf = async (riderId: string) =>
  (await db.select({ load: riders.activeLoad }).from(riders).where(eq(riders.id, riderId)))[0]!.load;

// The losing offers stay PENDING on purpose (their transactions rolled back), and this file
// allows several PENDING offers per order and per rider.
const PENDING_ON_PURPOSE: Invariant[] = ['pendingPerOrder', 'pendingPerRider', 'pendingOnClosedOrder'];

describe.each([
  { phase: 'with the backstop index and CHECK', backstops: true },
  { phase: 'guards alone (ACCEPTED index and CHECK dropped too)', backstops: false },
])('$phase', ({ backstops }) => {
  beforeEach(() => setBackstops(backstops));

  it('50 riders accept offers for the same order at once: one 200, 49 times 409 ORDER_ALREADY_ASSIGNED, no 500', async () => {
    const order = await insertOrder({ status: 'READY', paymentStatus: 'PAID' });
    const contenders: { rider: Rider; offerId: string }[] = [];
    for (let i = 0; i < 50; i++) {
      const rider = await insertRider();
      const offer = await insertOffer({ orderId: order.id, riderId: rider.id });
      contenders.push({ rider, offerId: offer.id });
    }

    const results = await Promise.all(contenders.map(({ rider, offerId }) => accept(rider, offerId)));

    const codes = results.map((res) => res.statusCode);
    expect(codes.filter((code) => code === 200)).toHaveLength(1);
    expect(codes.filter((code) => code === 409)).toHaveLength(49);
    for (const res of results.filter((r) => r.statusCode === 409)) {
      expect(res.json().error.code).toBe('ORDER_ALREADY_ASSIGNED');
    }
    const winner = contenders[codes.indexOf(200)]!.rider;
    const [assigned] = await db.select().from(orders).where(eq(orders.id, order.id));
    expect(assigned!.riderId).toBe(winner.id);
    const accepted = await db
      .select()
      .from(offers)
      .where(and(eq(offers.orderId, order.id), eq(offers.status, 'ACCEPTED')));
    expect(accepted.map((offer) => offer.riderId)).toEqual([winner.id]);
    for (const { rider } of contenders) expect(await loadOf(rider.id)).toBe(rider.id === winner.id ? 1 : 0);
    await expectNoInvariantBreaks(PENDING_ON_PURPOSE);
  }, 20_000);

  it('a rider with capacity 2 accepts 10 offers at once: two 200s, 8 times 409 RIDER_AT_CAPACITY, active_load 2', async () => {
    const rider = await insertRider({ capacity: 2 });
    const restaurant = await insertRestaurant();
    const offerIds: string[] = [];
    for (let i = 0; i < 10; i++) {
      const order = await insertOrder({ restaurantId: restaurant.id, status: 'READY', paymentStatus: 'PAID' });
      offerIds.push((await insertOffer({ orderId: order.id, riderId: rider.id })).id);
    }

    const results = await Promise.all(offerIds.map((offerId) => accept(rider, offerId)));

    const codes = results.map((res) => res.statusCode);
    expect(codes.filter((code) => code === 200)).toHaveLength(2);
    expect(codes.filter((code) => code === 409)).toHaveLength(8);
    for (const res of results.filter((r) => r.statusCode === 409)) {
      expect(res.json().error.code).toBe('RIDER_AT_CAPACITY');
    }
    expect(await loadOf(rider.id)).toBe(2);
    const carried = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM orders WHERE rider_id = ${rider.id}`,
    );
    expect(carried.rows[0]!.count).toBe(2);
    await expectNoInvariantBreaks(PENDING_ON_PURPOSE);
  }, 20_000);
});

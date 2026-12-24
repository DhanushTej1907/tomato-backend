// The rules of dispatch that must hold after any race, checked with SQL over the whole
// database. Every race test ends with expectNoInvariantBreaks(), so they all check the same
// things the same way.
import { sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { db } from '../../src/db/client.js';

const CHECKS = {
  // An order went to two riders.
  doubleAccepted: sql`
    SELECT count(*)::int AS count FROM (
      SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) AS doubled`,
  // active_load is not the rider's real number of open orders (READY or PICKED_UP with their
  // rider_id). A cancelled or delivered order that still uses capacity shows up here.
  loadMismatch: sql`
    SELECT count(*)::int AS count FROM riders
    WHERE active_load <> (SELECT count(*) FROM orders
                          WHERE orders.rider_id = riders.id AND orders.status IN ('READY', 'PICKED_UP'))`,
  // An order offered to two riders at once, or a rider holding two offers at once.
  pendingPerOrder: sql`
    SELECT count(*)::int AS count FROM (
      SELECT order_id FROM offers WHERE status = 'PENDING' GROUP BY order_id HAVING count(*) > 1) AS doubled`,
  pendingPerRider: sql`
    SELECT count(*)::int AS count FROM (
      SELECT rider_id FROM offers WHERE status = 'PENDING' GROUP BY rider_id HAVING count(*) > 1) AS doubled`,
  // An offer still open on an order that no longer needs a rider (cancelled, or assigned).
  pendingOnClosedOrder: sql`
    SELECT count(*)::int AS count FROM offers JOIN orders ON orders.id = offers.order_id
    WHERE offers.status = 'PENDING' AND (orders.status <> 'READY' OR orders.rider_id IS NOT NULL)`,
  // An offer accepted at or after its end, by the database clock. responded_at is the
  // accepting transaction's now(), the same now() its `expires_at > now()` guard used.
  acceptedLate: sql`
    SELECT count(*)::int AS count FROM offers
    WHERE status = 'ACCEPTED' AND responded_at >= expires_at`,
};

export type Invariant = keyof typeof CHECKS;
export type InvariantBreaks = Record<Invariant, number>;

/** How many times each rule is broken right now. Every count must be 0. */
export async function invariantBreaks(): Promise<InvariantBreaks> {
  const breaks = {} as InvariantBreaks;
  for (const [name, query] of Object.entries(CHECKS)) {
    const result = await db.execute<{ count: number }>(query);
    breaks[name as Invariant] = result.rows[0]!.count;
  }
  return breaks;
}

/**
 * Fails the test if any rule is broken. `ignore` lists rules a test breaks on purpose, such
 * as several PENDING offers in the test that drops the unique indexes.
 */
export async function expectNoInvariantBreaks(ignore: Invariant[] = []): Promise<void> {
  const breaks = await invariantBreaks();
  for (const name of ignore) delete (breaks as Partial<InvariantBreaks>)[name];
  const zeros = Object.fromEntries(Object.keys(breaks).map((name) => [name, 0]));
  expect(breaks).toEqual(zeros);
}

/** The rider's open orders: READY or PICKED_UP with their rider_id. active_load must always equal this. */
export async function openOrdersOf(riderId: string): Promise<number> {
  const result = await db.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM orders
    WHERE rider_id = ${riderId} AND status IN ('READY', 'PICKED_UP')`);
  return result.rows[0]!.count;
}

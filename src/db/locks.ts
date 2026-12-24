// A lock named after an order, held until the transaction ends.
import { sql } from 'drizzle-orm';
import type { Tx } from './client.js';

/**
 * Takes Postgres's transaction-level advisory lock for this order. A second transaction
 * asking for the same order waits here until the first commits or rolls back; Postgres
 * releases it by itself, so it can never be left behind.
 *
 * Only two transactions take it, and always as their FIRST statement: the worker creating
 * an offer and the cancel of a READY order. That makes them take turns, which closes a gap
 * row locks cannot: a cancel's "cancel the pending offer" UPDATE cannot see an offer that
 * another transaction has inserted but not yet committed. Taking it first keeps the lock
 * order (order lock, offers, orders, riders), so it cannot cause a deadlock.
 *
 * hashtextextended turns the id into the 64-bit number the lock needs. Two orders with the
 * same hash would only wait for each other a little; they never share a result.
 */
export async function lockOrder(tx: Tx, orderId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${orderId}, 0))`);
}

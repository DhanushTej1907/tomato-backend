// These tests skip our application code and write straight to the database, to prove
// that Postgres itself refuses the rows that would mean double assignment or overload.
// If a later bug slips past the guarded UPDATEs, these constraints still hold.
import { eq, sql } from 'drizzle-orm';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, db } from '../src/db/client.js';
import { getPgError, PG_CHECK_VIOLATION, PG_UNIQUE_VIOLATION } from '../src/db/errors.js';
import { offers, riders } from '../src/db/schema.js';
import { resetDb } from './support/db.js';
import { insertOffer, insertOrder, insertRider, insertUser } from './support/factories.js';

/** Awaits a query that must fail, and returns the Postgres code and constraint it failed on. */
async function pgErrorOf(query: Promise<unknown>) {
  try {
    await query;
  } catch (error) {
    const info = getPgError(error);
    if (!info) throw error;
    return info;
  }
  throw new Error('expected the database to refuse this query, but it succeeded');
}

beforeEach(resetDb);
afterAll(closeDb);

describe('offers: partial unique indexes', () => {
  it('refuses a second PENDING offer for the same order', async () => {
    const order = await insertOrder();
    const [riderA, riderB] = [await insertRider(), await insertRider()];
    await insertOffer({ orderId: order.id, riderId: riderA.id });

    const error = await pgErrorOf(insertOffer({ orderId: order.id, riderId: riderB.id }));

    expect(error).toEqual({ code: PG_UNIQUE_VIOLATION, constraint: 'offers_one_pending_per_order' });
  });

  it('refuses a second ACCEPTED offer for the same order', async () => {
    const order = await insertOrder();
    const [riderA, riderB] = [await insertRider(), await insertRider()];
    await insertOffer({ orderId: order.id, riderId: riderA.id, status: 'ACCEPTED' });

    const error = await pgErrorOf(
      insertOffer({ orderId: order.id, riderId: riderB.id, status: 'ACCEPTED' }),
    );

    expect(error).toEqual({ code: PG_UNIQUE_VIOLATION, constraint: 'offers_one_accepted_per_order' });
  });

  it('refuses to turn a second offer into ACCEPTED for the same order', async () => {
    // The real accept is an UPDATE, not an INSERT. The index guards that path too.
    const order = await insertOrder();
    const [riderA, riderB] = [await insertRider(), await insertRider()];
    await insertOffer({ orderId: order.id, riderId: riderA.id, status: 'ACCEPTED' });
    const second = await insertOffer({ orderId: order.id, riderId: riderB.id, status: 'EXPIRED' });

    const error = await pgErrorOf(
      db.update(offers).set({ status: 'ACCEPTED' }).where(eq(offers.id, second.id)),
    );

    expect(error).toEqual({ code: PG_UNIQUE_VIOLATION, constraint: 'offers_one_accepted_per_order' });
  });

  it('refuses a second PENDING offer for the same rider', async () => {
    const rider = await insertRider();
    const [orderA, orderB] = [await insertOrder(), await insertOrder()];
    await insertOffer({ orderId: orderA.id, riderId: rider.id });

    const error = await pgErrorOf(insertOffer({ orderId: orderB.id, riderId: rider.id }));

    expect(error).toEqual({ code: PG_UNIQUE_VIOLATION, constraint: 'offers_one_pending_per_rider' });
  });

  it('allows a new PENDING offer once the old one has EXPIRED', async () => {
    // The indexes are partial: closed offers do not count, so a timed-out order can be
    // offered again, even to the same rider.
    const order = await insertOrder();
    const rider = await insertRider();
    const first = await insertOffer({ orderId: order.id, riderId: rider.id });
    await db.update(offers).set({ status: 'EXPIRED' }).where(eq(offers.id, first.id));

    const second = await insertOffer({ orderId: order.id, riderId: rider.id, round: 2 });

    expect(second.status).toBe('PENDING');
  });
});

describe('riders: CHECK on active_load', () => {
  it('refuses an active_load above capacity', async () => {
    const rider = await insertRider({ capacity: 2, activeLoad: 2 });

    const error = await pgErrorOf(
      db
        .update(riders)
        .set({ activeLoad: sql`${riders.activeLoad} + 1` })
        .where(eq(riders.id, rider.id)),
    );

    expect(error).toEqual({ code: PG_CHECK_VIOLATION, constraint: 'riders_load_check' });
  });

  it('refuses a negative active_load, so capacity cannot be given back twice', async () => {
    const rider = await insertRider({ activeLoad: 0 });

    const error = await pgErrorOf(
      db.update(riders).set({ activeLoad: -1 }).where(eq(riders.id, rider.id)),
    );

    expect(error).toEqual({ code: PG_CHECK_VIOLATION, constraint: 'riders_load_check' });
  });

  it('refuses a capacity below 1', async () => {
    const error = await pgErrorOf(insertRider({ capacity: 0 }));

    expect(error.code).toBe(PG_CHECK_VIOLATION);
  });
});

describe('orders and users: unique keys', () => {
  it('refuses the same idempotency key twice for one customer', async () => {
    const customer = await insertUser();
    await insertOrder({ customerId: customer.id, idempotencyKey: 'key-1' });

    const error = await pgErrorOf(insertOrder({ customerId: customer.id, idempotencyKey: 'key-1' }));

    expect(error).toEqual({ code: PG_UNIQUE_VIOLATION, constraint: 'orders_customer_idempotency_key' });
  });

  it('allows the same idempotency key for two different customers', async () => {
    await insertOrder({ idempotencyKey: 'shared-key' });
    const second = await insertOrder({ idempotencyKey: 'shared-key' });

    expect(second.idempotencyKey).toBe('shared-key');
  });

  it('refuses a second user with the same email', async () => {
    await insertUser({ email: 'same@example.test' });

    const error = await pgErrorOf(insertUser({ email: 'same@example.test' }));

    expect(error).toEqual({ code: PG_UNIQUE_VIOLATION, constraint: 'users_email_unique' });
  });
});

describe('getPgError', () => {
  it('finds the Postgres code inside a DrizzleQueryError', () => {
    const driverError = Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint: 'offers_one_accepted_per_order',
    });
    const wrapped = new DrizzleQueryError('insert into offers ...', [], driverError);

    expect(getPgError(wrapped)).toEqual({ code: '23505', constraint: 'offers_one_accepted_per_order' });
  });

  it('returns undefined for an error that did not come from Postgres', () => {
    expect(getPgError(new Error('boom'))).toBeUndefined();
    expect(getPgError('not an error')).toBeUndefined();
  });
});

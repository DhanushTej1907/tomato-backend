// Small helpers that insert a row with sensible defaults, so a test only spells out the
// fields it cares about. They write straight to the database, without any API or rules.
import { randomUUID } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../../src/db/client.js';
import { offers, orders, restaurants, riders, users } from '../../src/db/schema.js';

type UserRow = typeof users.$inferSelect;
type RiderRow = typeof riders.$inferSelect;
type OrderRow = typeof orders.$inferSelect;
type OfferRow = typeof offers.$inferSelect;

export async function insertUser(
  fields: Partial<typeof users.$inferInsert> = {},
): Promise<UserRow> {
  const [row] = await db
    .insert(users)
    .values({
      role: 'customer',
      name: 'Test User',
      // A fresh email each time, because emails are unique.
      email: `user-${randomUUID()}@example.test`,
      passwordHash: 'not-a-real-hash',
      ...fields,
    })
    .returning();
  return row!;
}

export async function insertRestaurant(
  fields: Partial<typeof restaurants.$inferInsert> = {},
) {
  const ownerUserId = fields.ownerUserId ?? (await insertUser({ role: 'restaurant' })).id;
  const [row] = await db
    .insert(restaurants)
    .values({ name: 'Test Kitchen', lat: 12.9716, lng: 77.5946, ...fields, ownerUserId })
    .returning();
  return row!;
}

export async function insertRider(fields: Partial<typeof riders.$inferInsert> = {}): Promise<RiderRow> {
  const userId = fields.userId ?? (await insertUser({ role: 'rider' })).id;
  const [row] = await db
    .insert(riders)
    .values({ ...fields, userId })
    .returning();
  return row!;
}

export async function insertOrder(fields: Partial<typeof orders.$inferInsert> = {}): Promise<OrderRow> {
  const customerId = fields.customerId ?? (await insertUser({ role: 'customer' })).id;
  const restaurantId = fields.restaurantId ?? (await insertRestaurant()).id;
  const [row] = await db
    .insert(orders)
    .values({
      items: [{ name: 'Masala Dosa', qty: 1, price_paise: 12000 }],
      totalPaise: 12000,
      dropLat: 12.975,
      dropLng: 77.6,
      idempotencyKey: randomUUID(),
      requestHash: 'test-hash',
      ...fields,
      customerId,
      restaurantId,
    })
    .returning();
  return row!;
}

/** Inserts an offer. Needs an order id and a rider id; expires 30 s from the database's now(). */
export async function insertOffer(
  fields: Omit<Partial<typeof offers.$inferInsert>, 'expiresAt'> & {
    orderId: string;
    riderId: string;
    // A Date, or SQL such as now() - interval '1 second' to use the database clock.
    expiresAt?: Date | SQL;
  },
): Promise<OfferRow> {
  const [row] = await db
    .insert(offers)
    .values({ expiresAt: sql`now() + interval '30 seconds'`, ...fields })
    .returning();
  return row!;
}

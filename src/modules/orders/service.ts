// Creating and reading orders. Money is integer paise in here and rupees only in
// formatOrder(), the one place that builds the JSON clients see.
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { orderEvents, orders, restaurants } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { randomPointNear, type Point } from '../../lib/geo.js';
import type { AuthUser } from '../auth/tokens.js';
import { DEFAULT_DROP_KM, type CreateOrderBody, type OrderResponse } from './schemas.js';

export type OrderRow = typeof orders.$inferSelect;

/** How an item is kept in orders.items (jsonb): price in paise, like every amount we store. */
export interface StoredItem {
  name: string;
  qty: number;
  price_paise: number;
}

export interface NormalizedOrderInput {
  restaurantId: string;
  items: StoredItem[];
  drop: Point | null; // null: not sent, a default is picked later
}

/**
 * The request in one canonical form: alias resolved, defaults filled in, rupees turned
 * into paise. Two requests that mean the same order give the same object.
 */
export function normalizeOrderInput(body: CreateOrderBody): NormalizedOrderInput {
  return {
    // The schema's refine guarantees that one of the two is present.
    restaurantId: (body.restaurant_id ?? body.restaurantId)!,
    items: body.items.map((item) => ({
      name: item.name,
      qty: item.qty,
      // Math.round, because 19.99 * 100 is 1998.9999999999998 in floating point.
      price_paise: Math.round(item.price * 100),
    })),
    drop: body.drop ? { lat: body.drop.lat, lng: body.drop.lng } : null,
  };
}

/**
 * Fingerprint of a request, stored with the order to tell "the same request again" from
 * "the same key with a different order" (422). It is taken from the normalized input, so
 * unknown fields, key order and restaurant_id vs restaurantId do not change it.
 * JSON.stringify is stable here because normalizeOrderInput builds the object itself,
 * always with the same keys in the same order.
 */
export function hashOrderInput(input: NormalizedOrderInput): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export function totalPaise(items: StoredItem[]): number {
  return items.reduce((sum, item) => sum + item.qty * item.price_paise, 0);
}

export interface CreateOrderResult {
  order: OrderRow;
  replayed: boolean; // true: this key was used before, and this is the original order
}

export async function createOrder(
  customer: AuthUser,
  idempotencyKey: string,
  body: CreateOrderBody,
): Promise<CreateOrderResult> {
  const input = normalizeOrderInput(body);
  // Hashed before the random drop default below, so a retry without "drop" still matches.
  const requestHash = hashOrderInput(input);

  const [restaurant] = await db
    .select({ lat: restaurants.lat, lng: restaurants.lng })
    .from(restaurants)
    .where(eq(restaurants.id, input.restaurantId));
  if (!restaurant) {
    throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'No restaurant with this restaurant_id');
  }
  const drop = input.drop ?? randomPointNear(restaurant, DEFAULT_DROP_KM);

  return db.transaction(async (tx) => {
    // Race-free idempotency. UNIQUE (customer_id, idempotency_key) lets only one row in.
    // If a parallel request with the same key has inserted but not committed yet, Postgres
    // makes this INSERT wait for it. If that request commits, this one "does nothing" and
    // returns no row; if it rolls back, this one inserts. No check-then-insert gap exists,
    // so 20 parallel retries create exactly one order.
    const [created] = await tx
      .insert(orders)
      .values({
        customerId: customer.userId,
        restaurantId: input.restaurantId,
        items: input.items,
        totalPaise: totalPaise(input.items),
        dropLat: drop.lat,
        dropLng: drop.lng,
        idempotencyKey,
        requestHash,
      })
      .onConflictDoNothing({ target: [orders.customerId, orders.idempotencyKey] })
      .returning();

    if (created) {
      // The creation event, in the same transaction: an order never exists without it.
      await tx.insert(orderEvents).values({
        orderId: created.id,
        fromStatus: null,
        toStatus: 'PLACED',
        actorRole: 'customer',
        actorId: customer.userId,
      });
      return { order: created, replayed: false };
    }

    // The key was used before. Under READ COMMITTED each statement sees everything
    // committed before it started, so this SELECT finds the row the winner committed.
    const [existing] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.customerId, customer.userId), eq(orders.idempotencyKey, idempotencyKey)));
    if (!existing) {
      // Cannot happen (orders are never deleted), but never return an order we do not have.
      throw new Error('Idempotency conflict but no existing order found');
    }
    if (existing.requestHash !== requestHash) {
      throw new AppError(
        422,
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used for a different order. Use a new key for a new order.',
      );
    }
    return { order: existing, replayed: true };
  });
}

export async function getOrder(id: string): Promise<OrderRow> {
  const [order] = await db.select().from(orders).where(eq(orders.id, id));
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'No order with this id');
  }
  return order;
}

/**
 * Who may see an order: any admin (the read-only one too, since reading is allowed), its
 * customer, its restaurant, and the rider assigned to it. Ids come from the verified token,
 * never from the request, so nobody can claim to be someone else.
 */
export function canViewOrder(user: AuthUser, order: OrderRow): boolean {
  switch (user.role) {
    case 'admin':
      return true;
    case 'customer':
      return order.customerId === user.userId;
    case 'restaurant':
      return user.restaurantId !== null && order.restaurantId === user.restaurantId;
    case 'rider':
      return user.riderId !== null && order.riderId === user.riderId;
  }
}

export function assertCanViewOrder(user: AuthUser, order: OrderRow): void {
  if (!canViewOrder(user, order)) {
    throw new AppError(403, 'FORBIDDEN', 'Not yours: you cannot see this order');
  }
}

const toRupees = (paise: number) => paise / 100;

/** The order as clients see it: snake_case and rupees. */
export function formatOrder(order: OrderRow): OrderResponse {
  const items = order.items as StoredItem[];
  return {
    id: order.id,
    status: order.status,
    total: toRupees(order.totalPaise),
    items: items.map((item) => ({ name: item.name, qty: item.qty, price: toRupees(item.price_paise) })),
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    rider_id: order.riderId,
    payment_status: order.paymentStatus,
    drop: { lat: order.dropLat, lng: order.dropLng },
    created_at: order.createdAt.toISOString(),
  };
}

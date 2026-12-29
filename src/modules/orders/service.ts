// Creating and reading orders. Money is integer paise in here and rupees only in
// formatOrder(), the one place that builds the JSON clients see.
import { createHash } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { lockOrder } from '../../db/locks.js';
import { offers, orderEvents, orders, restaurants, riders } from '../../db/schema.js';
import { announceOrder } from '../../events.js';
import { AppError } from '../../lib/errors.js';
import { randomPointNear, type Point } from '../../lib/geo.js';
import { assertCanWrite } from '../auth/guards.js';
import type { AuthUser } from '../auth/tokens.js';
import { onCapacityFreed, onOrderCancelled, onOrderReady } from '../dispatch/hooks.js';
import {
  DEFAULT_DROP_KM,
  type CreateOrderBody,
  type ListOrdersQuery,
  type ListOrdersResponse,
  type OrderResponse,
} from './schemas.js';
import { findTransition, transitionOrder, type OrderStatus } from './transitions.js';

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

/**
 * canViewOrder() as a WHERE condition: the orders this user may see. The one difference:
 * an admin's list leaves out demo orders. The admin login in the README is public, so
 * visitors would otherwise see each other's demos there.
 */
function visibleTo(user: AuthUser): SQL {
  switch (user.role) {
    case 'admin':
      return isNull(restaurants.demoSessionId);
    case 'customer':
      return eq(orders.customerId, user.userId);
    // A token without a restaurant or rider id sees nothing (id = NULL is never true).
    case 'restaurant':
      return sql`${orders.restaurantId} = ${user.restaurantId}::uuid`;
    case 'rider':
      return sql`${orders.riderId} = ${user.riderId}::uuid`;
  }
}

/** GET /api/orders: the user's own orders (for an admin all except demos), newest first. */
export async function listOrders(user: AuthUser, query: ListOrdersQuery): Promise<ListOrdersResponse> {
  const rows = await db
    .select({ order: orders, restaurant: { name: restaurants.name, lat: restaurants.lat, lng: restaurants.lng } })
    .from(orders)
    .innerJoin(restaurants, eq(restaurants.id, orders.restaurantId))
    // and() skips undefined conditions.
    .where(and(visibleTo(user), query.status ? inArray(orders.status, query.status) : undefined))
    // The id makes the order of two orders created at the same moment fixed, so pages do not overlap.
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(query.limit)
    .offset(query.offset);
  return {
    orders: rows.map(({ order, restaurant }) => ({
      ...formatOrder(order),
      restaurant_name: restaurant.name,
      pickup: { lat: restaurant.lat, lng: restaurant.lng },
    })),
  };
}

/** Thrown inside the transaction when our guarded UPDATE matched nothing (status changed, or a rider was assigned); rolls it all back. */
class OrderChangedMeanwhile extends Error {}

export interface ChangeStatusResult {
  order: OrderRow;
  changed: boolean; // false: the order already had this status, nothing was written
}

/**
 * POST /api/orders/:id/status. The checks run in this order, and the first that fails answers:
 * not a party to the order 403, read-only admin 403, same status 200 (no change), unpaid
 * order 409 PAYMENT_PENDING, move not in TRANSITIONS 409, wrong role for the move 403.
 */
export async function changeOrderStatus(
  user: AuthUser,
  orderId: string,
  to: OrderStatus,
): Promise<ChangeStatusResult> {
  const order = await getOrder(orderId);
  // First, so a stranger learns nothing about the order, not even its status.
  assertCanViewOrder(user, order);
  if (user.role === 'admin') assertCanWrite(user);

  const from = order.status;
  // Asking again for the status the order already has is a harmless retry.
  if (from === to) return { order, changed: false };

  if (to === 'ACCEPTED' && from === 'PLACED' && user.role === 'restaurant') {
    throw new AppError(409, 'PAYMENT_PENDING', 'This order is not paid yet. It is accepted when the payment arrives.');
  }

  const transition = findTransition(from, to);
  if (!transition) {
    throw new AppError(409, 'INVALID_TRANSITION', `An order cannot go from ${from} to ${to}`, {
      current_status: from,
      requested_status: to,
    });
  }
  if (!transition.who.includes(user.role)) {
    throw new AppError(403, 'FORBIDDEN', `Only ${transition.who.join(' or ')} can move an order from ${from} to ${to}`);
  }

  // A READY order may have a live offer and an assigned rider to let go of.
  const cancelWhileReady = from === 'READY' && to === 'CANCELLED';
  // A restaurant may cancel a READY order only while no rider has it. Checked by the
  // guarded UPDATE itself (transitionOrder), not by reading `order` above, which may be stale.
  const requireNoRider = cancelWhileReady && user.role === 'restaurant';

  let updated: OrderRow;
  try {
    updated = await db.transaction(async (tx) => {
      // Locks are taken in the order (order lock,) offers, orders, riders, the same order
      // as the accept transaction (CLAUDE.md rule 2). Two transactions that lock rows in
      // the same order can wait for each other but never deadlock.

      // 0. The order lock, first of all. The dispatch worker takes it too before inserting
      //    an offer (dispatch/offers.ts, createOffer). Without it, the worker could insert
      //    an offer after step 1 ran (step 1 cannot see an uncommitted insert) and commit
      //    before step 2, leaving a PENDING offer on a cancelled order.
      if (cancelWhileReady) await lockOrder(tx, orderId);

      // 1. offers: a pending offer for a cancelled order must not be accepted. If a rider's
      //    accept holds this offer row, we wait; once it commits the offer is ACCEPTED, this
      //    matches nothing, and step 3 frees the rider the accept just assigned.
      if (cancelWhileReady) {
        await tx
          .update(offers)
          .set({ status: 'CANCELLED', respondedAt: sql`now()` })
          .where(and(eq(offers.orderId, orderId), eq(offers.status, 'PENDING')));
      }

      // 2. orders: the guarded UPDATE and its order_events row.
      const row = await transitionOrder(tx, {
        orderId,
        from,
        to,
        actor: { role: user.role, id: user.userId },
        requireNoRider,
      });
      if (!row) throw new OrderChangedMeanwhile();

      // 3. riders: give back the unit of capacity the accept took. rider_id stays on the
      //    order as history; active_load is the real count.
      if ((to === 'DELIVERED' || cancelWhileReady) && row.riderId) {
        const freed = await tx
          .update(riders)
          .set({ activeLoad: sql`${riders.activeLoad} - 1` })
          .where(and(eq(riders.id, row.riderId), gt(riders.activeLoad, 0)))
          .returning({ id: riders.id });
        if (freed.length === 0) {
          // A rider with an order always has active_load >= 1. If not, stop rather than hide it.
          throw new Error(`Rider ${row.riderId} has an order but active_load is 0`);
        }
      }
      return row;
    });
  } catch (error) {
    if (!(error instanceof OrderChangedMeanwhile)) throw error;
    // Another request changed the order between our read and our UPDATE. If it moved the
    // order where we wanted it (two parallel cancels), the answer is the same as for a
    // retry: 200 and no change. Otherwise our move no longer applies.
    const now = await getOrder(orderId);
    if (now.status === to) return { order: now, changed: false };
    if (requireNoRider && now.status === 'READY' && now.riderId) {
      throw new AppError(409, 'RIDER_ALREADY_ASSIGNED', 'A rider already has this order; only an admin can cancel it now', {
        current_status: now.status,
      });
    }
    throw new AppError(409, 'INVALID_TRANSITION', `An order cannot go from ${now.status} to ${to}`, {
      current_status: now.status,
      requested_status: to,
    });
  }

  // After the commit, never inside it (CLAUDE.md rule 8). Live tracking first: it only
  // writes to open streams in memory and returns at once.
  announceOrder(updated);
  if (to === 'READY') await onOrderReady(updated.id);
  if (to === 'CANCELLED') onOrderCancelled(updated.id);
  // A rider got a unit of capacity back: search at once for orders waiting near them. Only
  // the request that made the change gets here (a repeat or a race loser returned above),
  // so this runs once per freed unit, like the active_load - 1.
  if (updated.riderId && (to === 'DELIVERED' || cancelWhileReady)) await onCapacityFreed(updated.riderId);

  return { order: updated, changed: true };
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
    batch_id: order.batchId,
    payment_status: order.paymentStatus,
    drop: { lat: order.dropLat, lng: order.dropLng },
    created_at: order.createdAt.toISOString(),
  };
}

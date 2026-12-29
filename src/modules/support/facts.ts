// Reads everything the support answer and the delays list say about orders: one Postgres query
// (one more if any is in a batch) and one Redis round trip, however many orders. Callers check access before they call this.
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { orderEvents, orders, restaurants } from '../../db/schema.js';
import { routeKm } from '../../lib/eta.js';
import { haversineKm, type Point } from '../../lib/geo.js';
import type { OrderStatus } from '../orders/transitions.js';
import type { EtaView, LocationStatus } from '../tracking/schemas.js';
import { assignedRiderId, buildView, loadBatchMates, loadPositions, toKnownPosition, type BatchMate } from '../tracking/view.js';
import { classifyDelay, UNTAKEN_OFFERS_WINDOW_MIN, type DelayReason } from './delay.js';

export interface OrderFacts {
  orderId: string;
  restaurantId: string;
  status: OrderStatus;
  /** The rider carrying the order now, or null. */
  rider: { id: string; locationStatus: LocationStatus; kmToNextStop: number | null } | null;
  eta: EtaView | null;
  delayReason: DelayReason | null;
  /** Minutes in the current stage. */
  waitingMin: number;
}

export interface TimelineEntry {
  status: OrderStatus;
  minutesAgo: number;
}

// The database's clock in milliseconds. Every time we compare it with was written by that clock.
const dbNowMs = sql<number>`(extract(epoch FROM now()) * 1000)::float8`;
const minutesBetween = (from: Date, nowMs: number) => Math.max(0, (nowMs - from.getTime()) / 60_000);

export async function loadFacts(orderIds: string[]): Promise<OrderFacts[]> {
  if (orderIds.length === 0) return [];
  const rows = await db
    .select({
      order: orders,
      restaurant: { lat: restaurants.lat, lng: restaurants.lng, avgPrepMin: restaurants.avgPrepMin },
      nowMs: dbNowMs,
      untakenOffers: sql<number>`(
        SELECT count(*)::int FROM offers
        WHERE offers.order_id = ${orders.id} AND offers.status IN ('EXPIRED', 'DECLINED')
          AND offers.created_at > now() - ${UNTAKEN_OFFERS_WINDOW_MIN} * interval '1 minute')`,
    })
    .from(orders)
    .innerJoin(restaurants, eq(restaurants.id, orders.restaurantId))
    .where(inArray(orders.id, orderIds));

  const riderIds = rows.map(({ order }) => assignedRiderId(order.status, order.riderId)).filter((id) => id !== null);
  // null when Redis is down: buildView then says UNAVAILABLE, and everything else still works.
  const positions = await loadPositions([...new Set(riderIds)]);
  const mates = await loadBatchMates(rows.map(({ order }) => order));

  return rows.map(({ order, restaurant, nowMs, untakenOffers }) => {
    const drop = { lat: order.dropLat, lng: order.dropLng };
    const riderId = assignedRiderId(order.status, order.riderId);
    const found = riderId ? positions?.get(riderId) : undefined;
    const mate = mates.get(order.id) ?? null;
    // The same function live tracking uses, so support and tracking can never disagree.
    const view = buildView(
      {
        orderId: order.id,
        status: order.status,
        riderId: order.riderId,
        restaurant,
        drop,
        mate,
        position: found ? toKnownPosition(found) : null,
        positionUnavailable: positions === null,
      },
      Date.now(),
    );
    const nextStop = order.status === 'PICKED_UP' ? drop : restaurant;
    const rider = view.rider && {
      id: view.rider.id,
      locationStatus: view.rider.location_status,
      kmToNextStop: view.rider.location ? haversineKm(view.rider.location, nextStop) : null,
    };
    const waitingMin = minutesBetween(stageStart(order), nowMs);
    const delayReason = classifyDelay({
      status: order.status,
      waitingMin,
      avgPrepMin: restaurant.avgPrepMin,
      untakenOffers,
      rider,
      // We do not store where the rider was when they accepted, so before pickup we allow for
      // the farthest rider dispatch may ask (8 km by default).
      tripKm: order.status === 'PICKED_UP' ? tripAfterPickupKm(restaurant, drop, mate) : Math.max(...config.SEARCH_RADIUS_KM),
    });
    return { orderId: order.id, restaurantId: order.restaurantId, status: order.status, rider, eta: view.eta, delayReason, waitingMin };
  });
}

/** Restaurant to customer. In a batch, through the stop the rider makes in between. */
function tripAfterPickupKm(restaurant: Point, drop: Point, mate: BatchMate | null): number {
  if (!mate || mate.status === 'CANCELLED') return haversineKm(restaurant, drop);
  // Also when the mate is delivered already: the rider still made that stop on this trip.
  return routeKm([restaurant, mate.deliveredFirst ? mate.drop : mate.restaurant, drop]);
}

/** When the order entered its current stage. A READY order starts a new stage when a rider takes it. */
function stageStart(order: typeof orders.$inferSelect): Date {
  const start = {
    PLACED: order.createdAt,
    ACCEPTED: order.acceptedAt,
    READY: order.assignedAt ?? order.readyAt,
    PICKED_UP: order.pickedUpAt,
    DELIVERED: order.deliveredAt,
    CANCELLED: order.cancelledAt,
  }[order.status];
  return start ?? order.createdAt;
}

/** The statuses the order went through, oldest first. */
export async function loadTimeline(orderId: string): Promise<TimelineEntry[]> {
  const rows = await db
    .select({ status: orderEvents.toStatus, at: orderEvents.createdAt, nowMs: dbNowMs })
    .from(orderEvents)
    .where(eq(orderEvents.orderId, orderId))
    .orderBy(asc(orderEvents.createdAt));
  return rows.map((row) => ({ status: row.status, minutesAgo: Math.floor(minutesBetween(row.at, row.nowMs)) }));
}

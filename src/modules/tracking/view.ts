// What a watcher sees of an order: its status, the assigned rider's position and the ETA.
// The loaders read Postgres and Redis; buildView() and the merge functions are pure, so the
// rules ("never move backwards", "no rider after delivery") can be tested without either.
import { eq, inArray } from 'drizzle-orm';
import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { orders, restaurants, type orderStatus } from '../../db/schema.js';
import { estimateEtaMinutes } from '../../lib/eta.js';
import type { Point } from '../../lib/geo.js';
import { getPositions, type RiderPosition } from '../riders/location.js';
import type { EtaView, LocationStatus, RiderLive } from './schemas.js';

export type OrderStatus = (typeof orderStatus.enumValues)[number];

/** The facts about an order that tracking needs, all from Postgres. */
export interface OrderFacts {
  orderId: string;
  status: OrderStatus;
  riderId: string | null;
  restaurant: Point;
  drop: Point;
}

/** A rider position as tracking keeps it. atMs is when the rider sent it (null: unknown). */
export interface KnownPosition extends Point {
  atMs: number | null;
}

/** Everything one stream knows about its order. */
export interface TrackState extends OrderFacts {
  position: KnownPosition | null;
  /** The last read of the location store failed (Redis down). */
  positionUnavailable: boolean;
}

export interface TrackView {
  status: OrderStatus;
  rider: RiderLive | null;
  eta: EtaView | null;
}

export const FINAL_STATUSES: readonly OrderStatus[] = ['DELIVERED', 'CANCELLED'];

/**
 * The rider whose position may be shown: only while they carry the order (READY with a
 * rider, or PICKED_UP). rider_id stays on a delivered or cancelled order as history, but
 * then nobody is shown.
 */
export function assignedRiderId(status: OrderStatus, riderId: string | null): string | null {
  return riderId !== null && (status === 'READY' || status === 'PICKED_UP') ? riderId : null;
}

/** Reads several orders and their restaurants' positions in one query. */
export async function loadOrderFacts(orderIds: string[]): Promise<Map<string, OrderFacts>> {
  const facts = new Map<string, OrderFacts>();
  if (orderIds.length === 0) return facts;
  const rows = await db
    .select({
      orderId: orders.id,
      status: orders.status,
      riderId: orders.riderId,
      dropLat: orders.dropLat,
      dropLng: orders.dropLng,
      restaurantLat: restaurants.lat,
      restaurantLng: restaurants.lng,
    })
    .from(orders)
    .innerJoin(restaurants, eq(restaurants.id, orders.restaurantId))
    .where(inArray(orders.id, orderIds));
  for (const row of rows) {
    facts.set(row.orderId, {
      orderId: row.orderId,
      status: row.status,
      riderId: row.riderId,
      restaurant: { lat: row.restaurantLat, lng: row.restaurantLng },
      drop: { lat: row.dropLat, lng: row.dropLng },
    });
  }
  return facts;
}

/**
 * Reads riders' positions from Redis, or returns null if Redis cannot be reached. Never
 * throws: tracking must keep sending status while the location store is down.
 */
export async function loadPositions(riderIds: string[]): Promise<Map<string, RiderPosition> | null> {
  try {
    return await getPositions(riderIds);
  } catch {
    return null;
  }
}

export function toKnownPosition(position: RiderPosition): KnownPosition {
  return { lat: position.lat, lng: position.lng, atMs: position.lastSeenMs };
}

// How far along the lifecycle a status is. A status only ever moves to a higher rank.
const RANK: Record<OrderStatus, number> = {
  PLACED: 0,
  ACCEPTED: 1,
  READY: 2,
  PICKED_UP: 3,
  DELIVERED: 4,
  CANCELLED: 4,
};

/**
 * Applies an order change only if it is newer than what the state already has, and
 * returns whether it changed anything. News can arrive out of order (an announcement held
 * while the snapshot loaded, a heartbeat read that started before a commit), but statuses
 * only move forward and a rider, once set, is never replaced. So "newer" is simply "further
 * along", and an old piece of news can never undo a newer one.
 */
export function mergeOrder(state: TrackState, update: { status: OrderStatus; riderId: string | null }): boolean {
  const further = RANK[update.status] > RANK[state.status];
  const riderAssigned = update.status === state.status && state.riderId === null && update.riderId !== null;
  if (!further && !riderAssigned) return false;
  state.status = update.status;
  state.riderId = update.riderId ?? state.riderId;
  return true;
}

/** Keeps the newest position: one with a later ping time, or any position if none is known. */
export function mergePosition(state: TrackState, position: KnownPosition): boolean {
  const current = state.position;
  const newer =
    current === null || (position.atMs !== null && (current.atMs === null || position.atMs > current.atMs));
  if (!newer) return false;
  state.position = position;
  return true;
}

const isStale = (position: KnownPosition, nowMs: number) =>
  position.atMs === null || nowMs - position.atMs >= config.RIDER_OFFLINE_SECONDS * 1000;

/** The view a watcher gets, from the state, at time nowMs. Pure. */
export function buildView(state: TrackState, nowMs: number): TrackView {
  const riderId = assignedRiderId(state.status, state.riderId);
  if (riderId === null) return { status: state.status, rider: null, eta: null };

  const position = state.position;
  const stale = position !== null && isStale(position, nowMs);
  let locationStatus: LocationStatus;
  if (state.positionUnavailable) locationStatus = 'UNAVAILABLE';
  else if (position === null) locationStatus = 'UNKNOWN';
  else locationStatus = stale ? 'STALE' : 'LIVE';

  const rider: RiderLive = {
    id: riderId,
    location: position && {
      lat: position.lat,
      lng: position.lng,
      updated_at: position.atMs === null ? null : new Date(position.atMs).toISOString(),
      stale,
    },
    location_status: locationStatus,
  };

  // A stale position still gives an ETA, marked stale: "about 12 min, rider offline" helps
  // more than nothing. No position at all gives null: never a guess.
  const minutes = estimateEtaMinutes({ status: state.status, rider: position, restaurant: state.restaurant, drop: state.drop });
  const eta = minutes === null ? null : { minutes, stale };
  return { status: state.status, rider, eta };
}

/**
 * The live part of GET /api/orders/:id. It reads the restaurant from Postgres and the rider
 * from Redis only while a rider carries the order. Redis down gives UNAVAILABLE, not an error.
 */
export async function liveViewForOrder(
  order: typeof orders.$inferSelect,
  nowMs = Date.now(),
): Promise<Pick<TrackView, 'rider' | 'eta'>> {
  const riderId = assignedRiderId(order.status, order.riderId);
  if (riderId === null) return { rider: null, eta: null };

  const [restaurant] = await db
    .select({ lat: restaurants.lat, lng: restaurants.lng })
    .from(restaurants)
    .where(eq(restaurants.id, order.restaurantId));
  const positions = await loadPositions([riderId]);
  const found = positions?.get(riderId);
  const view = buildView(
    {
      orderId: order.id,
      status: order.status,
      riderId: order.riderId,
      // Every order has a restaurant (foreign key), so the fallback is never used.
      restaurant: restaurant ?? { lat: order.dropLat, lng: order.dropLng },
      drop: { lat: order.dropLat, lng: order.dropLng },
      position: found ? toKnownPosition(found) : null,
      positionUnavailable: positions === null,
    },
    nowMs,
  );
  return { rider: view.rider, eta: view.eta };
}

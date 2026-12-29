// What a watcher sees of an order: its status, the assigned rider's position and the ETA.
// The loaders read Postgres and Redis; buildView() and the merge functions are pure, so the
// rules ("never move backwards", "no rider after delivery") can be tested without either.
import { and, eq, inArray } from 'drizzle-orm';
import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { orders, restaurants, type orderStatus } from '../../db/schema.js';
import type { BatchOrder } from '../../events.js';
import { estimateEtaMinutes, isDeliveredFirst } from '../../lib/eta.js';
import type { Point } from '../../lib/geo.js';
import { getPositions, type RiderPosition } from '../riders/location.js';
import type { EtaView, LocationStatus, RiderLive } from './schemas.js';

export type OrderStatus = (typeof orderStatus.enumValues)[number];

/** The other order of a batch, as tracking keeps it. */
export interface BatchMate extends BatchOrder {
  /** True if the mate is delivered before this order. */
  deliveredFirst: boolean;
}

/** The facts about an order that tracking needs, all from Postgres. */
export interface OrderFacts {
  orderId: string;
  status: OrderStatus;
  riderId: string | null;
  restaurant: Point;
  drop: Point;
  /** The other order of its batch, also when that one is finished; null if there is no batch. */
  mate: BatchMate | null;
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

/**
 * Reads the other order of each batch. Orders without a batch cost nothing: no batch, no query.
 * It looks up by rider_id, which has an index (batch_id has none); a batch has one rider.
 */
export async function loadBatchMates(
  own: { id: string; riderId: string | null; batchId: string | null; assignedAt: Date | null }[],
): Promise<Map<string, BatchMate>> {
  const mates = new Map<string, BatchMate>();
  const batched = own.filter((order) => order.batchId !== null && order.riderId !== null);
  if (batched.length === 0) return mates;
  const rows = await db
    .select({
      orderId: orders.id,
      batchId: orders.batchId,
      status: orders.status,
      assignedAt: orders.assignedAt,
      restaurant: { lat: restaurants.lat, lng: restaurants.lng },
      drop: { lat: orders.dropLat, lng: orders.dropLng },
    })
    .from(orders)
    .innerJoin(restaurants, eq(restaurants.id, orders.restaurantId))
    .where(
      and(
        inArray(orders.riderId, [...new Set(batched.map((order) => order.riderId!))]),
        inArray(orders.batchId, [...new Set(batched.map((order) => order.batchId!))]),
      ),
    );
  for (const order of batched) {
    const row = rows.find((other) => other.batchId === order.batchId && other.orderId !== order.id);
    if (!row) continue;
    const { batchId: _, assignedAt, ...rest } = row;
    const mate = { ...rest, assignedAtMs: assignedAt?.getTime() ?? 0 };
    const deliveredFirst = isDeliveredFirst(mate, { orderId: order.id, assignedAtMs: order.assignedAt?.getTime() ?? 0 });
    mates.set(order.id, { ...mate, deliveredFirst });
  }
  return mates;
}

/** Reads several orders and their restaurants' positions in one query, and one more if any is in a batch. */
export async function loadOrderFacts(orderIds: string[]): Promise<Map<string, OrderFacts>> {
  const facts = new Map<string, OrderFacts>();
  if (orderIds.length === 0) return facts;
  const rows = await db
    .select({
      orderId: orders.id,
      status: orders.status,
      riderId: orders.riderId,
      batchId: orders.batchId,
      assignedAt: orders.assignedAt,
      dropLat: orders.dropLat,
      dropLng: orders.dropLng,
      restaurantLat: restaurants.lat,
      restaurantLng: restaurants.lng,
    })
    .from(orders)
    .innerJoin(restaurants, eq(restaurants.id, orders.restaurantId))
    .where(inArray(orders.id, orderIds));
  const mates = await loadBatchMates(rows.map((row) => ({ ...row, id: row.orderId })));
  for (const row of rows) {
    facts.set(row.orderId, {
      orderId: row.orderId,
      status: row.status,
      riderId: row.riderId,
      restaurant: { lat: row.restaurantLat, lng: row.restaurantLng },
      drop: { lat: row.dropLat, lng: row.dropLng },
      mate: mates.get(row.orderId) ?? null,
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

/** The mate's status moved on. Forward only, like mergeOrder; news about any other order is ignored. */
export function mergeMateStatus(state: TrackState, orderId: string, status: OrderStatus): void {
  if (state.mate?.orderId === orderId && RANK[status] > RANK[state.mate.status]) state.mate = { ...state.mate, status };
}

/**
 * Applies what is known about the batch, again only if it is newer. An order can get a second
 * mate after the first one was cancelled, and that one was always assigned later. null
 * changes nothing: a batch_id is never removed, so null is an older read.
 */
export function mergeMate(state: TrackState, mate: BatchMate | null): void {
  if (mate === null) return;
  if (state.mate?.orderId === mate.orderId) mergeMateStatus(state, mate.orderId, mate.status);
  else if (state.mate === null || mate.assignedAtMs > state.mate.assignedAtMs) state.mate = mate;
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
  const minutes = estimateEtaMinutes({
    status: state.status,
    rider: position,
    restaurant: state.restaurant,
    drop: state.drop,
    mate: state.mate,
  });
  const eta = minutes === null ? null : { minutes, stale };
  return { status: state.status, rider, eta };
}

/**
 * What GET /api/orders/:id adds to the order: where to collect it, and the live part. The rider
 * is read from Redis only while they carry the order. Redis down gives UNAVAILABLE, not an error.
 */
export async function liveViewForOrder(
  order: typeof orders.$inferSelect,
  nowMs = Date.now(),
): Promise<Pick<TrackView, 'rider' | 'eta'> & { pickup: Point }> {
  const [restaurant] = await db
    .select({ lat: restaurants.lat, lng: restaurants.lng })
    .from(restaurants)
    .where(eq(restaurants.id, order.restaurantId));
  // Every order has a restaurant (foreign key), so the fallback is never used.
  const pickup = restaurant ?? { lat: order.dropLat, lng: order.dropLng };
  const riderId = assignedRiderId(order.status, order.riderId);
  if (riderId === null) return { pickup, rider: null, eta: null };

  const mates = await loadBatchMates([order]);
  const positions = await loadPositions([riderId]);
  const found = positions?.get(riderId);
  const view = buildView(
    {
      orderId: order.id,
      status: order.status,
      riderId: order.riderId,
      restaurant: pickup,
      drop: { lat: order.dropLat, lng: order.dropLng },
      mate: mates.get(order.id) ?? null,
      position: found ? toKnownPosition(found) : null,
      positionUnavailable: positions === null,
    },
    nowMs,
  );
  return { pickup, rider: view.rider, eta: view.eta };
}

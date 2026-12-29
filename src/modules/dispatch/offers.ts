// Every Postgres read and write dispatch makes. Times come from the database clock, never
// Date.now() (CLAUDE.md rule 6): an offer's 30 s are measured by the same clock that the
// accept (Prompt 7B) checks with `expires_at > now()`.
import { and, eq, gt, inArray, isNull, notExists, sql } from 'drizzle-orm';
import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { getPgError, PG_UNIQUE_VIOLATION } from '../../db/errors.js';
import { lockOrder } from '../../db/locks.js';
import { offers, orders, restaurants, riders } from '../../db/schema.js';
import { EARTH_RADIUS_KM, type Point } from '../../lib/geo.js';
import type { NearbyRider } from '../riders/location.js';
import { rankRiders, type RiderGroup, type RouteOrder } from './scoring.js';

export interface DispatchOrder {
  status: string;
  riderId: string | null;
  hasPendingOffer: boolean;
  /** The restaurant's demo session, or null for a normal order. */
  demoSessionId: string | null;
  // Where the rider must go first, and then the customer.
  restaurant: Point;
  drop: Point;
}

/** The order, its restaurant's position, and whether it has a PENDING offer, in one query. */
export async function loadOrderForDispatch(orderId: string): Promise<DispatchOrder | null> {
  const [row] = await db
    .select({
      status: orders.status,
      riderId: orders.riderId,
      demoSessionId: restaurants.demoSessionId,
      restaurant: { lat: restaurants.lat, lng: restaurants.lng },
      drop: { lat: orders.dropLat, lng: orders.dropLng },
      hasPendingOffer: sql<boolean>`EXISTS (SELECT 1 FROM offers WHERE offers.order_id = ${orders.id} AND offers.status = 'PENDING')`,
    })
    .from(orders)
    .innerJoin(restaurants, eq(restaurants.id, orders.restaurantId))
    .where(eq(orders.id, orderId));
  return row ?? null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RankedRider = NearbyRider & { group: RiderGroup };

/**
 * Of the riders Redis found nearby, keeps those who can take this order now: ACTIVE, below
 * capacity, of the same demo session as the order (or both of none), holding no PENDING offer,
 * and not already asked about this order in this round.
 * They come back best first (rankRiders in scoring.ts). At most two queries, however many riders.
 */
export async function pickCandidates(
  orderId: string,
  order: DispatchOrder,
  round: number,
  nearby: NearbyRider[],
): Promise<RankedRider[]> {
  // Redis ids are written only by our code, but a stray non-UUID would make Postgres fail
  // the whole query, so it is dropped here instead.
  const ids = nearby.map((rider) => rider.riderId).filter((id) => UUID.test(id));
  if (ids.length === 0) return [];

  const holdsPendingOffer = db
    .select({ one: sql`1` })
    .from(offers)
    .where(and(eq(offers.riderId, riders.id), eq(offers.status, 'PENDING')));
  const askedThisRound = db
    .select({ one: sql`1` })
    .from(offers)
    .where(and(eq(offers.orderId, orderId), eq(offers.riderId, riders.id), eq(offers.round, round)));

  const rows = await db
    .select({ id: riders.id, activeLoad: riders.activeLoad })
    .from(riders)
    .where(
      and(
        inArray(riders.id, ids),
        eq(riders.status, 'ACTIVE'),
        // Like =, but null equals null: normal riders for normal orders, and each demo by itself.
        sql`${riders.demoSessionId} IS NOT DISTINCT FROM ${order.demoSessionId}::uuid`,
        sql`${riders.activeLoad} < ${riders.capacity}`,
        notExists(holdsPendingOffer),
        notExists(askedThisRound),
      ),
    );
  const allowed = new Set(rows.map((row) => row.id));
  const openOrders = await openOrdersByRider(rows.filter((row) => row.activeLoad > 0).map((row) => row.id));
  const candidates = nearby
    .filter((rider) => allowed.has(rider.riderId))
    .map((rider) => ({ ...rider, openOrders: openOrders.get(rider.riderId) ?? [] }));
  return rankRiders(order, candidates);
}

/** The orders these riders carry now. Only used to sort: the accept checks everything that matters. */
async function openOrdersByRider(riderIds: string[]): Promise<Map<string, RouteOrder[]>> {
  const byRider = new Map<string, RouteOrder[]>();
  if (riderIds.length === 0) return byRider;
  const rows = await db
    .select({
      riderId: orders.riderId,
      status: orders.status,
      restaurant: { lat: restaurants.lat, lng: restaurants.lng },
      drop: { lat: orders.dropLat, lng: orders.dropLng },
    })
    .from(orders)
    .innerJoin(restaurants, eq(restaurants.id, orders.restaurantId))
    .where(and(inArray(orders.riderId, riderIds), inArray(orders.status, ['READY', 'PICKED_UP'])));
  for (const { riderId, ...order } of rows) {
    byRider.set(riderId!, [...(byRider.get(riderId!) ?? []), order]);
  }
  return byRider;
}

export type CreateOfferResult =
  | { kind: 'OFFERED'; offerId: string }
  | { kind: 'RIDER_BUSY' } // the rider got another offer a moment ago
  | { kind: 'ALREADY_OFFERED' } // the order got another offer a moment ago
  | { kind: 'ORDER_GONE' }; // the order was cancelled or assigned a moment ago

/** Thrown inside the transaction to roll the insert back. */
class OrderGone extends Error {}

/**
 * Offers the order to one rider, for OFFER_TTL_SECONDS. One transaction:
 *   0. the order lock (lockOrder), so a cancel of this order runs entirely before or after us;
 *   1. INSERT the PENDING offer (offers);
 *   2. re-read the order (orders): still READY with no rider, or roll back.
 * Step 1 comes before step 2 on purpose. If an accept (7B) is giving this order a rider
 * right now, our insert waits for it at the unique index; once it commits, step 2 runs
 * with a fresh snapshot, sees rider_id set, and rolls our offer back.
 */
export async function createOffer(orderId: string, riderId: string, round: number): Promise<CreateOfferResult> {
  try {
    return await db.transaction(async (tx) => {
      await lockOrder(tx, orderId);
      const [offer] = await tx
        .insert(offers)
        .values({
          orderId,
          riderId,
          round,
          expiresAt: sql`now() + ${config.OFFER_TTL_SECONDS} * interval '1 second'`,
        })
        .returning({ id: offers.id });
      const [stillWaiting] = await tx
        .select({ id: orders.id })
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.status, 'READY'), isNull(orders.riderId)));
      if (!stillWaiting) throw new OrderGone();
      return { kind: 'OFFERED' as const, offerId: offer!.id };
    });
  } catch (error) {
    if (error instanceof OrderGone) return { kind: 'ORDER_GONE' };
    // The unique indexes are the backstop (CLAUDE.md rule 3): their refusal is a normal
    // answer here, not a failure.
    const pg = getPgError(error);
    if (pg?.code === PG_UNIQUE_VIOLATION && pg.constraint === 'offers_one_pending_per_rider') {
      return { kind: 'RIDER_BUSY' };
    }
    if (pg?.code === PG_UNIQUE_VIOLATION && pg.constraint === 'offers_one_pending_per_order') {
      return { kind: 'ALREADY_OFFERED' };
    }
    throw error;
  }
}

export type ExpireOfferResult =
  | { kind: 'EXPIRED' }
  | { kind: 'NOT_DUE'; remainingMs: number } // the timeout job ran early: still inside its 30 s
  | { kind: 'CLOSED'; status: string }; // answered, cancelled or already expired

/** Closes a PENDING offer whose time is up, by the database's clock. */
export async function expireOffer(offerId: string): Promise<ExpireOfferResult> {
  const expired = await db
    .update(offers)
    .set({ status: 'EXPIRED', respondedAt: sql`now()` })
    // `expires_at <= now()`: the database decides whether the time is up, not the job.
    // `status = 'PENDING'`: an accept that won the race is left alone.
    .where(and(eq(offers.id, offerId), eq(offers.status, 'PENDING'), sql`${offers.expiresAt} <= now()`))
    .returning({ id: offers.id });
  if (expired.length > 0) return { kind: 'EXPIRED' };

  const [offer] = await db
    .select({
      status: offers.status,
      remainingMs: sql<number>`GREATEST(0, EXTRACT(EPOCH FROM (${offers.expiresAt} - now())) * 1000)::float8`,
    })
    .from(offers)
    .where(eq(offers.id, offerId));
  if (!offer) return { kind: 'CLOSED', status: 'MISSING' };
  if (offer.status === 'PENDING') return { kind: 'NOT_DUE', remainingMs: Number(offer.remainingMs) };
  return { kind: 'CLOSED', status: offer.status };
}

export interface LiveOffer {
  offerId: string;
  orderId: string;
  expiresAt: Date;
  expiresInMs: number;
  restaurantName: string;
  pickup: Point;
  drop: Point;
}

/**
 * GET /api/riders/:id/offers. Only offers a rider could still accept: PENDING, inside their
 * time, and for an order that is READY with no rider. The order check means an offer left
 * on a cancelled or assigned order is never shown, whatever happened to it.
 */
export async function listLiveOffers(riderId: string): Promise<LiveOffer[]> {
  return db
    .select({
      offerId: offers.id,
      orderId: offers.orderId,
      expiresAt: offers.expiresAt,
      // Counted by the database, whose clock also decides when the offer ends (CLAUDE.md rule 6).
      expiresInMs: sql<number>`floor(extract(epoch FROM (${offers.expiresAt} - now())) * 1000)::int`,
      restaurantName: restaurants.name,
      pickup: { lat: restaurants.lat, lng: restaurants.lng },
      drop: { lat: orders.dropLat, lng: orders.dropLng },
    })
    .from(offers)
    .innerJoin(orders, eq(orders.id, offers.orderId))
    .innerJoin(restaurants, eq(restaurants.id, orders.restaurantId))
    .where(
      and(
        eq(offers.riderId, riderId),
        eq(offers.status, 'PENDING'),
        gt(offers.expiresAt, sql`now()`),
        eq(orders.status, 'READY'),
        isNull(orders.riderId),
      ),
    )
    .orderBy(offers.createdAt);
}

// The reconciler leaves an overdue offer to its timeout job for this long first.
const OVERDUE_GRACE_SECONDS = 5;

/** Expires offers whose timeout job seems lost (overdue by more than 5 s). Returns their order ids. */
export async function expireOverdueOffers(): Promise<string[]> {
  const rows = await db
    .update(offers)
    .set({ status: 'EXPIRED', respondedAt: sql`now()` })
    .where(
      and(
        eq(offers.status, 'PENDING'),
        sql`${offers.expiresAt} < now() - ${OVERDUE_GRACE_SECONDS} * interval '1 second'`,
      ),
    )
    .returning({ orderId: offers.orderId });
  return [...new Set(rows.map((row) => row.orderId))];
}

/** The haversine distance of src/lib/geo.ts in SQL: from the order's restaurant to a point, in km. */
function restaurantKmFrom(point: Point) {
  // The casts tell Postgres that the parameters are numbers.
  const lat = sql`${point.lat}::float8`;
  const lng = sql`${point.lng}::float8`;
  return sql`2 * ${EARTH_RADIUS_KM}::float8 * asin(sqrt(least(1,
    power(sind((${restaurants.lat} - ${lat}) / 2), 2)
    + cosd(${lat}) * cosd(${restaurants.lat}) * power(sind((${restaurants.lng} - ${lng}) / 2), 2))))`;
}

export interface WaitingFilter {
  limit?: number;
  /** Only orders whose restaurant is at most radiusKm from this point. Left out: orders anywhere. */
  near?: Point & { radiusKm: number };
  /** Only orders this rider may get: of the same demo session, or both of none (like pickCandidates). */
  forRiderId?: string;
}

/**
 * READY orders with no rider and no PENDING offer: the ones that need a search, oldest first.
 * Each comes with the round to search in: one past the highest round it has ever been offered
 * in, so riders asked in earlier rounds (even before a restart) can be asked again.
 *
 * The distance is checked before the limit, so far orders never use up places.
 */
export async function ordersNeedingSearch({ limit = 1_000, near, forRiderId }: WaitingFilter = {}): Promise<
  { orderId: string; nextRound: number }[]
> {
  const rows = await db
    .select({
      orderId: orders.id,
      nextRound: sql<number>`COALESCE((SELECT max(offers.round) FROM offers WHERE offers.order_id = ${orders.id}), 0) + 1`,
    })
    .from(orders)
    .innerJoin(restaurants, eq(restaurants.id, orders.restaurantId))
    .where(
      and(
        eq(orders.status, 'READY'),
        isNull(orders.riderId),
        sql`NOT EXISTS (SELECT 1 FROM offers WHERE offers.order_id = ${orders.id} AND offers.status = 'PENDING')`,
        // and() skips undefined, so without `near` there is no distance condition.
        near ? sql`${restaurantKmFrom(near)} <= ${near.radiusKm}::float8` : undefined,
        forRiderId
          ? sql`${restaurants.demoSessionId} IS NOT DISTINCT FROM (SELECT riders.demo_session_id FROM riders WHERE riders.id = ${forRiderId})`
          : undefined,
      ),
    )
    .orderBy(orders.readyAt)
    .limit(limit);
  return rows.map((row) => ({ orderId: row.orderId, nextRound: Number(row.nextRound) }));
}

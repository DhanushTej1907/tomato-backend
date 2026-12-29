// Where the rest of the app hands work to dispatch. Kept tiny so callers do not depend
// on how dispatch works inside (queue, worker, BullMQ or not).
//
// Every hook runs AFTER the caller's transaction committed (CLAUDE.md rule 8), never
// throws, and gives up on Redis after about 2 s: the change is already safe in Postgres, and
// if Redis is down the reconciler finds the order there and queues it later.
import { config } from '../../config.js';
import { getPosition, ridersActive } from '../riders/location.js';
import { logDecision, logProblem } from './log.js';
import { ordersNeedingSearch } from './offers.js';
import { currentSearchData, forgetSearch, requestSearch } from './searches.js';

/**
 * Called once an order has become READY. A job queued before the commit could run before
 * it and see the order not READY yet.
 */
export async function onOrderReady(orderId: string): Promise<void> {
  try {
    await requestSearch({ orderId, round: 1, attempt: 0 });
  } catch (error) {
    logProblem({ orderId, reason: (error as Error).message }, 'dispatch: could not queue the search; the reconciler will');
  }
}

/**
 * Called once an order has been cancelled: it needs no more searching, so this process
 * forgets its search for it now instead of keeping the entry until it is pruned. A job
 * already queued for it stops by itself when it finds the order not READY.
 */
export function onOrderCancelled(orderId: string): void {
  forgetSearch(orderId);
}

/**
 * Called after a rider declined an offer: look for the next rider at once. Same round, so
 * the rider who declined is skipped (they were asked in this round), and the attempt of
 * the current search, so the radius does not shrink back to 3 km. After a restart the
 * attempt is unknown and 0 is used.
 */
export async function onOfferDeclined(orderId: string, round: number): Promise<void> {
  const current = currentSearchData(orderId);
  const attempt = current && current.round === round ? current.attempt : 0;
  try {
    await requestSearch({ orderId, round, attempt });
    logDecision({ orderId, round, attempt, reason: 'SEARCH_AFTER_DECLINE' });
  } catch (error) {
    logProblem({ orderId, reason: (error as Error).message }, 'dispatch: could not queue the search; the reconciler will');
  }
}

// How many waiting orders one delivery (or cancel) wakes. Each costs a few Redis commands,
// and one freed unit of capacity can take only one order anyway.
export const FREED_SEARCH_LIMIT = 5;
// How many waiting orders an accept that leaves the rider room wakes.
export const ACCEPT_SEARCH_LIMIT = 2;

/**
 * Searches again, at once, for up to `limit` waiting orders (READY, no rider, no PENDING
 * offer; oldest first) near a rider who has room for another one: after a delivery, a cancel
 * that freed them, or an accept that left them room (while they held a PENDING offer, every
 * search skipped them).
 *
 * "Near" means the restaurant is within the largest search radius of the rider. An order
 * further away cannot be offered to this rider, so searching for it now is useless, and old
 * orders like that would take every place and keep newer ones nearby waiting.
 *
 * Unlike the reconciler it does not skip an order searched in the last 60 s: that order may
 * be waiting up to 30 s for its next retry, and the new request replaces that retry
 * (searches.ts). It keeps the order's current round and attempt when known.
 *
 * This is only a head start. Orders it leaves out, or misses because Redis is down, keep
 * their own retry, and the reconciler looks at waiting orders everywhere.
 *
 * Returns how many searches it queued. Never throws.
 */
export async function searchWaitingOrders(riderId: string, limit: number): Promise<number> {
  // Idle mode: no rider has pinged for 75 s, so every search would find nobody.
  if (!ridersActive(Date.now())) return 0;

  let queued = 0;
  try {
    // Postgres first: when nothing is waiting anywhere, Redis is not touched at all.
    if ((await ordersNeedingSearch({ limit: 1 })).length === 0) return 0;

    const position = await getPosition(riderId);
    if (!position) {
      // Searches find riders by the same stored position, so nobody could offer this rider
      // anything now either.
      logProblem({ riderId }, 'dispatch: freed rider has no stored position; waiting orders keep their own retry');
      return 0;
    }
    const radiusKm = Math.max(...config.SEARCH_RADIUS_KM);
    const waiting = await ordersNeedingSearch({ limit, near: { lat: position.lat, lng: position.lng, radiusKm }, forRiderId: riderId });
    for (const { orderId, nextRound } of waiting) {
      const data = currentSearchData(orderId) ?? { orderId, round: nextRound, attempt: 0 };
      await requestSearch(data);
      queued++;
      logDecision({ orderId, round: data.round, attempt: data.attempt, reason: 'SEARCH_AFTER_CAPACITY_FREED' });
    }
  } catch (error) {
    // Stop at the first failure: Redis (or Postgres) is down, and every other call would
    // also wait 2 s. These orders are READY in Postgres, so the reconciler queues them.
    logProblem({ queued, reason: (error as Error).message }, 'dispatch: could not search for waiting orders; the reconciler will');
  }
  return queued;
}

/** Called after a delivery, or a cancel that freed a rider: this rider has one unit of capacity back. */
export function onCapacityFreed(riderId: string): Promise<number> {
  return searchWaitingOrders(riderId, FREED_SEARCH_LIMIT);
}

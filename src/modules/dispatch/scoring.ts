// Which rider is asked first? Pure functions: they only compute from their inputs (no database,
// no Redis, no clock), so every answer can be checked by hand. ARCHITECTURE.md, "Batching".
import { haversineKm, type Point } from '../../lib/geo.js';

/** Two restaurants at most this far apart count as one pickup trip. */
export const BATCH_PICKUP_KM = 0.5;
/** In a batch, nobody's food travels more than 30 % further than going straight there. */
export const MAX_DETOUR = 0.3;

/** What the batch rule needs to know about an order. */
export interface RouteOrder {
  status: string;
  restaurant: Point;
  drop: Point;
}

/**
 * May one rider carry both orders on one route? `first` is the order the rider already has,
 * and it is delivered first. The route is: restaurant 1, restaurant 2, drop 1, drop 2.
 *
 * Example: the first customer lives 3 km north of the restaurant, the second 1 km east of the
 * first. The second one's food travels 3 + 1 = 4 km instead of 3.16 km straight: 26.5 % more,
 * so yes. At 1.4 km east it is 4.4 km instead of 3.31 km: 32.9 % more, so no.
 */
export function canBatch(first: RouteOrder, second: RouteOrder): boolean {
  // READY means not picked up yet. A rider who has left the restaurant is not sent back.
  if (first.status !== 'READY' || second.status !== 'READY') return false;

  const betweenRestaurants = haversineKm(first.restaurant, second.restaurant);
  if (betweenRestaurants > BATCH_PICKUP_KM) return false;

  const toFirstDrop = haversineKm(second.restaurant, first.drop);
  const firstFoodKm = betweenRestaurants + toFirstDrop;
  const secondFoodKm = toFirstDrop + haversineKm(first.drop, second.drop);
  return withinDetour(firstFoodKm, haversineKm(first.restaurant, first.drop)) &&
    withinDetour(secondFoodKm, haversineKm(second.restaurant, second.drop));
}

// Multiplied, not divided, so a customer right at the restaurant (0 km) is no problem.
const withinDetour = (batchKm: number, straightKm: number) => batchKm <= straightKm * (1 + MAX_DETOUR);

/** A rider who may take the order, with the orders they carry now (READY or PICKED_UP). */
export interface Candidate {
  riderId: string;
  distanceKm: number;
  openOrders: RouteOrder[];
}

export type RiderGroup = 'BATCH' | 'FREE' | 'BUSY';
const GROUP_RANK: Record<RiderGroup, number> = { BATCH: 1, FREE: 2, BUSY: 3 };

/**
 * Sorts the riders for one order. First those for whom it makes a good batch, then those with no
 * order, then those who must finish something else first. Within a group, the nearest first.
 *
 * It only sorts and never removes anyone. Batching is a preference, not a rule: when no batch
 * is possible, the order is offered to the next rider in the list, just as fast.
 */
export function rankRiders<T extends Candidate>(order: RouteOrder, riders: T[]): (T & { group: RiderGroup })[] {
  return riders
    .map((rider) => ({ ...rider, group: groupOf(order, rider.openOrders) }))
    .sort((a, b) => GROUP_RANK[a.group] - GROUP_RANK[b.group] || a.distanceKm - b.distanceKm);
}

function groupOf(order: RouteOrder, openOrders: RouteOrder[]): RiderGroup {
  if (openOrders.length === 0) return 'FREE';
  // A batch is exactly two orders.
  return openOrders.length === 1 && canBatch(openOrders[0]!, order) ? 'BATCH' : 'BUSY';
}

// The delivery estimate. One pure function: it only computes from its inputs (no database,
// no Redis, no clock), so a test or a reviewer can check any answer by hand.
//
// Straight-line distance x a road factor / an average speed (ARCHITECTURE.md, "Live
// tracking and ETA"). Free and instant, but it ignores real roads and traffic.
import { haversineKm, type Point } from './geo.js';

/** Roads are longer than the straight line between two points. */
export const ROAD_FACTOR = 1.3;
/** Average rider speed in city traffic. */
export const AVERAGE_SPEED_KMH = 20;

export interface EtaInput {
  status: string;
  /** Where the assigned rider is (or was last seen); null if unknown. */
  rider: Point | null;
  restaurant: Point;
  drop: Point;
  /** The other order of the batch, if there is one. */
  mate?: RouteMate | null;
}

/** The other order of a batch: two orders that one rider carries on one route. */
export interface RouteMate {
  status: string;
  restaurant: Point;
  drop: Point;
  /** True if the mate is delivered before this order. */
  deliveredFirst: boolean;
}

/** The order the rider accepted first is delivered first, so the first customer never waits behind the second. */
export function isDeliveredFirst(
  a: { orderId: string; assignedAtMs: number },
  b: { orderId: string; assignedAtMs: number },
): boolean {
  // The id only makes a tie come out the same way every time.
  return a.assignedAtMs !== b.assignedAtMs ? a.assignedAtMs < b.assignedAtMs : a.orderId < b.orderId;
}

/** The length of a trip through these points, in a straight line from each to the next. */
export function routeKm(points: Point[]): number {
  let km = 0;
  for (let i = 1; i < points.length; i++) km += haversineKm(points[i - 1]!, points[i]!);
  return km;
}

/**
 * The stops the rider still makes up to and including this customer. A batch is driven as:
 * both restaurants, then both customers. A stop already made, or cancelled, is left out.
 */
function stopsAhead({ status, restaurant, drop, mate }: Omit<EtaInput, 'rider'>): Point[] {
  const own = { status, restaurant, drop };
  const inOrder = !mate ? [own] : mate.deliveredFirst ? [mate, own] : [own, mate];
  const pickups = inOrder.filter((order) => order.status === 'READY').map((order) => order.restaurant);
  const mateDropComesFirst = mate?.deliveredFirst && (mate.status === 'READY' || mate.status === 'PICKED_UP');
  return [...pickups, ...(mateDropComesFirst ? [mate.drop] : []), drop];
}

/**
 * Minutes until delivery, rounded up and at least 1, or null when there is nothing to
 * estimate from (no rider position, or the order is not on its way).
 *
 * - READY (rider assigned, not picked up yet): rider -> restaurant, then restaurant -> customer.
 * - PICKED_UP: rider -> customer.
 * - In a batch the other order's stops on the way count too. So the second customer's estimate
 *   includes the drive to the first customer.
 *
 * No preparation time is added: a rider is assigned only once the restaurant has marked
 * the order READY, so the food is already waiting.
 */
export function estimateEtaMinutes({ rider, ...order }: EtaInput): number | null {
  if (!rider) return null;
  if (order.status !== 'READY' && order.status !== 'PICKED_UP') return null;

  const km = routeKm([rider, ...stopsAhead(order)]);
  const minutes = ((km * ROAD_FACTOR) / AVERAGE_SPEED_KMH) * 60;
  // At least 1 minute until DELIVERED: a rider standing at the door still has to hand it over.
  return Math.max(1, Math.ceil(minutes));
}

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
}

/**
 * Minutes until delivery, rounded up and at least 1, or null when there is nothing to
 * estimate from (no rider position, or the order is not on its way).
 *
 * - READY (rider assigned, not picked up yet): rider -> restaurant, then restaurant -> customer.
 * - PICKED_UP: rider -> customer.
 *
 * No preparation time is added: a rider is assigned only once the restaurant has marked
 * the order READY, so the food is already waiting.
 */
export function estimateEtaMinutes({ status, rider, restaurant, drop }: EtaInput): number | null {
  if (!rider) return null;

  let km: number;
  if (status === 'READY') km = haversineKm(rider, restaurant) + haversineKm(restaurant, drop);
  else if (status === 'PICKED_UP') km = haversineKm(rider, drop);
  else return null;

  const minutes = ((km * ROAD_FACTOR) / AVERAGE_SPEED_KMH) * 60;
  // At least 1 minute until DELIVERED: a rider standing at the door still has to hand it over.
  return Math.max(1, Math.ceil(minutes));
}

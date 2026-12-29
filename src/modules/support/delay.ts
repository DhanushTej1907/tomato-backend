// Why is an order late? classifyDelay() is one pure function: it only looks at its input (no
// database, no clock, no AI), so every answer can be checked by hand against the rules below.
import { AVERAGE_SPEED_KMH, ROAD_FACTOR } from '../../lib/eta.js';
import type { OrderStatus } from '../orders/transitions.js';
import type { LocationStatus } from '../tracking/schemas.js';

export const DELAY_REASONS = [
  'PAYMENT_PENDING',
  'RESTAURANT_PREP_SLOW',
  'NO_RIDER_AVAILABLE',
  'OFFERS_TIMING_OUT',
  'RIDER_FAR_AWAY',
  'RIDER_STALLED',
  'NOT_LATE',
] as const;
export type DelayReason = (typeof DELAY_REASONS)[number];

/** An unpaid order is late after this many minutes. */
export const PAYMENT_LATE_MIN = 5;
/** A ready order without a rider is late after this many minutes. */
export const NO_RIDER_LATE_MIN = 2;
/** This many expired or declined offers lately means riders are there but do not take it. */
export const UNTAKEN_OFFERS = 2;
/** "Lately", for the line above. */
export const UNTAKEN_OFFERS_WINDOW_MIN = 5;
/** Farther than this from the restaurant is far. */
export const FAR_KM = 3;
/** Being far is normal at first (riders up to 8 km away get offers). After this it is not. */
export const FAR_AFTER_MIN = 5;
/** A rider may need this much longer than the estimate before we call the trip stalled. */
export const TRIP_GRACE_MIN = 10;

export interface DelayInput {
  status: OrderStatus;
  /** Minutes in the current stage: since placed, accepted, ready, assigned or picked up. */
  waitingMin: number;
  /** How long this restaurant normally needs. */
  avgPrepMin: number;
  /** Offers for this order that expired or were declined in the last UNTAKEN_OFFERS_WINDOW_MIN. */
  untakenOffers: number;
  /** The rider carrying the order, or null. */
  rider: { locationStatus: LocationStatus; kmToNextStop: number | null } | null;
  /** The longest normal trip in this stage: to the restaurant before pickup, then to the customer. */
  tripKm: number;
}

/** The reason an open order is late, NOT_LATE, or null for a finished order (nothing is waiting). */
export function classifyDelay(order: DelayInput): DelayReason | null {
  const { status, waitingMin, rider } = order;

  if (status === 'DELIVERED' || status === 'CANCELLED') return null;
  if (status === 'PLACED') return waitingMin >= PAYMENT_LATE_MIN ? 'PAYMENT_PENDING' : 'NOT_LATE';
  if (status === 'ACCEPTED') return waitingMin > order.avgPrepMin ? 'RESTAURANT_PREP_SLOW' : 'NOT_LATE';

  // READY, and nobody has taken it.
  if (!rider) {
    if (waitingMin < NO_RIDER_LATE_MIN) return 'NOT_LATE';
    return order.untakenOffers >= UNTAKEN_OFFERS ? 'OFFERS_TIMING_OUT' : 'NO_RIDER_AVAILABLE';
  }

  // A rider has it (READY or PICKED_UP).
  // UNAVAILABLE means our Redis is down. That is not the rider's fault, so it is not a reason here.
  if (rider.locationStatus === 'STALE' || rider.locationStatus === 'UNKNOWN') return 'RIDER_STALLED';
  const tripMin = ((order.tripKm * ROAD_FACTOR) / AVERAGE_SPEED_KMH) * 60;
  if (waitingMin > tripMin + TRIP_GRACE_MIN) return 'RIDER_STALLED';

  const far = rider.kmToNextStop !== null && rider.kmToNextStop > FAR_KM;
  if (status === 'READY' && far && waitingMin >= FAR_AFTER_MIN) return 'RIDER_FAR_AWAY';
  return 'NOT_LATE';
}

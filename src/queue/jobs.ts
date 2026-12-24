// The dispatch jobs: their names, what each carries, and their ids.
import { randomUUID } from 'node:crypto';

export const QUEUE_NAME = 'dispatch';

export const FIND_RIDER = 'find-rider';
export const OFFER_TIMEOUT = 'offer-timeout';

/** Look for a rider for one order. */
export interface FindRiderData {
  orderId: string;
  // A round is one pass over the riders: within a round each rider is asked at most once.
  round: number;
  // Which try within the round: it picks the search radius and the next retry delay.
  attempt: number;
}

/** Close an offer that was not answered in time. round/attempt are those of the search that made it. */
export interface OfferTimeoutData {
  offerId: string;
  orderId: string;
  round: number;
  attempt: number;
}

// Job ids. BullMQ silently ignores a job whose id was already used (CLAUDE.md, "BullMQ
// traps"), so every add gets a fresh random part. Duplicate work is stopped by the database
// and by searches.ts, not by the id. BullMQ forbids ':' in ids; a UUID has none.
export const findRiderJobId = (orderId: string) => `${FIND_RIDER}-${orderId}-${randomUUID()}`;
export const offerTimeoutJobId = (offerId: string) => `${OFFER_TIMEOUT}-${offerId}-${randomUUID()}`;

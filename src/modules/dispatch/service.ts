// What the worker does with each job. Every decision is logged once with the order id and a
// reason, so the logs tell the story of each order.
import { config } from '../../config.js';
import { addOfferTimeout } from '../../queue/queue.js';
import { FIND_RIDER, OFFER_TIMEOUT, type FindRiderData, type OfferTimeoutData } from '../../queue/jobs.js';
import { findNearby, ridersActive } from '../riders/location.js';
import { logDecision, logProblem } from './log.js';
import { createOffer, expireOffer, loadOrderForDispatch, pickCandidates } from './offers.js';
import { forgetSearch, isCurrentSearch, requestSearch } from './searches.js';

// The offer-timeout job runs this long after the offer's end, so it rarely arrives early.
const TIMEOUT_MARGIN_MS = 250;

/**
 * The search radius for a try. Round 1 widens with each attempt: 3, 5, then 8 km
 * (SEARCH_RADIUS_KM). Round 2 and later only start after round 1 has reached the widest
 * radius, so they always use it: the radius never shrinks again. Searching wider loses
 * nothing, because riders still come nearest first.
 */
export function radiusKmFor(round: number, attempt: number): number {
  const radii = config.SEARCH_RADIUS_KM;
  const widest = radii[radii.length - 1]!;
  if (round >= 2) return widest;
  return radii[Math.min(attempt, radii.length - 1)]!;
}

/** The worker's entry point: one job. */
export async function processJob(name: string, data: unknown, jobId: string): Promise<void> {
  if (name === FIND_RIDER) return runFindRider(data as FindRiderData, jobId);
  if (name === OFFER_TIMEOUT) return runOfferTimeout(data as OfferTimeoutData);
  logProblem({ name, jobId }, 'dispatch: unknown job name, ignored');
}

/** find-rider: offer the order to the best rider (batch, then free, then busy; nearest first), or schedule the next try. */
export async function runFindRider(data: FindRiderData, jobId: string): Promise<void> {
  const { orderId, round, attempt } = data;
  const base = { orderId, round, attempt };

  // A newer search for this order exists: let that one do the work.
  if (!isCurrentSearch(orderId, jobId)) return logDecision({ ...base, reason: 'SUPERSEDED' });

  const order = await loadOrderForDispatch(orderId);
  if (!order) {
    forgetSearch(orderId);
    return logDecision({ ...base, reason: 'ORDER_NOT_FOUND' });
  }
  if (order.status !== 'READY') {
    forgetSearch(orderId);
    return logDecision({ ...base, reason: 'ORDER_NOT_READY', status: order.status });
  }
  if (order.riderId) {
    forgetSearch(orderId);
    return logDecision({ ...base, reason: 'ORDER_ASSIGNED', riderId: order.riderId });
  }
  if (order.hasPendingOffer) return logDecision({ ...base, reason: 'ALREADY_OFFERED' });

  const radiusKm = radiusKmFor(round, attempt);
  const nearby = await findNearby(order.restaurant.lat, order.restaurant.lng, radiusKm);
  const candidates = await pickCandidates(orderId, order, round, nearby);

  for (const rider of candidates) {
    const result = await createOffer(orderId, rider.riderId, round);
    const fields = { ...base, riderId: rider.riderId, distanceKm: rider.distanceKm, group: rider.group, radiusKm };

    if (result.kind === 'OFFERED') {
      logDecision({ ...fields, reason: 'OFFERED', offerId: result.offerId });
      try {
        await addOfferTimeout(
          { offerId: result.offerId, orderId, round, attempt },
          config.OFFER_TTL_SECONDS * 1000 + TIMEOUT_MARGIN_MS,
        );
      } catch (error) {
        // The offer stands; the reconciler expires it 5 s after its end instead.
        logProblem({ orderId, offerId: result.offerId, reason: (error as Error).message }, 'dispatch: offer timeout not queued');
      }
      return;
    }
    if (result.kind === 'RIDER_BUSY') {
      // Rule 3: this rider got another order's offer a moment ago. Try the next one.
      logDecision({ ...fields, reason: 'RIDER_BUSY' });
      continue;
    }
    if (result.kind === 'ALREADY_OFFERED') return logDecision({ ...fields, reason: 'ALREADY_OFFERED' });
    forgetSearch(orderId);
    return logDecision({ ...fields, reason: 'ORDER_GONE' });
  }

  await scheduleRetry(data, nearby.length, radiusKm);
}

/** Nobody could take the order: try again later, wider, and in time in a new round. */
async function scheduleRetry(data: FindRiderData, ridersInRange: number, radiusKm: number): Promise<void> {
  const { orderId, round, attempt } = data;
  const base = { orderId, round, attempt, radiusKm, ridersInRange };

  // No rider has pinged for 75 s: every rider is offline, so retrying would only spend
  // Redis and Postgres commands. Park the order. The first ping wakes dispatch, and its
  // reconciler run queues this order again (runner.ts). Forgetting the search makes sure
  // that run does not skip it as "recently requested".
  if (!ridersActive(Date.now())) {
    forgetSearch(orderId);
    return logDecision({ ...base, reason: 'PARKED_RIDERS_IDLE' });
  }

  // DISPATCH_RETRY_SECONDS "5,10,20,30": attempts 0, 1, 2 wait 5, 10, 20 s and widen the
  // radius. From the last entry on, every retry waits 30 s and starts a new round, in
  // which riders asked before may be asked again. An order is never given up.
  const delays = config.DISPATCH_RETRY_SECONDS;
  const last = delays.length - 1;
  const delayMs = delays[Math.min(attempt, last)]! * 1000;
  const next = attempt < last ? { orderId, round, attempt: attempt + 1 } : { orderId, round: round + 1, attempt };

  logDecision({
    ...base,
    reason: attempt < last ? 'NO_RIDER_RETRY' : 'NO_RIDER_AVAILABLE',
    retryInMs: delayMs,
    nextRound: next.round,
  });
  // If Redis refuses, this throws and BullMQ retries the job; the reconciler is the last net.
  await requestSearch(next, delayMs);
}

/** offer-timeout: close the offer if its time is up, then look for the next rider. */
export async function runOfferTimeout(data: OfferTimeoutData): Promise<void> {
  const { offerId, orderId, round, attempt } = data;
  const result = await expireOffer(offerId);

  if (result.kind === 'NOT_DUE') {
    // The job ran before the database's clock says the offer ends. Come back then.
    logDecision({ orderId, offerId, reason: 'OFFER_NOT_DUE', remainingMs: Math.round(result.remainingMs) });
    await addOfferTimeout(data, result.remainingMs + TIMEOUT_MARGIN_MS);
    return;
  }
  if (result.kind === 'CLOSED') {
    // Accepted, declined or cancelled before its time: nothing to do.
    return logDecision({ orderId, offerId, reason: 'OFFER_ALREADY_CLOSED', status: result.status });
  }

  logDecision({ orderId, offerId, round, attempt, reason: 'OFFER_EXPIRED' });
  // Same round, so the rider who let it expire is skipped; same attempt, so the radius
  // stays as wide as it already was.
  await requestSearch({ orderId, round, attempt });
}

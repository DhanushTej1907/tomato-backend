// The safety net. Jobs live in Redis, and Redis can lose them (a flush, a failover, a crash
// between a commit and its enqueue). Postgres cannot, so the reconciler reads Postgres and
// queues a search for every order that needs one and has none.
import { logDecision, logProblem } from './log.js';
import { expireOverdueOffers, ordersNeedingSearch } from './offers.js';
import { pruneSearches, recentlyRequested, requestSearch } from './searches.js';

export interface ReconcileResult {
  expiredOffers: number;
  queued: number;
  skippedRecent: number;
  queueFailed: boolean;
}

export async function reconcileOnce(nowMs = Date.now()): Promise<ReconcileResult> {
  pruneSearches(nowMs);

  // 1. Offers whose timeout job never came. Their orders are searched again below, even if
  //    a search was requested recently: that search ended when it made this offer.
  const expiredOrderIds = new Set(await expireOverdueOffers());
  for (const orderId of expiredOrderIds) logDecision({ orderId, reason: 'OFFER_EXPIRED_BY_RECONCILER' });

  // 2. READY orders with no rider and no PENDING offer.
  const waiting = await ordersNeedingSearch();
  const result: ReconcileResult = { expiredOffers: expiredOrderIds.size, queued: 0, skippedRecent: 0, queueFailed: false };

  for (const { orderId, nextRound } of waiting) {
    // A search queued in the last 60 s is presumably still waiting for its retry. Queuing
    // another would start a second chain of retries for the same order.
    if (!expiredOrderIds.has(orderId) && recentlyRequested(orderId, nowMs)) {
      result.skippedRecent++;
      continue;
    }
    try {
      // A new round: riders asked in any earlier round may be asked again.
      await requestSearch({ orderId, round: nextRound, attempt: 0 }, 0, nowMs);
      result.queued++;
      logDecision({ orderId, round: nextRound, reason: 'QUEUED_BY_RECONCILER' });
    } catch (error) {
      // Redis is down: every other add would also wait 2 s and fail. Stop; the next run
      // (or the first ping after Redis returns) carries on from Postgres.
      logProblem({ orderId, reason: (error as Error).message }, 'reconciler: queue unavailable, will retry');
      result.queueFailed = true;
      break;
    }
  }
  return result;
}

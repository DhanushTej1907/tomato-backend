// Where the rest of the app hands work to dispatch. Kept tiny so callers do not depend
// on how dispatch works inside (queue, worker, BullMQ or not).
import { logProblem } from './log.js';
import { requestSearch } from './searches.js';

/**
 * Called once an order has become READY, AFTER that transaction committed (CLAUDE.md
 * rule 8): a job queued earlier could run before the commit and see the order not READY.
 *
 * It never throws and waits at most 2 s: the order is READY in Postgres whatever happens
 * here, so the HTTP request succeeds. If Redis is down, or the process crashes before this
 * line, the reconciler finds the order in Postgres and queues it later.
 */
export async function onOrderReady(orderId: string): Promise<void> {
  try {
    await requestSearch({ orderId, round: 1, attempt: 0 });
  } catch (error) {
    logProblem({ orderId, reason: (error as Error).message }, 'dispatch: could not queue the search; the reconciler will');
  }
}

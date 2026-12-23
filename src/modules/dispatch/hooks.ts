// Where the rest of the app hands work to dispatch. Kept tiny so callers do not depend
// on how dispatch works inside (queue, worker, BullMQ or not).

/**
 * Called once an order has become READY, AFTER that transaction committed (CLAUDE.md
 * rule 8): a job queued earlier could run before the commit and see the order not READY.
 *
 * Prompt 7A: enqueue the find-rider job here. Until then it does nothing.
 * If the process crashes between the commit and this call, the startup reconciler
 * (also Prompt 7A) finds READY orders with no rider and queues them.
 */
export async function onOrderReady(_orderId: string): Promise<void> {
  // Intentionally empty until Prompt 7A.
}

// What a correct payment does to an order. This is a changeable default (CLAUDE.md,
// "Changeable defaults" 1; BRIEF.md, U5): today the payment itself accepts the order.
//
// To make the restaurant accept instead, change three things together:
//   1. this function: only set payment_status = 'PAID', no transition;
//   2. TRANSITIONS in src/modules/orders/transitions.ts: PLACED -> ACCEPTED by 'restaurant';
//   3. changeOrderStatus in src/modules/orders/service.ts: 409 PAYMENT_PENDING while unpaid.
import { eq } from 'drizzle-orm';
import type { Tx } from '../../db/client.js';
import { orders } from '../../db/schema.js';
import { transitionOrder } from '../orders/transitions.js';

type OrderRow = typeof orders.$inferSelect;

/**
 * Marks a PLACED order paid and moves it to ACCEPTED, inside the caller's transaction.
 * Returns the updated order, or null if it was not PLACED any more.
 */
export async function applySuccessfulPayment(
  tx: Tx,
  orderId: string,
  paymentEventId: string,
): Promise<OrderRow | null> {
  // The one status-changing function (CLAUDE.md rule 7): guarded UPDATE + order_events row.
  const moved = await transitionOrder(tx, {
    orderId,
    from: 'PLACED',
    to: 'ACCEPTED',
    actor: { role: 'payment', id: null },
    meta: { payment_event_id: paymentEventId },
  });
  if (!moved) return null;

  // Same transaction, and transitionOrder already holds this row's lock, so the order is
  // never ACCEPTED without being PAID, or the other way round.
  const [paid] = await tx.update(orders).set({ paymentStatus: 'PAID' }).where(eq(orders.id, orderId)).returning();
  return paid!;
}

// Marks two orders of one rider as a batch (one route, one shared batch_id).
//
// This runs just AFTER an accept has committed, in a transaction of its own, so the accept and
// its guards stay as they are. A crash in between leaves two ordinary orders without a
// batch_id: still assigned once and still delivered, only not marked as one route.
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { orders, restaurants } from '../../db/schema.js';
import type { BatchFormed } from '../../events.js';
import { isDeliveredFirst } from '../../lib/eta.js';
import { logDecision, logProblem } from './log.js';
import { canBatch } from './scoring.js';

export type Batch = BatchFormed & { batchId: string };

/**
 * If the order the rider just accepted fits on one route with the only other order they carry,
 * gives both the same new batch_id. Returns null, and writes nothing, if not.
 *
 * The rules are checked again here, although dispatch already checked them for the offer: the
 * offer lasts 30 s, and the first order may have been picked up or cancelled meanwhile.
 */
export async function formBatch(riderId: string, acceptedOrderId: string): Promise<Batch | null> {
  return db.transaction(async (tx) => {
    // Locks the rider's open orders, so neither can be picked up or cancelled between this check
    // and the UPDATE below. This is the only transaction that locks two order rows. It always
    // takes them in id order and locks nothing after them, so it can wait but never deadlock.
    const open = await tx
      .select({
        orderId: orders.id,
        status: orders.status,
        assignedAt: orders.assignedAt,
        restaurant: { lat: restaurants.lat, lng: restaurants.lng },
        drop: { lat: orders.dropLat, lng: orders.dropLng },
      })
      .from(orders)
      .innerJoin(restaurants, eq(restaurants.id, orders.restaurantId))
      .where(and(eq(orders.riderId, riderId), inArray(orders.status, ['READY', 'PICKED_UP'])))
      .orderBy(asc(orders.id))
      .for('no key update', { of: orders });

    // A batch is exactly two orders, and one of them is the order just accepted.
    if (open.length !== 2 || !open.some((order) => order.orderId === acceptedOrderId)) return null;
    const [a, b] = open.map(({ assignedAt, ...order }) => ({ ...order, assignedAtMs: assignedAt?.getTime() ?? 0 }));
    const [first, second] = isDeliveredFirst(a!, b!) ? [a!, b!] : [b!, a!];
    if (!canBatch(first, second)) return null;

    // Always a new id. If the first order was in a batch before, its mate was cancelled, and this
    // is a new route.
    const batchId = randomUUID();
    await tx.update(orders).set({ batchId }).where(inArray(orders.id, [first.orderId, second.orderId]));
    return { batchId, first, second };
  });
}

/** formBatch for the accept: never throws, because the accept has already succeeded. */
export async function tryFormBatch(riderId: string, acceptedOrderId: string): Promise<Batch | null> {
  try {
    const batch = await formBatch(riderId, acceptedOrderId);
    if (batch) {
      logDecision({ orderId: acceptedOrderId, riderId, reason: 'BATCHED', batchId: batch.batchId, firstOrderId: batch.first.orderId });
    }
    return batch;
  } catch (error) {
    logProblem({ orderId: acceptedOrderId, riderId, reason: (error as Error).message }, 'dispatch: could not form a batch; the orders stay separate');
    return null;
  }
}

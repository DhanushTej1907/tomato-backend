// Which open orders are late, and why. It uses the same classifyDelay() as support, so ops
// and customers are always told the same reason.
import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { orders, restaurants } from '../../db/schema.js';
import { loadFacts } from '../support/facts.js';
import type { DelaysResponse } from './schemas.js';

// Keeps one request small, however many orders the database holds.
const MAX_CHECKED = 1_000;

export async function listDelays(limit: number): Promise<DelaysResponse> {
  const open = await db
    .select({ id: orders.id })
    .from(orders)
    .innerJoin(restaurants, eq(restaurants.id, orders.restaurantId))
    .where(
      and(
        // Demos belong to their visitors, and an abandoned one is not a delay.
        isNull(restaurants.demoSessionId),
        inArray(orders.status, ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP']),
        // Older open orders were abandoned, usually test data. They would fill the list for ever.
        gt(orders.createdAt, sql`now() - interval '24 hours'`),
      ),
    )
    .orderBy(desc(orders.createdAt))
    .limit(MAX_CHECKED);
  const facts = await loadFacts(open.map((order) => order.id));

  const byReason: DelaysResponse['by_reason'] = {
    PAYMENT_PENDING: 0,
    RESTAURANT_PREP_SLOW: 0,
    NO_RIDER_AVAILABLE: 0,
    OFFERS_TIMING_OUT: 0,
    RIDER_FAR_AWAY: 0,
    RIDER_STALLED: 0,
  };
  const late: DelaysResponse['orders'] = [];
  for (const order of facts) {
    if (order.delayReason === null || order.delayReason === 'NOT_LATE') continue;
    byReason[order.delayReason]++;
    late.push({
      order_id: order.orderId,
      status: order.status,
      delay_reason: order.delayReason,
      waiting_minutes: Math.floor(order.waitingMin),
      restaurant_id: order.restaurantId,
      rider_id: order.rider?.id ?? null,
    });
  }
  late.sort((a, b) => b.waiting_minutes - a.waiting_minutes);
  return { checked: facts.length, late: late.length, by_reason: byReason, orders: late.slice(0, limit) };
}

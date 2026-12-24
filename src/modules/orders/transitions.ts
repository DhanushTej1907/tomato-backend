// The order state machine: ONE table of allowed moves, and ONE function that makes a move.
//
// Every status change in the codebase goes through transitionOrder() (CLAUDE.md rule 7):
// the HTTP endpoint, the payment webhook (Prompt 4) and anything later. So the table below
// is the whole truth about what can happen to an order.
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { Tx } from '../../db/client.js';
import { orderEvents, orders, orderStatus } from '../../db/schema.js';
import type { Role } from '../auth/tokens.js';

export type OrderStatus = (typeof orderStatus.enumValues)[number];
export const ORDER_STATUSES = orderStatus.enumValues;

/** Who can make a move: a user role, or 'payment' for the webhook, which has no user. */
export type Actor = Role | 'payment';

export interface Transition {
  from: OrderStatus;
  to: OrderStatus;
  who: Actor[];
  condition: string; // in words, for people; shown in /docs
}

// "who" always means a party to THIS order: its own customer, its own restaurant, its
// assigned rider, or an admin. canViewOrder() checks that, before this table is consulted.
export const TRANSITIONS: Transition[] = [
  {
    from: 'PLACED',
    to: 'ACCEPTED',
    who: ['payment'],
    condition: 'payment succeeded and the amount equals the total (payment webhook only)',
  },
  {
    from: 'ACCEPTED',
    to: 'READY',
    who: ['restaurant'],
    condition: 'its own restaurant; dispatch starts after the commit',
  },
  {
    from: 'READY',
    to: 'PICKED_UP',
    who: ['rider'],
    condition: 'the assigned rider',
  },
  {
    from: 'PICKED_UP',
    to: 'DELIVERED',
    who: ['rider'],
    condition: 'the assigned rider; frees one unit of their capacity',
  },
  {
    from: 'PLACED',
    to: 'CANCELLED',
    who: ['customer', 'restaurant', 'admin'],
    condition: 'its customer, its restaurant, or an admin',
  },
  {
    from: 'ACCEPTED',
    to: 'CANCELLED',
    who: ['customer', 'restaurant', 'admin'],
    condition: 'its customer, its restaurant, or an admin; a paid order is marked for refund',
  },
  {
    from: 'READY',
    to: 'CANCELLED',
    who: ['restaurant', 'admin'],
    condition:
      'admin; or its restaurant while no rider is assigned (rider_id IS NULL). Cancels a pending offer and frees the assigned rider',
  },
];

export function findTransition(from: OrderStatus, to: OrderStatus): Transition | undefined {
  return TRANSITIONS.find((t) => t.from === from && t.to === to);
}

/** The table as Markdown, for the route's description in /docs. */
export function transitionsAsMarkdown(): string {
  const rows = TRANSITIONS.map((t) => `| ${t.from} | ${t.to} | ${t.who.join(', ')} | ${t.condition} |`);
  return ['| From | To | Who | Condition |', '|---|---|---|---|', ...rows].join('\n');
}

// The column that records when the order reached each status. PLACED is never a target:
// created_at records it.
const TIME_COLUMN = {
  ACCEPTED: 'acceptedAt',
  READY: 'readyAt',
  PICKED_UP: 'pickedUpAt',
  DELIVERED: 'deliveredAt',
  CANCELLED: 'cancelledAt',
} as const;

export interface TransitionArgs {
  orderId: string;
  from: OrderStatus;
  to: OrderStatus;
  actor: { role: Actor; id: string | null };
  meta?: Record<string, unknown>;
  /** Also require rider_id IS NULL, inside the same guarded UPDATE (a restaurant cancelling a READY order). */
  requireNoRider?: boolean;
}

type OrderRow = typeof orders.$inferSelect;

/**
 * Moves one order from `from` to `to` and records it. Returns the updated order, or null if
 * the order was not in `from` any more (someone else changed it first).
 *
 * It takes the caller's transaction instead of opening its own, so a caller can lock offers
 * before it and riders after it, all in one commit (lock order: order lock, offers, orders, riders).
 */
export async function transitionOrder(tx: Tx, args: TransitionArgs): Promise<OrderRow | null> {
  const { orderId, from, to, actor, meta = {}, requireNoRider = false } = args;
  if (to === 'PLACED' || !findTransition(from, to)) {
    // A bug in our own code, never a client mistake: the endpoint checks the table first.
    throw new Error(`transitionOrder: ${from} -> ${to} is not in TRANSITIONS`);
  }

  const set: PgUpdateSetSource<typeof orders> = {
    status: to,
    // The database clock, like every time we store (CLAUDE.md rule 6).
    [TIME_COLUMN[to]]: sql`now()`,
  };
  if (to === 'CANCELLED') {
    // Decided inside the same UPDATE, from the row as it is at that moment, so a payment
    // landing just before cannot be missed.
    set.paymentStatus = sql`CASE WHEN ${orders.paymentStatus} = 'PAID' THEN 'REFUND_PENDING'::payment_status ELSE ${orders.paymentStatus} END`;
  }

  // `AND status = from` is what makes parallel requests safe. Postgres lets one UPDATE
  // change the row; a second one waits for it, then re-checks its WHERE against the new
  // row, matches nothing, and changes nothing.
  const [updated] = await tx
    .update(orders)
    .set(set)
    // requireNoRider is checked here, in the same statement, not by an earlier read: an
    // accept committing a rider a moment before cannot slip in between check and change.
    .where(and(eq(orders.id, orderId), eq(orders.status, from), requireNoRider ? isNull(orders.riderId) : undefined))
    .returning();
  if (!updated) return null;

  // Same transaction: the event exists exactly when the change does.
  await tx.insert(orderEvents).values({
    orderId,
    fromStatus: from,
    toStatus: to,
    actorRole: actor.role,
    actorId: actor.id,
    meta,
  });
  return updated;
}

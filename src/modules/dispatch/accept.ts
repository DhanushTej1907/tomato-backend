// A rider accepting or declining an offer. This is where double assignment is prevented
// (ARCHITECTURE.md, "Preventing double assignment"; CLAUDE.md rules 1, 2, 3 and 6).
//
// Postgres decides, nothing else: no Redis, no in-memory lock. Each guard is a conditional
// UPDATE. When two requests update the same row, Postgres makes the second wait until the
// first commits, then re-checks the second one's WHERE against the new row. So the loser
// matches zero rows, and zero rows means: roll back and answer 409.
import { and, eq, isNull, sql } from 'drizzle-orm';
import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { getPgError, PG_CHECK_VIOLATION, PG_UNIQUE_VIOLATION } from '../../db/errors.js';
import { offers, orders, riders } from '../../db/schema.js';
import { announceOrder, events } from '../../events.js';
import { AppError } from '../../lib/errors.js';
import { tryFormBatch } from './batch.js';
import { ACCEPT_SEARCH_LIMIT, onOfferDeclined, searchWaitingOrders } from './hooks.js';
import { logDecision, logProblem } from './log.js';
import { forgetSearch } from './searches.js';

type OrderRow = typeof orders.$inferSelect;

/** Which guard matched zero rows. Thrown inside the transaction to roll it back. */
class Refused extends Error {
  constructor(
    readonly step: 'OFFER' | 'ORDER' | 'RIDER',
    readonly orderId: string | null = null,
  ) {
    super(`accept refused at ${step}`);
  }
}

export interface AcceptResult {
  offerId: string;
  order: OrderRow; // with rider_id set
}

/**
 * POST /api/riders/:id/offers/:offerId/accept. One transaction, three guarded UPDATEs, in
 * the order offers, orders, riders: the same lock order as every other transaction
 * (CLAUDE.md rule 2), so it can wait for a cancel but never deadlock with one.
 */
export async function acceptOffer(riderId: string, offerId: string): Promise<AcceptResult> {
  let order: OrderRow;
  let riderHasRoom: boolean;
  try {
    ({ order, riderHasRoom } = await db.transaction(async (tx) => {
      // 1. offers: the offer is this rider's, still PENDING, and inside its 30 s.
      //    `expires_at > now()` uses the database clock (rule 6), so a late accept fails
      //    even when the timeout job has not run yet. `status = 'PENDING'` makes parallel
      //    accepts of one offer take turns on this row: only the first finds it PENDING.
      const [offer] = await tx
        .update(offers)
        .set({ status: 'ACCEPTED', respondedAt: sql`now()` })
        .where(
          and(
            eq(offers.id, offerId),
            eq(offers.riderId, riderId),
            eq(offers.status, 'PENDING'),
            sql`${offers.expiresAt} > now()`,
          ),
        )
        .returning({ orderId: offers.orderId });
      if (!offer) throw new Refused('OFFER');

      // 2. orders: the order still needs a rider. Even if two offers for one order were
      //    PENDING at once (the unique index makes that impossible, but suppose a bug),
      //    only one accept can set rider_id while it is NULL.
      const [assigned] = await tx
        .update(orders)
        .set({ riderId, assignedAt: sql`now()` })
        .where(and(eq(orders.id, offer.orderId), eq(orders.status, 'READY'), isNull(orders.riderId)))
        .returning();
      if (!assigned) throw new Refused('ORDER', offer.orderId);

      // 3. riders: the rider has room. A rider holding several offers at once (again,
      //    only possible through a bug) still never goes over capacity.
      const [rider] = await tx
        .update(riders)
        .set({ activeLoad: sql`${riders.activeLoad} + 1` })
        .where(and(eq(riders.id, riderId), sql`${riders.activeLoad} < ${riders.capacity}`))
        .returning({ activeLoad: riders.activeLoad, capacity: riders.capacity });
      if (!rider) throw new Refused('RIDER', offer.orderId);

      return { order: assigned, riderHasRoom: rider.activeLoad < rider.capacity };
    }));
  } catch (error) {
    // The transaction has rolled back by now, so nothing above happened.
    if (error instanceof Refused) throw await explainRefusal(error, riderId, offerId);
    // The unique indexes and the CHECK are the backstop (rule 3): a refusal from them is
    // a 409, never a 500.
    const pg = getPgError(error);
    if (pg?.code === PG_UNIQUE_VIOLATION && pg.constraint === 'offers_one_accepted_per_order') {
      throw orderAlreadyAssigned();
    }
    if (pg?.code === PG_CHECK_VIOLATION && pg.constraint === 'riders_load_check') {
      throw riderAtCapacity();
    }
    throw error;
  }

  logDecision({ orderId: order.id, riderId, offerId, reason: 'OFFER_ACCEPTED' });
  // After the commit: if this order and the rider's other one fit on one route, mark them as a
  // batch. Announced before the order itself, so its first ETA already counts the first drop.
  const batch = await tryFormBatch(riderId, order.id);
  if (batch) {
    order = { ...order, batchId: batch.batchId };
    events.emit('batchFormed', { first: batch.first, second: batch.second });
  }
  // After the commit: watchers of this order now see the rider and an ETA.
  announceOrder(order);
  // After the commit, memory only: the order needs no more searching.
  forgetSearch(order.id);
  // While this rider held a PENDING offer, every search skipped them. If they still have
  // room, look again now for waiting orders near them instead of leaving those until their next
  // retry (up to 30 s). Not awaited: the accept has already succeeded and answers at once.
  if (riderHasRoom) {
    void searchWaitingOrders(riderId, ACCEPT_SEARCH_LIMIT).catch((error: Error) =>
      logProblem({ reason: error.message }, 'dispatch: search after accept failed'),
    );
  }
  return { offerId, order };
}

export interface DeclineResult {
  offerId: string;
  orderId: string;
}

/**
 * POST /api/riders/:id/offers/:offerId/decline. Closes the offer with one guarded UPDATE
 * (only offers is locked), then searches for the next rider at once.
 */
export async function declineOffer(riderId: string, offerId: string): Promise<DeclineResult> {
  const [declined] = await db
    .update(offers)
    .set({ status: 'DECLINED', respondedAt: sql`now()` })
    // The same guards as the accept's step 1: an offer past its time belongs to the
    // timeout job, which expires it and searches again itself.
    .where(
      and(
        eq(offers.id, offerId),
        eq(offers.riderId, riderId),
        eq(offers.status, 'PENDING'),
        sql`${offers.expiresAt} > now()`,
      ),
    )
    .returning({ orderId: offers.orderId, round: offers.round });
  if (!declined) throw await explainRefusal(new Refused('OFFER'), riderId, offerId);

  logDecision({ orderId: declined.orderId, riderId, offerId, reason: 'OFFER_DECLINED' });
  // After the commit. Never throws; if Redis is down the reconciler finds the order (READY,
  // no rider, no PENDING offer) and searches for it.
  await onOfferDeclined(declined.orderId, declined.round);
  return { offerId, orderId: declined.orderId };
}

const orderAlreadyAssigned = () =>
  new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Another rider already has this order');
const riderAtCapacity = () =>
  new AppError(409, 'RIDER_AT_CAPACITY', 'You are carrying as many orders as you can; deliver one first');

/**
 * A guard matched zero rows and the transaction rolled back. Reads the rows as they are now
 * to tell the rider why, with a clear code. It only explains: it changes nothing, so a
 * slightly stale read can at worst pick a less precise message, never a wrong outcome.
 */
async function explainRefusal(refused: Refused, riderId: string, offerId: string): Promise<AppError> {
  if (refused.step === 'RIDER') return riderAtCapacity();

  if (refused.step === 'ORDER') {
    const [order] = await db
      .select({ status: orders.status, riderId: orders.riderId })
      .from(orders)
      .where(eq(orders.id, refused.orderId!));
    if (order?.riderId) return orderAlreadyAssigned();
    if (order?.status === 'CANCELLED') return new AppError(409, 'ORDER_CANCELLED', 'This order was cancelled');
    return new AppError(409, 'ORDER_NOT_READY', 'This order is not waiting for a rider', {
      order_status: order?.status ?? null,
    });
  }

  const [offer] = await db
    .select({
      riderId: offers.riderId,
      status: offers.status,
      pastDeadline: sql<boolean>`${offers.expiresAt} <= now()`,
    })
    .from(offers)
    .where(eq(offers.id, offerId));
  if (!offer) return new AppError(404, 'OFFER_NOT_FOUND', 'No offer with this id');
  if (offer.riderId !== riderId) return new AppError(403, 'FORBIDDEN', 'Not yours: this offer was made to another rider');

  switch (offer.status) {
    case 'ACCEPTED':
      return new AppError(409, 'OFFER_ALREADY_ACCEPTED', 'You have already accepted this offer');
    case 'DECLINED':
      return new AppError(409, 'OFFER_DECLINED', 'You have already declined this offer');
    case 'CANCELLED':
      return new AppError(409, 'OFFER_CANCELLED', 'This offer was withdrawn because the order was cancelled');
    case 'EXPIRED':
      return offerExpired();
    case 'PENDING':
      // Still PENDING but past its time: the timeout job has not run yet. The database
      // clock already says it is over.
      if (offer.pastDeadline) return offerExpired();
  }
  // Not reachable by the rules above; answer safely rather than guess.
  return new AppError(409, 'OFFER_NOT_AVAILABLE', 'This offer can no longer be answered');
}

const offerExpired = () =>
  new AppError(409, 'OFFER_EXPIRED', `This offer has expired (offers last ${config.OFFER_TTL_SECONDS} seconds)`);

// Receiving a payment event: check the signature, parse, then record and apply it once.
import { and, eq } from 'drizzle-orm';
import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { orders, paymentEvents } from '../../db/schema.js';
import { announceOrder } from '../../events.js';
import { AppError } from '../../lib/errors.js';
import { applySuccessfulPayment } from './policy.js';
import { webhookBodySchema, type WebhookBody, type WebhookResponse } from './schemas.js';
import { verifySignature } from './signature.js';

/**
 * Everything that happens to a payment event, from its raw bytes on. Two callers: the webhook
 * route, and the website's demo payment (src/modules/demo), which signs an event on the server
 * and hands it in here. So a demo payment passes exactly the same checks as a real one.
 */
export async function receiveWebhook(header: string | undefined, rawBody: Buffer): Promise<WebhookResponse> {
  // 1. Verify first. Nothing below runs on bytes we have not authenticated.
  verifySignature({
    header,
    rawBody,
    secret: config.PAYMENT_WEBHOOK_SECRET,
    nowSeconds: Math.floor(Date.now() / 1000),
  });

  // 2. Only now parse.
  let json: unknown;
  try {
    json = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, 'BAD_REQUEST', 'Body is not valid JSON');
  }
  const parsed = webhookBodySchema.safeParse(json);
  if (!parsed.success) {
    // Same details shape as the global error handler's VALIDATION_ERROR.
    const details = parsed.error.issues.map((issue) => ({
      path: ['body', ...issue.path.map(String)].join('.'),
      message: issue.message,
    }));
    throw new AppError(400, 'VALIDATION_ERROR', 'Request validation failed', details);
  }

  // 3. Record and apply, once per event id.
  return handlePaymentEvent(parsed.data);
}

/**
 * Records the event and applies it, all in one transaction. Each event id has effect once:
 * a repeat returns duplicate: true and changes nothing.
 */
export async function handlePaymentEvent(event: WebhookBody): Promise<WebhookResponse> {
  // Rupees to integer paise; Math.round because 19.99 * 100 is 1998.9999999999998.
  const amountPaise = Math.round(event.data.amount * 100);
  const orderId = event.data.order_id;

  // The transaction returns the answer and, if the payment accepted the order, the order,
  // so the change is announced only after the commit (CLAUDE.md rule 8).
  type Outcome = { response: WebhookResponse; accepted: typeof orders.$inferSelect | null };
  const { response, accepted } = await db.transaction(async (tx): Promise<Outcome> => {
    // Race-free replay protection, the same idea as idempotent order creation. The event id
    // is the primary key, so only one insert can succeed. If 10 copies arrive at once, the
    // others wait for the first to commit, then insert nothing and get no row back.
    // Inserted first, so every verified event is recorded whatever happens next.
    const [recorded] = await tx
      .insert(paymentEvents)
      .values({ id: event.id, type: event.type, orderId, amountPaise, raw: event })
      .onConflictDoNothing({ target: paymentEvents.id })
      .returning({ id: paymentEvents.id });
    if (!recorded) {
      return { response: { received: true, duplicate: true, result: null, order_status: null }, accepted: null };
    }

    const answer = (result: WebhookResponse['result'], orderStatus: WebhookResponse['order_status']): Outcome => ({
      response: { received: true, duplicate: false, result, order_status: orderStatus },
      accepted: null,
    });

    if (event.type !== 'payment.succeeded') return answer('IGNORED_TYPE', null);

    // FOR UPDATE locks the order row until we commit, so a cancel cannot slip in between
    // the checks below and our UPDATE. We lock only orders, so the lock order
    // offers, orders, riders (CLAUDE.md rule 2) is kept.
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
    if (!order) return answer('ORDER_NOT_FOUND', null);

    // A short or wrong payment never accepts the order. The event above keeps the record.
    if (amountPaise !== order.totalPaise) return answer('AMOUNT_MISMATCH', order.status);

    if (order.status === 'PLACED') {
      const accepted = await applySuccessfulPayment(tx, orderId, event.id);
      // Cannot be null: we hold the row lock and saw PLACED. Report honestly if it ever is.
      return accepted
        ? { ...answer('ORDER_ACCEPTED', accepted.status), accepted }
        : answer('ORDER_NOT_PLACED', order.status);
    }

    if (order.status === 'CANCELLED') {
      // The customer paid for an order they will not get: mark it for a (mock) refund.
      // Only from PENDING, so a second payment for an order already paid or already
      // marked for refund changes nothing.
      const [refund] = await tx
        .update(orders)
        .set({ paymentStatus: 'REFUND_PENDING' })
        .where(and(eq(orders.id, orderId), eq(orders.paymentStatus, 'PENDING')))
        .returning({ id: orders.id });
      if (refund) return answer('ORDER_CANCELLED_REFUND_PENDING', order.status);
    }

    // Already accepted or later (for example, a second payment): record it, change nothing.
    return answer('ORDER_NOT_PLACED', order.status);
  });

  if (accepted) announceOrder(accepted);
  return response;
}

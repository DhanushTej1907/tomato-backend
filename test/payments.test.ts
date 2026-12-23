import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { closeDb, db, pool } from '../src/db/client.js';
import { orderEvents, orders, paymentEvents } from '../src/db/schema.js';
import { signPayload, verifySignature } from '../src/modules/payments/signature.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { insertOrder, insertRestaurant, insertUser } from './support/factories.js';
import { testEnv } from './support/test-env.js';

// The made-up secret the app reads in tests (test/support/test-env.ts).
const SECRET = testEnv.PAYMENT_WEBHOOK_SECRET;

let app: App;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await closeDb();
});

beforeEach(async () => {
  await resetDb();
});

const nowSeconds = () => Math.floor(Date.now() / 1000);

// insertOrder's default total is 12000 paise, which is Rs 120.
const ORDER_TOTAL_RUPEES = 120;

function paymentEvent(orderId: string, overrides: { id?: string; type?: string; amount?: number } = {}) {
  return {
    id: overrides.id ?? `evt_${randomUUID()}`,
    type: overrides.type ?? 'payment.succeeded',
    data: { order_id: orderId, amount: overrides.amount ?? ORDER_TOTAL_RUPEES },
  };
}

interface SendOptions {
  secret?: string;
  t?: number;
  header?: string | null; // a fixed header value; null sends none
  rawOverride?: string; // send these bytes instead of the signed ones
}

/** Signs the body like the provider does and sends it. */
function sendWebhook(body: object | string, options: SendOptions = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const signature = signPayload(options.secret ?? SECRET, raw, options.t ?? nowSeconds());
  const header = options.header === undefined ? signature : options.header;
  return app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: { 'content-type': 'application/json', ...(header === null ? {} : { 'x-signature': header }) },
    payload: options.rawOverride ?? raw,
  });
}

const readOrder = async (id: string) => (await db.select().from(orders).where(eq(orders.id, id)))[0]!;
const readEvents = (id: string) => db.select().from(orderEvents).where(eq(orderEvents.orderId, id));
const readPayments = () => db.select().from(paymentEvents);

function expectInvalidSignature(res: Awaited<ReturnType<typeof sendWebhook>>, reason: string) {
  expect(res.statusCode, res.body).toBe(400);
  expect(res.json().error).toMatchObject({ code: 'INVALID_SIGNATURE', details: { reason } });
}

/** Asserts the webhook changed nothing at all: no payment row, order untouched. */
async function expectNothingChanged(orderId: string) {
  expect(await readPayments()).toHaveLength(0);
  const order = await readOrder(orderId);
  expect(order.status).toBe('PLACED');
  expect(order.paymentStatus).toBe('PENDING');
  expect(await readEvents(orderId)).toHaveLength(0);
}

describe('verifySignature()', () => {
  const body = Buffer.from('{"hello":"world"}');
  const now = 1_766_484_900;
  const check = (header: string | undefined, at = now) => () =>
    verifySignature({ header, rawBody: body, secret: SECRET, nowSeconds: at });
  const reasonOf = (fn: () => void) => {
    try {
      fn();
      return 'passed';
    } catch (error) {
      return ((error as { details?: { reason?: string } }).details ?? {}).reason;
    }
  };

  it('accepts its own signature, and accepts it up to exactly 300 s either way', () => {
    expect(reasonOf(check(signPayload(SECRET, body, now)))).toBe('passed');
    expect(reasonOf(check(signPayload(SECRET, body, now - 300)))).toBe('passed');
    expect(reasonOf(check(signPayload(SECRET, body, now + 300)))).toBe('passed');
  });

  it('refuses 301 s in the past or in the future', () => {
    expect(reasonOf(check(signPayload(SECRET, body, now - 301)))).toBe('timestamp_out_of_range');
    expect(reasonOf(check(signPayload(SECRET, body, now + 301)))).toBe('timestamp_out_of_range');
  });

  it('gives a reason for each failure', () => {
    expect(reasonOf(check(undefined))).toBe('missing');
    expect(reasonOf(check('   '))).toBe('missing');
    expect(reasonOf(check('nonsense'))).toBe('malformed');
    expect(reasonOf(check(signPayload('another-secret', body, now)))).toBe('mismatch');
  });

  it('accepts the header when any one of several v1 values matches', () => {
    const good = signPayload(SECRET, body, now);
    const wrongHex = 'ab'.repeat(32);
    expect(reasonOf(check(`t=${now},v1=${wrongHex},${good.split(',')[1]}`))).toBe('passed');
  });
});

describe('POST /api/payments/webhook: signature', () => {
  it('a valid event accepts the order, marks it paid, and records both events', async () => {
    const order = await insertOrder();
    const event = paymentEvent(order.id);

    const res = await sendWebhook(event);

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ received: true, duplicate: false, result: 'ORDER_ACCEPTED', order_status: 'ACCEPTED' });
    const row = await readOrder(order.id);
    expect(row.status).toBe('ACCEPTED');
    expect(row.paymentStatus).toBe('PAID');
    expect(row.acceptedAt).toBeInstanceOf(Date);
    const payments = await readPayments();
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ id: event.id, type: 'payment.succeeded', orderId: order.id, amountPaise: 12000 });
    const events = await readEvents(order.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      fromStatus: 'PLACED',
      toStatus: 'ACCEPTED',
      actorRole: 'payment',
      actorId: null,
      meta: { payment_event_id: event.id },
    });
  });

  it('a changed body fails: the signature covers the exact bytes', async () => {
    const order = await insertOrder();
    const signed = JSON.stringify(paymentEvent(order.id, { amount: 1 }));
    // Signed for Rs 1, then edited to the full total so the order would be accepted.
    const tampered = signed.replace('"amount":1', `"amount":${ORDER_TOTAL_RUPEES}`);
    expect(tampered).not.toBe(signed);

    const res = await sendWebhook(signed, { rawOverride: tampered });

    expectInvalidSignature(res, 'mismatch');
    await expectNothingChanged(order.id);
  });

  it('even a change in spacing fails', async () => {
    const order = await insertOrder();
    const signed = JSON.stringify(paymentEvent(order.id));

    const res = await sendWebhook(signed, { rawOverride: JSON.stringify(JSON.parse(signed), null, 2) });

    expectInvalidSignature(res, 'mismatch');
    await expectNothingChanged(order.id);
  });

  it('a wrong secret fails', async () => {
    const order = await insertOrder();

    const res = await sendWebhook(paymentEvent(order.id), { secret: 'whsec_attacker_guess' });

    expectInvalidSignature(res, 'mismatch');
    await expectNothingChanged(order.id);
  });

  it('a missing header fails', async () => {
    const order = await insertOrder();

    const res = await sendWebhook(paymentEvent(order.id), { header: null });

    expectInvalidSignature(res, 'missing');
    await expectNothingChanged(order.id);
  });

  it('malformed headers fail', async () => {
    const order = await insertOrder();
    const event = paymentEvent(order.id);
    const t = nowSeconds();
    const goodHex = signPayload(SECRET, JSON.stringify(event), t).split('v1=')[1]!;
    const malformed = [
      'garbage',
      `t=abc,v1=${goodHex}`, // t not a number
      `t=${t}`, // no v1
      `v1=${goodHex}`, // no t
      `t=${t},v1=${goodHex.slice(0, 40)}`, // v1 too short
      `t=${t},v1=${'z'.repeat(64)}`, // v1 not hex
      `t=${t};v1=${goodHex}`, // wrong separator
    ];

    for (const header of malformed) {
      const res = await sendWebhook(event, { header });
      expect(res.statusCode, header).toBe(400);
      expect(res.json().error.details.reason, header).toBe('malformed');
    }
    await expectNothingChanged(order.id);
  });

  it('a timestamp 301 s old fails, even with a correct signature', async () => {
    const order = await insertOrder();

    const res = await sendWebhook(paymentEvent(order.id), { t: nowSeconds() - 301 });

    expectInvalidSignature(res, 'timestamp_out_of_range');
    await expectNothingChanged(order.id);
  });

  it('a valid signature over bad JSON gives 400 BAD_REQUEST', async () => {
    const res = await sendWebhook('{"id": "evt_1", ');

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('BAD_REQUEST');
    expect(await readPayments()).toHaveLength(0);
  });

  it('a valid signature over a body without data.order_id gives 400 VALIDATION_ERROR', async () => {
    const res = await sendWebhook({ id: 'evt_1', type: 'payment.succeeded', data: { amount: 120 } });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(res.json().error.details[0].path).toBe('body.data.order_id');
    expect(await readPayments()).toHaveLength(0);
  });
});

describe('POST /api/payments/webhook: replays', () => {
  it('the same event id twice: the second is a duplicate and changes nothing', async () => {
    const order = await insertOrder();
    const event = paymentEvent(order.id);

    const first = await sendWebhook(event);
    const second = await sendWebhook(event);

    expect(first.json().duplicate).toBe(false);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ received: true, duplicate: true, result: null, order_status: null });
    expect(await readPayments()).toHaveLength(1);
    expect(await readEvents(order.id)).toHaveLength(1);
  });

  describe('in parallel', () => {
    // Open the pool's connections first, so the 10 requests really run at the same time
    // (see test/order-status.test.ts).
    beforeAll(async () => {
      await Promise.all(Array.from({ length: 10 }, () => pool.query('SELECT 1')));
    });

    it('10 parallel copies of one event apply once', async () => {
      const order = await insertOrder();
      const event = paymentEvent(order.id);

      const responses = await Promise.all(Array.from({ length: 10 }, () => sendWebhook(event)));

      expect(responses.map((r) => r.statusCode)).toEqual(Array(10).fill(200));
      const firsts = responses.filter((r) => r.json().duplicate === false);
      expect(firsts).toHaveLength(1);
      expect(firsts[0]!.json().result).toBe('ORDER_ACCEPTED');
      expect(await readPayments()).toHaveLength(1);
      expect(await readEvents(order.id)).toHaveLength(1);
      expect((await readOrder(order.id)).status).toBe('ACCEPTED');
    });
  });
});

describe('POST /api/payments/webhook: what a verified event does', () => {
  it('a wrong amount is recorded but does not accept the order', async () => {
    const order = await insertOrder();
    const event = paymentEvent(order.id, { amount: ORDER_TOTAL_RUPEES - 1 });

    const res = await sendWebhook(event);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ duplicate: false, result: 'AMOUNT_MISMATCH', order_status: 'PLACED' });
    const row = await readOrder(order.id);
    expect(row.status).toBe('PLACED');
    expect(row.paymentStatus).toBe('PENDING');
    const payments = await readPayments();
    expect(payments).toHaveLength(1);
    expect(payments[0]!.amountPaise).toBe(11900);
    expect(await readEvents(order.id)).toHaveLength(0);
  });

  it('an unknown order is recorded with its order id, and answers ORDER_NOT_FOUND', async () => {
    const unknownId = randomUUID();

    const res = await sendWebhook(paymentEvent(unknownId));

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ duplicate: false, result: 'ORDER_NOT_FOUND', order_status: null });
    const payments = await readPayments();
    expect(payments).toHaveLength(1);
    expect(payments[0]!.orderId).toBe(unknownId);
  });

  it('a second, different payment for an accepted order changes nothing', async () => {
    const order = await insertOrder();
    await sendWebhook(paymentEvent(order.id));

    const res = await sendWebhook(paymentEvent(order.id));

    expect(res.json()).toMatchObject({ duplicate: false, result: 'ORDER_NOT_PLACED', order_status: 'ACCEPTED' });
    expect(await readPayments()).toHaveLength(2);
    expect(await readEvents(order.id)).toHaveLength(1);
    expect((await readOrder(order.id)).paymentStatus).toBe('PAID');
  });

  it('a payment for a cancelled order marks it for refund and keeps it CANCELLED', async () => {
    const order = await insertOrder({ status: 'CANCELLED' });

    const res = await sendWebhook(paymentEvent(order.id));

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      duplicate: false,
      result: 'ORDER_CANCELLED_REFUND_PENDING',
      order_status: 'CANCELLED',
    });
    const row = await readOrder(order.id);
    expect(row.status).toBe('CANCELLED');
    expect(row.paymentStatus).toBe('REFUND_PENDING');
    expect(await readEvents(order.id)).toHaveLength(0);

    // A second payment for it does not change anything more.
    const again = await sendWebhook(paymentEvent(order.id));
    expect(again.json().result).toBe('ORDER_NOT_PLACED');
  });

  it('a wrong amount for a cancelled order does not mark it for refund', async () => {
    const order = await insertOrder({ status: 'CANCELLED' });

    const res = await sendWebhook(paymentEvent(order.id, { amount: 1 }));

    expect(res.json().result).toBe('AMOUNT_MISMATCH');
    expect((await readOrder(order.id)).paymentStatus).toBe('PENDING');
  });

  it('a type other than payment.succeeded is recorded and ignored', async () => {
    const order = await insertOrder();

    const res = await sendWebhook(paymentEvent(order.id, { type: 'payment.failed' }));

    expect(res.json()).toMatchObject({ duplicate: false, result: 'IGNORED_TYPE' });
    expect(await readPayments()).toHaveLength(1);
    expect((await readOrder(order.id)).status).toBe('PLACED');
  });
});

describe('the restaurant and the payment', () => {
  it('a restaurant cannot accept before payment (409 PAYMENT_PENDING); after it, asking is 200 and changes nothing', async () => {
    const restaurant = await insertRestaurant();
    const order = await insertOrder({ restaurantId: restaurant.id });
    const token = tokenFor(
      app,
      { id: restaurant.ownerUserId, role: 'restaurant', readOnly: false },
      { restaurantId: restaurant.id },
    );
    const accept = () =>
      app.inject({
        method: 'POST',
        url: `/api/orders/${order.id}/status`,
        headers: bearer(token),
        payload: { status: 'ACCEPTED' },
      });

    const before = await accept();
    expect(before.statusCode).toBe(409);
    expect(before.json().error.code).toBe('PAYMENT_PENDING');

    await sendWebhook(paymentEvent(order.id));

    const after = await accept();
    expect(after.statusCode).toBe(200);
    expect(after.json().status).toBe('ACCEPTED');
    // Only the payment's event: the restaurant's request wrote nothing.
    const events = await readEvents(order.id);
    expect(events).toHaveLength(1);
    expect(events[0]!.actorRole).toBe('payment');
  });
});

describe('raw body is for the webhook only', () => {
  it('POST /api/orders still parses JSON', async () => {
    const customer = await insertUser({ role: 'customer' });
    const restaurant = await insertRestaurant();

    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { ...bearer(tokenFor(app, customer)), 'idempotency-key': randomUUID() },
      payload: { restaurant_id: restaurant.id },
    });

    expect(res.statusCode, res.body).toBe(201);
  });

  it('/docs lists the webhook with an example body', async () => {
    const spec = (await app.inject({ method: 'GET', url: '/docs/json' })).json();
    const route = spec.paths['/api/payments/webhook'].post;

    expect(route.summary).toMatch(/webhook/i);
    expect(route.requestBody.content['application/json'].example).toMatchObject({ type: 'payment.succeeded' });
    expect(route.parameters.some((p: { name: string }) => p.name === 'x-signature')).toBe(true);
  });
});

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { closeDb, db } from '../src/db/client.js';
import { orderEvents, orders } from '../src/db/schema.js';
import { haversineKm } from '../src/lib/geo.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { insertOrder, insertRestaurant, insertRider, insertUser } from './support/factories.js';

let app: App;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await closeDb();
});

beforeEach(resetDb);

async function newCustomer() {
  const user = await insertUser({ role: 'customer' });
  return { user, token: tokenFor(app, user) };
}

function postOrder(token: string | null, payload: object, idempotencyKey: string | null = randomUUID()) {
  const headers: Record<string, string> = {};
  if (token) Object.assign(headers, bearer(token));
  if (idempotencyKey !== null) headers['idempotency-key'] = idempotencyKey;
  return app.inject({ method: 'POST', url: '/api/orders', headers, payload });
}

const getOrder = (token: string, id: string) =>
  app.inject({ method: 'GET', url: `/api/orders/${id}`, headers: bearer(token) });

describe('POST /api/orders', () => {
  it('creates an order with a total computed by the server, in rupees', async () => {
    const restaurant = await insertRestaurant();
    const { user, token } = await newCustomer();

    const res = await postOrder(token, {
      restaurant_id: restaurant.id,
      items: [
        { name: 'Masala Dosa', qty: 2, price: 120.5 },
        { name: 'Filter Coffee', qty: 1, price: 99 },
      ],
      drop: { lat: 12.98, lng: 77.61 },
      total: 1, // a client cannot set its own price
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({
      status: 'PLACED',
      total: 340,
      customer_id: user.id,
      restaurant_id: restaurant.id,
      rider_id: null,
      payment_status: 'PENDING',
      drop: { lat: 12.98, lng: 77.61 },
      items: [
        { name: 'Masala Dosa', qty: 2, price: 120.5 },
        { name: 'Filter Coffee', qty: 1, price: 99 },
      ],
    });
    expect(res.headers['idempotent-replayed']).toBeUndefined();

    const [row] = await db.select().from(orders).where(eq(orders.id, body.id));
    expect(row!.totalPaise).toBe(34000);
    const events = await db.select().from(orderEvents).where(eq(orderEvents.orderId, body.id));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ fromStatus: null, toStatus: 'PLACED', actorRole: 'customer', actorId: user.id });
  });

  it('fills in defaults when only the restaurant is given, and accepts restaurantId', async () => {
    const restaurant = await insertRestaurant({ lat: 12.97, lng: 77.59 });
    const { token } = await newCustomer();

    for (const payload of [{ restaurant_id: restaurant.id }, { restaurantId: restaurant.id }]) {
      const res = await postOrder(token, payload);

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.restaurant_id).toBe(restaurant.id);
      expect(body.items).toEqual([{ name: 'Item', qty: 1, price: 100 }]);
      expect(body.total).toBe(100);
      expect(haversineKm(restaurant, body.drop)).toBeLessThanOrEqual(3.001);
    }
  });

  it('defaults qty, price and name inside an item', async () => {
    const restaurant = await insertRestaurant();
    const { token } = await newCustomer();

    const res = await postOrder(token, { restaurant_id: restaurant.id, items: [{ name: 'Idli' }, { qty: 3 }] });

    expect(res.statusCode).toBe(201);
    expect(res.json().items).toEqual([
      { name: 'Idli', qty: 1, price: 100 },
      { name: 'Item', qty: 3, price: 100 },
    ]);
    expect(res.json().total).toBe(400);
  });

  it('creates exactly one order from 20 parallel requests with the same key', async () => {
    const restaurant = await insertRestaurant();
    const { user, token } = await newCustomer();
    const key = randomUUID();
    const payload = { restaurant_id: restaurant.id, items: [{ name: 'Thali', qty: 1, price: 250 }] };

    const responses = await Promise.all(Array.from({ length: 20 }, () => postOrder(token, payload, key)));

    expect(responses.map((r) => r.statusCode)).toEqual(Array(20).fill(201));
    const ids = new Set(responses.map((r) => r.json().id));
    expect(ids.size).toBe(1);
    // Exactly one first answer; the other 19 are replays.
    expect(responses.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(19);

    const rows = await db.select().from(orders).where(eq(orders.customerId, user.id));
    expect(rows).toHaveLength(1);
    const events = await db.select().from(orderEvents).where(eq(orderEvents.orderId, rows[0]!.id));
    expect(events).toHaveLength(1);
  });

  it('returns the original order for a retry, even with extra unknown fields or the alias', async () => {
    const restaurant = await insertRestaurant();
    const { token } = await newCustomer();
    const key = randomUUID();
    const items = [{ name: 'Vada', qty: 2, price: 30 }];

    const first = await postOrder(token, { restaurant_id: restaurant.id, items }, key);
    const extraField = await postOrder(token, { restaurant_id: restaurant.id, items, note: 'ring twice' }, key);
    const alias = await postOrder(token, { restaurantId: restaurant.id, items }, key);

    for (const res of [extraField, alias]) {
      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual(first.json());
      expect(res.headers['idempotent-replayed']).toBe('true');
    }
  });

  it('replays an order sent without a drop point with the same drop point', async () => {
    const restaurant = await insertRestaurant();
    const { token } = await newCustomer();
    const key = randomUUID();

    const first = await postOrder(token, { restaurant_id: restaurant.id }, key);
    const again = await postOrder(token, { restaurant_id: restaurant.id }, key);

    expect(again.statusCode).toBe(201);
    expect(again.json().drop).toEqual(first.json().drop);
  });

  it('refuses the same key with a different body with 422, and changes nothing', async () => {
    const restaurant = await insertRestaurant();
    const { user, token } = await newCustomer();
    const key = randomUUID();

    const first = await postOrder(token, { restaurant_id: restaurant.id, items: [{ name: 'Dosa', qty: 2, price: 120 }] }, key);
    const changed = await postOrder(token, { restaurant_id: restaurant.id, items: [{ name: 'Dosa', qty: 3, price: 120 }] }, key);

    expect(first.statusCode).toBe(201);
    expect(changed.statusCode).toBe(422);
    expect(changed.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const rows = await db.select().from(orders).where(eq(orders.customerId, user.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.totalPaise).toBe(24000);
  });

  it('treats the same key from two customers as two orders', async () => {
    const restaurant = await insertRestaurant();
    const a = await newCustomer();
    const b = await newCustomer();
    const key = randomUUID();
    const payload = { restaurant_id: restaurant.id };

    const resA = await postOrder(a.token, payload, key);
    const resB = await postOrder(b.token, payload, key);

    expect(resA.statusCode).toBe(201);
    expect(resB.statusCode).toBe(201);
    expect(resA.json().id).not.toBe(resB.json().id);
  });

  it('needs the Idempotency-Key header: missing or blank gives 400', async () => {
    const restaurant = await insertRestaurant();
    const { token } = await newCustomer();

    const missing = await postOrder(token, { restaurant_id: restaurant.id }, null);
    const blank = await postOrder(token, { restaurant_id: restaurant.id }, '   ');

    for (const res of [missing, blank]) {
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      expect(res.json().error.details[0].path).toBe('headers.idempotency-key');
    }
    expect(await db.select().from(orders)).toHaveLength(0);
  });

  it('refuses fields that are sent but invalid with 400, instead of using a default', async () => {
    const restaurant = await insertRestaurant();
    const { token } = await newCustomer();
    const id = restaurant.id;

    const cases: [object, string][] = [
      [{}, 'body.restaurant_id'],
      [{ restaurant_id: 'not-a-uuid' }, 'body.restaurant_id'],
      [{ restaurant_id: id, items: [] }, 'body.items'],
      [{ restaurant_id: id, items: [{ qty: 0 }] }, 'body.items.0.qty'],
      [{ restaurant_id: id, items: [{ qty: 1.5 }] }, 'body.items.0.qty'],
      [{ restaurant_id: id, items: [{ price: -1 }] }, 'body.items.0.price'],
      [{ restaurant_id: id, drop: { lat: 91, lng: 77 } }, 'body.drop.lat'],
    ];
    for (const [payload, path] of cases) {
      const res = await postOrder(token, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      expect(res.json().error.details.map((d: { path: string }) => d.path)).toContain(path);
    }
    expect(await db.select().from(orders)).toHaveLength(0);
  });

  it('answers 404 RESTAURANT_NOT_FOUND for a restaurant that does not exist', async () => {
    const { token } = await newCustomer();

    const res = await postOrder(token, { restaurant_id: randomUUID() });

    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('RESTAURANT_NOT_FOUND');
  });

  it('needs a customer token: none gives 401 (before body checks), another role gives 403', async () => {
    const restaurant = await insertRestaurant();
    const rider = await insertRider();
    const riderUser = { id: rider.userId, role: 'rider' as const, readOnly: false };

    const noToken = await postOrder(null, {}, null);
    const asRider = await postOrder(tokenFor(app, riderUser, { riderId: rider.id }), { restaurant_id: restaurant.id });

    expect(noToken.statusCode).toBe(401);
    expect(asRider.statusCode).toBe(403);
    expect(asRider.json().error.code).toBe('FORBIDDEN');
  });
});

describe('GET /api/orders/:id', () => {
  it('is visible to its customer, restaurant, assigned rider and admins, and nobody else', async () => {
    const customer = await insertUser({ role: 'customer' });
    const restaurant = await insertRestaurant();
    const rider = await insertRider();
    const order = await insertOrder({ customerId: customer.id, restaurantId: restaurant.id, riderId: rider.id });

    const otherCustomer = await insertUser({ role: 'customer' });
    const otherRestaurant = await insertRestaurant();
    const otherRider = await insertRider();
    const admin = await insertUser({ role: 'admin' });
    const readOnlyAdmin = await insertUser({ role: 'admin', readOnly: true });

    const as = (user: { id: string; role: 'customer' | 'restaurant' | 'rider' | 'admin'; readOnly: boolean }, ids = {}) =>
      tokenFor(app, user, ids);
    const restaurantOwner = { id: restaurant.ownerUserId, role: 'restaurant' as const, readOnly: false };
    const otherOwner = { id: otherRestaurant.ownerUserId, role: 'restaurant' as const, readOnly: false };
    const riderUser = { id: rider.userId, role: 'rider' as const, readOnly: false };
    const otherRiderUser = { id: otherRider.userId, role: 'rider' as const, readOnly: false };

    const allowed = [
      as(customer),
      as(restaurantOwner, { restaurantId: restaurant.id }),
      as(riderUser, { riderId: rider.id }),
      as(admin),
      as(readOnlyAdmin),
    ];
    for (const token of allowed) {
      const res = await getOrder(token, order.id);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id: order.id, status: 'PLACED', total: 120 });
    }

    const refused = [
      as(otherCustomer),
      as(otherOwner, { restaurantId: otherRestaurant.id }),
      as(otherRiderUser, { riderId: otherRider.id }),
    ];
    for (const token of refused) {
      const res = await getOrder(token, order.id);
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
    }
  });

  it('does not show an order to a rider before it is assigned', async () => {
    const rider = await insertRider();
    const order = await insertOrder();
    const token = tokenFor(app, { id: rider.userId, role: 'rider', readOnly: false }, { riderId: rider.id });

    expect((await getOrder(token, order.id)).statusCode).toBe(403);
  });

  it('answers 404 for a missing order, 400 for a bad id and 401 without a token', async () => {
    const { token } = await newCustomer();

    const missing = await getOrder(token, randomUUID());
    const badId = await getOrder(token, 'not-a-uuid');
    const noToken = await app.inject({ method: 'GET', url: `/api/orders/${randomUUID()}` });

    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('ORDER_NOT_FOUND');
    expect(badId.statusCode).toBe(400);
    expect(noToken.statusCode).toBe(401);
  });
});

describe('orders in /docs', () => {
  it('shows the Idempotency-Key header and an example body', async () => {
    const spec = (await app.inject({ method: 'GET', url: '/docs/json' })).json();
    const route = spec.paths['/api/orders'].post;

    const header = route.parameters.find((p: { in: string; name: string }) => p.in === 'header');
    expect(header).toMatchObject({ name: 'idempotency-key', required: true });
    // @fastify/swagger moves the schema's first example up to the media type.
    const example = route.requestBody.content['application/json'].example;
    expect(example.items[0]).toMatchObject({ name: 'Masala Dosa' });
    expect(spec.paths['/api/orders/{id}'].get).toBeDefined();
  });
});

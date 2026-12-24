import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { closeDb, db, pool } from '../src/db/client.js';
import { offers, orderEvents, orders, riders } from '../src/db/schema.js';
import type { Role } from '../src/modules/auth/tokens.js';
import { onOrderReady } from '../src/modules/dispatch/hooks.js';
import {
  findTransition,
  ORDER_STATUSES,
  TRANSITIONS,
  transitionOrder,
  type OrderStatus,
} from '../src/modules/orders/transitions.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { insertOffer, insertOrder, insertRestaurant, insertRider, insertUser } from './support/factories.js';

// Replace the dispatch hooks with spies: fake functions that record how they were called.
// The search after freed capacity is tested in accept.test.ts.
vi.mock('../src/modules/dispatch/hooks.js', () => ({
  onOrderReady: vi.fn(async () => {}),
  onCapacityFreed: vi.fn(async () => 0),
  onOrderCancelled: vi.fn(() => {}),
}));
const readyHook = vi.mocked(onOrderReady);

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
  readyHook.mockClear();
});

const ROLES: Role[] = ['customer', 'restaurant', 'rider', 'admin'];

// The column each status fills in, as in transitions.ts.
const TIME_COLUMN = {
  ACCEPTED: 'acceptedAt',
  READY: 'readyAt',
  PICKED_UP: 'pickedUpAt',
  DELIVERED: 'deliveredAt',
  CANCELLED: 'cancelledAt',
} as const;

interface FixtureOptions {
  withRider?: boolean; // assign a rider (active_load 1) to the order
  riderLoad?: number;
  riderCapacity?: number;
  paymentStatus?: 'PENDING' | 'PAID';
}

/**
 * An order in the given status, with a token for each party to it: its customer, its
 * restaurant, its rider (if assigned) and a writable admin. Inserted straight into the
 * database, so the order has no order_events rows yet.
 */
async function orderAt(status: OrderStatus, options: FixtureOptions = {}) {
  const { withRider = false, riderLoad = 1, riderCapacity = 2, paymentStatus = 'PENDING' } = options;
  const customer = await insertUser({ role: 'customer' });
  const restaurant = await insertRestaurant();
  const rider = await insertRider({ activeLoad: withRider ? riderLoad : 0, capacity: riderCapacity });
  const admin = await insertUser({ role: 'admin' });
  const order = await insertOrder({
    customerId: customer.id,
    restaurantId: restaurant.id,
    status,
    paymentStatus,
    riderId: withRider ? rider.id : null,
  });

  const tokens: Record<Role, string> = {
    customer: tokenFor(app, customer),
    restaurant: tokenFor(
      app,
      { id: restaurant.ownerUserId, role: 'restaurant', readOnly: false },
      { restaurantId: restaurant.id },
    ),
    rider: tokenFor(app, { id: rider.userId, role: 'rider', readOnly: false }, { riderId: rider.id }),
    admin: tokenFor(app, admin),
  };
  const userIds: Record<Role, string> = {
    customer: customer.id,
    restaurant: restaurant.ownerUserId,
    rider: rider.userId,
    admin: admin.id,
  };
  return { order, rider, tokens, userIds };
}

const postStatus = (token: string | null, orderId: string, payload: object) =>
  app.inject({
    method: 'POST',
    url: `/api/orders/${orderId}/status`,
    headers: token ? bearer(token) : {},
    payload,
  });

const readOrder = async (id: string) => (await db.select().from(orders).where(eq(orders.id, id)))[0]!;
const readEvents = (id: string) => db.select().from(orderEvents).where(eq(orderEvents.orderId, id));
const readRider = async (id: string) => (await db.select().from(riders).where(eq(riders.id, id)))[0]!;

// Every move a user can make over HTTP: the table minus the webhook's row.
const httpTransitions = TRANSITIONS.filter((t) => !t.who.includes('payment'));
// A rider can only see (and so only move) an order assigned to them.
const needsRider = (status: OrderStatus) => status === 'READY' || status === 'PICKED_UP';
// A restaurant may cancel a READY order only while no rider has it.
const fixtureHasRider = (t: { from: OrderStatus; to: OrderStatus }, role: Role) =>
  needsRider(t.from) && !(t.from === 'READY' && t.to === 'CANCELLED' && role === 'restaurant');

describe('the transition table', () => {
  it('has 7 moves, none out of DELIVERED or CANCELLED and none back to PLACED', () => {
    expect(TRANSITIONS).toHaveLength(7);
    for (const t of TRANSITIONS) {
      expect(['DELIVERED', 'CANCELLED']).not.toContain(t.from);
      expect(t.to).not.toBe('PLACED');
    }
  });
});

describe('POST /api/orders/:id/status: legal moves', () => {
  for (const t of httpTransitions) {
    for (const role of t.who as Role[]) {
      it(`${t.from} -> ${t.to} by ${role}`, async () => {
        const { order, tokens, userIds } = await orderAt(t.from, { withRider: fixtureHasRider(t, role) });

        // An unknown field is ignored, not refused.
        const res = await postStatus(tokens[role], order.id, { status: t.to, note: 'extra field' });

        expect(res.statusCode, res.body).toBe(200);
        expect(res.json()).toMatchObject({ id: order.id, status: t.to });
        const row = await readOrder(order.id);
        expect(row.status).toBe(t.to);
        expect(row[TIME_COLUMN[t.to as keyof typeof TIME_COLUMN]]).toBeInstanceOf(Date);
        const events = await readEvents(order.id);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ fromStatus: t.from, toStatus: t.to, actorRole: role, actorId: userIds[role] });
      });
    }
  }

  it('ACCEPTED -> READY calls the dispatch hook once, after the commit', async () => {
    const { order, tokens } = await orderAt('ACCEPTED');
    readyHook.mockImplementationOnce(async (orderId) => {
      // The hook must see the committed change, or a queued job could miss it.
      expect((await readOrder(orderId)).status).toBe('READY');
    });

    const res = await postStatus(tokens.restaurant, order.id, { status: 'READY' });

    expect(res.statusCode).toBe(200);
    expect(readyHook).toHaveBeenCalledTimes(1);
    expect(readyHook).toHaveBeenCalledWith(order.id);
  });

  it('PICKED_UP -> DELIVERED frees one unit of the rider capacity', async () => {
    const { order, rider, tokens } = await orderAt('PICKED_UP', { withRider: true, riderLoad: 2 });

    const res = await postStatus(tokens.rider, order.id, { status: 'DELIVERED' });

    expect(res.statusCode).toBe(200);
    expect((await readRider(rider.id)).activeLoad).toBe(1);
  });

  it('cancelling a paid ACCEPTED order marks it for refund; an unpaid one stays PENDING', async () => {
    const paid = await orderAt('ACCEPTED', { paymentStatus: 'PAID' });
    const unpaid = await orderAt('ACCEPTED');

    await postStatus(paid.tokens.customer, paid.order.id, { status: 'CANCELLED' });
    await postStatus(unpaid.tokens.customer, unpaid.order.id, { status: 'CANCELLED' });

    expect((await readOrder(paid.order.id)).paymentStatus).toBe('REFUND_PENDING');
    expect((await readOrder(unpaid.order.id)).paymentStatus).toBe('PENDING');
  });

  it('admin cancelling a READY order cancels its pending offer', async () => {
    const { order, tokens } = await orderAt('READY');
    const offeredRider = await insertRider();
    const offer = await insertOffer({ orderId: order.id, riderId: offeredRider.id });

    const res = await postStatus(tokens.admin, order.id, { status: 'CANCELLED' });

    expect(res.statusCode).toBe(200);
    const [offerRow] = await db.select().from(offers).where(eq(offers.id, offer.id));
    expect(offerRow!.status).toBe('CANCELLED');
    expect(offerRow!.respondedAt).toBeInstanceOf(Date);
  });

  it('admin cancelling a READY order frees the assigned rider, and keeps rider_id as history', async () => {
    const { order, rider, tokens } = await orderAt('READY', { withRider: true });

    const res = await postStatus(tokens.admin, order.id, { status: 'CANCELLED' });

    expect(res.statusCode).toBe(200);
    expect((await readRider(rider.id)).activeLoad).toBe(0);
    expect((await readOrder(order.id)).riderId).toBe(rider.id);
  });

  it('restaurant cancelling an unassigned READY order cancels its pending offer', async () => {
    const { order, tokens } = await orderAt('READY');
    const offeredRider = await insertRider();
    const offer = await insertOffer({ orderId: order.id, riderId: offeredRider.id });

    const res = await postStatus(tokens.restaurant, order.id, { status: 'CANCELLED' });

    expect(res.statusCode, res.body).toBe(200);
    const [offerRow] = await db.select().from(offers).where(eq(offers.id, offer.id));
    expect(offerRow!.status).toBe('CANCELLED');
    expect((await readRider(offeredRider.id)).activeLoad).toBe(0);
  });

  it('restaurant cannot cancel a READY order a rider already has: 409 RIDER_ALREADY_ASSIGNED, nothing changes', async () => {
    const { order, rider, tokens } = await orderAt('READY', { withRider: true });

    const res = await postStatus(tokens.restaurant, order.id, { status: 'CANCELLED' });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('RIDER_ALREADY_ASSIGNED');
    const row = await readOrder(order.id);
    expect(row.status).toBe('READY');
    expect(row.riderId).toBe(rider.id);
    expect((await readRider(rider.id)).activeLoad).toBe(1);
    expect(await readEvents(order.id)).toHaveLength(0);
  });

  it('restaurant cancel loses to a rider assigned after its read: the guard is in the UPDATE itself', async () => {
    const { order, rider, tokens } = await orderAt('READY');
    // Assign the rider while the restaurant's cancel waits for the order lock, i.e. after
    // the service has already read the order without a rider.
    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [order.id]);
      const pending = postStatus(tokens.restaurant, order.id, { status: 'CANCELLED' });
      await new Promise((resolve) => setTimeout(resolve, 150));
      await blocker.query('UPDATE riders SET active_load = 1 WHERE id = $1', [rider.id]);
      await blocker.query('UPDATE orders SET rider_id = $1 WHERE id = $2', [rider.id, order.id]);
      await blocker.query('COMMIT');

      const res = await pending;
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.code).toBe('RIDER_ALREADY_ASSIGNED');
      expect((await readOrder(order.id)).status).toBe('READY');
    } finally {
      blocker.release();
    }
  });

  it('only calls the dispatch hook for READY', async () => {
    const { order, tokens } = await orderAt('PLACED');

    await postStatus(tokens.customer, order.id, { status: 'CANCELLED' });

    expect(readyHook).not.toHaveBeenCalled();
  });
});

describe('transitionOrder(): the one function that changes a status', () => {
  it('lets the payment webhook move PLACED -> ACCEPTED, with an event by "payment"', async () => {
    const { order } = await orderAt('PLACED');

    const updated = await db.transaction((tx) =>
      transitionOrder(tx, { orderId: order.id, from: 'PLACED', to: 'ACCEPTED', actor: { role: 'payment', id: null } }),
    );

    expect(updated!.status).toBe('ACCEPTED');
    expect(updated!.acceptedAt).toBeInstanceOf(Date);
    const events = await readEvents(order.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ fromStatus: 'PLACED', toStatus: 'ACCEPTED', actorRole: 'payment', actorId: null });
  });

  it('returns null and writes nothing when the order is not in "from" any more', async () => {
    const { order } = await orderAt('CANCELLED');

    const updated = await db.transaction((tx) =>
      transitionOrder(tx, { orderId: order.id, from: 'PLACED', to: 'ACCEPTED', actor: { role: 'payment', id: null } }),
    );

    expect(updated).toBeNull();
    expect(await readEvents(order.id)).toHaveLength(0);
  });

  it('refuses a move that is not in the table, even from our own code', async () => {
    const { order } = await orderAt('PLACED');

    await expect(
      db.transaction((tx) =>
        transitionOrder(tx, { orderId: order.id, from: 'PLACED', to: 'DELIVERED', actor: { role: 'admin', id: null } }),
      ),
    ).rejects.toThrow(/not in TRANSITIONS/);
    expect((await readOrder(order.id)).status).toBe('PLACED');
  });
});

describe('POST /api/orders/:id/status: illegal moves', () => {
  // Every ordered pair of two different statuses that the table does not list. Generated,
  // not hand-written, so a new row in TRANSITIONS changes this list by itself.
  const illegalPairs: [OrderStatus, OrderStatus][] = [];
  for (const from of ORDER_STATUSES) {
    for (const to of ORDER_STATUSES) {
      if (from !== to && !findTransition(from, to)) illegalPairs.push([from, to]);
    }
  }

  it('there are 23 of them', () => {
    expect(illegalPairs).toHaveLength(23);
  });

  for (const [from, to] of illegalPairs) {
    it(`${from} -> ${to} gives 409 INVALID_TRANSITION to every party, and changes nothing`, async () => {
      // A rider is assigned even to early orders here, so the rider is a party too.
      const { order, tokens } = await orderAt(from, { withRider: true });

      for (const role of ROLES) {
        const res = await postStatus(tokens[role], order.id, { status: to });
        expect(res.statusCode, `${role}: ${res.body}`).toBe(409);
        expect(res.json().error).toMatchObject({
          code: 'INVALID_TRANSITION',
          details: { current_status: from, requested_status: to },
        });
      }
      expect((await readOrder(order.id)).status).toBe(from);
      expect(await readEvents(order.id)).toHaveLength(0);
      expect(readyHook).not.toHaveBeenCalled();
    });
  }

  it('asking for the current status again gives 200 and writes no event, for every status', async () => {
    for (const status of ORDER_STATUSES) {
      const { order, tokens } = await orderAt(status, { withRider: true });

      const res = await postStatus(tokens.admin, order.id, { status });

      expect(res.statusCode, status).toBe(200);
      expect(res.json().status).toBe(status);
      expect(await readEvents(order.id)).toHaveLength(0);
    }
  });

  it('a restaurant cannot accept an unpaid order (409 PAYMENT_PENDING); once accepted, asking again is 200', async () => {
    const placed = await orderAt('PLACED');
    const accepted = await orderAt('ACCEPTED', { paymentStatus: 'PAID' });

    const before = await postStatus(placed.tokens.restaurant, placed.order.id, { status: 'ACCEPTED' });
    const after = await postStatus(accepted.tokens.restaurant, accepted.order.id, { status: 'ACCEPTED' });

    expect(before.statusCode).toBe(409);
    expect(before.json().error.code).toBe('PAYMENT_PENDING');
    expect((await readOrder(placed.order.id)).status).toBe('PLACED');
    expect(after.statusCode).toBe(200);
    expect(await readEvents(accepted.order.id)).toHaveLength(0);
  });
});

describe('POST /api/orders/:id/status: who may do it', () => {
  for (const t of TRANSITIONS) {
    // A restaurant asking for ACCEPTED gets PAYMENT_PENDING instead, tested above.
    const wrongRoles = ROLES.filter((role) => !t.who.includes(role) && !(t.to === 'ACCEPTED' && role === 'restaurant'));
    for (const role of wrongRoles) {
      it(`${t.from} -> ${t.to} by ${role} gives 403 FORBIDDEN`, async () => {
        const { order, rider, tokens } = await orderAt(t.from, { withRider: true });

        const res = await postStatus(tokens[role], order.id, { status: t.to });

        expect(res.statusCode, res.body).toBe(403);
        expect(res.json().error.code).toBe('FORBIDDEN');
        expect((await readOrder(order.id)).status).toBe(t.from);
        expect(await readEvents(order.id)).toHaveLength(0);
        expect((await readRider(rider.id)).activeLoad).toBe(1);
      });
    }
  }

  it('refuses strangers: another customer, another restaurant, an unassigned rider', async () => {
    const { order } = await orderAt('PLACED');
    const ready = await orderAt('READY', { withRider: true });
    const otherCustomer = await insertUser({ role: 'customer' });
    const otherRestaurant = await insertRestaurant();
    const otherRider = await insertRider();

    const attempts = [
      postStatus(tokenFor(app, otherCustomer), order.id, { status: 'CANCELLED' }),
      postStatus(
        tokenFor(app, { id: otherRestaurant.ownerUserId, role: 'restaurant', readOnly: false }, { restaurantId: otherRestaurant.id }),
        order.id,
        { status: 'CANCELLED' },
      ),
      postStatus(
        tokenFor(app, { id: otherRider.userId, role: 'rider', readOnly: false }, { riderId: otherRider.id }),
        ready.order.id,
        { status: 'PICKED_UP' },
      ),
    ];
    for (const res of await Promise.all(attempts)) {
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
    }
    expect((await readOrder(order.id)).status).toBe('PLACED');
    expect((await readOrder(ready.order.id)).status).toBe('READY');
  });

  it('refuses the read-only admin with 403 READ_ONLY_ADMIN', async () => {
    const { order } = await orderAt('READY');
    const readOnlyAdmin = await insertUser({ role: 'admin', readOnly: true });

    const res = await postStatus(tokenFor(app, readOnlyAdmin), order.id, { status: 'CANCELLED' });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('READ_ONLY_ADMIN');
    expect((await readOrder(order.id)).status).toBe('READY');
  });

  it('answers 401 without a token, 400 for a bad status or id, 404 for a missing order', async () => {
    const { order, tokens } = await orderAt('PLACED');

    const noToken = await postStatus(null, order.id, { status: 'CANCELLED' });
    const badStatus = await postStatus(tokens.customer, order.id, { status: 'SHIPPED' });
    const noStatus = await postStatus(tokens.customer, order.id, {});
    const badId = await postStatus(tokens.customer, 'not-a-uuid', { status: 'CANCELLED' });
    const missing = await postStatus(tokens.admin, randomUUID(), { status: 'CANCELLED' });

    expect(noToken.statusCode).toBe(401);
    for (const res of [badStatus, noStatus, badId]) {
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('ORDER_NOT_FOUND');
  });
});

describe('POST /api/orders/:id/status: parallel requests', () => {
  // Open the pool's connections first. Otherwise, run on their own, the first request gets
  // the only open connection and finishes before the others connect, so nothing races.
  beforeAll(async () => {
    await Promise.all(Array.from({ length: 10 }, () => pool.query('SELECT 1')));
  });

  it('10 parallel cancels apply once: all get 200, one event is written', async () => {
    const { order, tokens } = await orderAt('PLACED');

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => postStatus(tokens.customer, order.id, { status: 'CANCELLED' })),
    );

    expect(responses.map((r) => r.statusCode)).toEqual(Array(10).fill(200));
    const events = await readEvents(order.id);
    expect(events).toHaveLength(1);
    expect(events[0]!.toStatus).toBe('CANCELLED');
  });

  it('10 parallel admin cancels of a READY order free the rider exactly once', async () => {
    // The rider also carries another order, so a double release would show as 0, not -1.
    const { order, rider, tokens } = await orderAt('READY', { withRider: true, riderLoad: 2, riderCapacity: 3 });

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => postStatus(tokens.admin, order.id, { status: 'CANCELLED' })),
    );

    expect(responses.map((r) => r.statusCode)).toEqual(Array(10).fill(200));
    expect((await readRider(rider.id)).activeLoad).toBe(1);
    expect(await readEvents(order.id)).toHaveLength(1);
  });

  it('a pickup and an admin cancel at once: exactly one wins, the other gets 409', async () => {
    const { order, rider, tokens } = await orderAt('READY', { withRider: true });

    const [pickup, cancel] = await Promise.all([
      postStatus(tokens.rider, order.id, { status: 'PICKED_UP' }),
      postStatus(tokens.admin, order.id, { status: 'CANCELLED' }),
    ]);

    expect([pickup.statusCode, cancel.statusCode].sort()).toEqual([200, 409]);
    const loser = pickup.statusCode === 409 ? pickup : cancel;
    expect(loser.json().error.code).toBe('INVALID_TRANSITION');
    const events = await readEvents(order.id);
    expect(events).toHaveLength(1);
    const final = await readOrder(order.id);
    expect(final.status).toBe(events[0]!.toStatus);
    // Cancel frees the rider; a pickup keeps the order on them.
    expect((await readRider(rider.id)).activeLoad).toBe(final.status === 'CANCELLED' ? 0 : 1);
  });
});

describe('order status in /docs', () => {
  it('lists the route with an example body and the transition table', async () => {
    const spec = (await app.inject({ method: 'GET', url: '/docs/json' })).json();
    const route = spec.paths['/api/orders/{id}/status'].post;

    expect(route.requestBody.content['application/json'].example).toEqual({ status: 'READY' });
    expect(route.description).toContain('| READY | CANCELLED | restaurant, admin |');
  });
});

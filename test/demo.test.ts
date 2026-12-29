// The website's demo: POST /api/demo/session and POST /api/demo/pay. The last block plays a
// whole delivery through the public API, with the real worker, the way the website will.
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App, type BuildAppOptions } from '../src/app.js';
import { closeDb, db } from '../src/db/client.js';
import { orderEvents, orders, paymentEvents, restaurants, users } from '../src/db/schema.js';
import { haversineKm } from '../src/lib/geo.js';
import { startDispatch } from '../src/modules/dispatch/runner.js';
import { cancelAbandonedDemoOrders } from '../src/modules/demo/service.js';
import { closeQueue } from '../src/queue/queue.js';
import { closeRedis } from '../src/redis.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { resetDispatchMemory, waitFor } from './support/dispatch.js';
import { insertOrder, insertRestaurant, insertRider, insertUser } from './support/factories.js';
import { expectNoInvariantBreaks } from './support/invariants.js';
import { resetRedis } from './support/redis.js';
import { testEnv } from './support/test-env.js';

let app: App;
async function start(options: BuildAppOptions = {}): Promise<void> {
  app = await buildApp({ demoEnabled: true, ...options });
}
beforeEach(async () => {
  await resetDb();
  await resetRedis();
  resetDispatchMemory();
});
afterEach(async () => {
  await app?.close();
});
afterAll(async () => {
  await closeQueue();
  await closeRedis();
  await closeDb();
});

const post = (url: string, token?: string, payload: object = {}, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, headers: { ...headers, ...(token ? bearer(token) : {}) }, payload });
const get = (url: string, token: string) => app.inject({ method: 'GET', url, headers: bearer(token) });
const newSession = (ip?: string) => post('/api/demo/session', undefined, {}, ip ? { 'cf-connecting-ip': ip } : {});
const pay = (token: string | undefined, orderId: string) => post('/api/demo/pay', token, { order_id: orderId });
const readOrder = async (id: string) => (await db.select().from(orders).where(eq(orders.id, id)))[0]!;

interface Session {
  session_id: string;
  expires_at: string;
  customer: { id: string; token: string };
  restaurant: { id: string; token: string; name: string; location: { lat: number; lng: number } };
  rider: { id: string; token: string; location: { lat: number; lng: number } };
  drop: { lat: number; lng: number };
}
async function startSession(ip?: string): Promise<Session> {
  const res = await newSession(ip);
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
}
async function placeOrder({ customer, restaurant, drop }: Session): Promise<string> {
  const body = { restaurant_id: restaurant.id, drop };
  const res = await post('/api/orders', customer.token, body, { 'idempotency-key': 'one' });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id;
}

describe('POST /api/demo/pay', () => {
  it('pays the order like a real webhook, once, also with 10 clicks at once', async () => {
    await start();
    const customer = await insertUser();
    const order = await insertOrder({ customerId: customer.id });
    const token = tokenFor(app, customer);

    const answers = await Promise.all(Array.from({ length: 10 }, () => pay(token, order.id)));
    for (const res of answers) {
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().demo).toBe(true);
      expect(res.body).not.toContain(testEnv.PAYMENT_WEBHOOK_SECRET);
    }
    const first = answers.map((res) => res.json()).filter((body) => !body.duplicate);
    expect(first).toEqual([{ demo: true, received: true, duplicate: false, result: 'ORDER_ACCEPTED', order_status: 'ACCEPTED' }]);

    expect(await readOrder(order.id)).toMatchObject({ status: 'ACCEPTED', paymentStatus: 'PAID' });
    const payments = await db.select().from(paymentEvents);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ id: `demo_${order.id}`, amountPaise: order.totalPaise });
    expect(await db.select().from(orderEvents)).toHaveLength(1);
  });

  it('pays amounts with paise exactly', async () => {
    await start();
    const customer = await insertUser();
    const order = await insertOrder({ customerId: customer.id, totalPaise: 1_999 }); // Rs 19.99
    expect((await pay(tokenFor(app, customer), order.id)).json().result).toBe('ORDER_ACCEPTED');
  });

  it("refuses somebody else's order, other roles and no login, and changes nothing", async () => {
    await start();
    const order = await insertOrder();
    const restaurant = await db.select().from(restaurants).where(eq(restaurants.id, order.restaurantId));
    const owner = { id: restaurant[0]!.ownerUserId, role: 'restaurant' as const, readOnly: false };
    expect((await pay(tokenFor(app, await insertUser()), order.id)).statusCode).toBe(403);
    expect((await pay(tokenFor(app, owner, { restaurantId: order.restaurantId }), order.id)).statusCode).toBe(403);
    expect((await pay(tokenFor(app, await insertUser({ role: 'admin' })), order.id)).statusCode).toBe(403);
    expect((await pay(undefined, order.id)).statusCode).toBe(401);
    expect((await pay(tokenFor(app, await insertUser()), '5d6e7f80-1a2b-4c3d-8e9f-0a1b2c3d4e5f')).statusCode).toBe(404);
    expect(await db.select().from(paymentEvents)).toEqual([]);
    expect((await readOrder(order.id)).status).toBe('PLACED');
  });
});

describe('with DEMO_ENABLED off', () => {
  it('both routes do not exist, and that is the default', async () => {
    app = await buildApp();
    const customer = await insertUser();
    const order = await insertOrder({ customerId: customer.id });
    expect((await newSession()).statusCode).toBe(404);
    expect((await pay(tokenFor(app, customer), order.id)).statusCode).toBe(404);
    expect((await readOrder(order.id)).status).toBe('PLACED');
  });
});

describe('POST /api/demo/session', () => {
  it('gives three working tokens that end with the session, and places on the map', async () => {
    await start({ demo: { sessionMinutes: 30 } });
    const session = await startSession();
    for (const role of ['customer', 'restaurant', 'rider'] as const) {
      const me = (await get('/api/auth/me', session[role].token)).json();
      expect(me.role).toBe(role);
      const payload = JSON.parse(Buffer.from(session[role].token.split('.')[1]!, 'base64url').toString());
      expect(payload.exp - payload.iat).toBe(30 * 60);
    }
    expect((await get('/api/auth/me', session.rider.token)).json().rider_id).toBe(session.rider.id);
    expect(haversineKm(session.restaurant.location, session.rider.location)).toBeCloseTo(0.8, 1);
    expect(haversineKm(session.restaurant.location, session.drop)).toBeCloseTo(1.5, 1);
  });

  it('does not let one visitor see or use the order of another', async () => {
    await start();
    const [mine, other] = [await startSession(), await startSession()];
    const orderId = await placeOrder(mine);
    for (const { token } of [other.customer, other.restaurant, other.rider]) {
      expect((await get(`/api/orders/${orderId}`, token)).statusCode).toBe(403);
      expect((await get('/api/orders', token)).json()).toEqual({ orders: [] });
    }
    expect((await pay(other.customer.token, orderId)).statusCode).toBe(403);
    expect((await post(`/api/orders/${orderId}/status`, other.restaurant.token, { status: 'CANCELLED' })).statusCode).toBe(403);
    // The restaurant list is for real restaurants.
    expect((await get('/api/restaurants', other.customer.token)).json()).toEqual({ restaurants: [] });
  });

  it('stops at the limit per IP address with DEMO_LIMIT_REACHED; another address may start', async () => {
    await start({ behindRender: true, demo: { sessionsPerIpHour: 2 } });
    await startSession('203.0.113.1');
    await startSession('203.0.113.1');
    const refused = await newSession('203.0.113.1');
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error).toMatchObject({ code: 'DEMO_LIMIT_REACHED', details: { limit: 'ip_hour' } });
    expect(refused.json().error.details.retry_after).toBeGreaterThan(3_500);
    await startSession('203.0.113.2');
  });

  it('stops at the limit per day, exactly, also when 8 visitors start at once; a new day frees places', async () => {
    await start({ demo: { sessionsPerDay: 3, sessionsPerIpHour: 100 } });
    const answers = await Promise.all(Array.from({ length: 8 }, () => newSession()));
    expect(answers.filter((res) => res.statusCode === 201)).toHaveLength(3);
    const refused = answers.find((res) => res.statusCode !== 201)!;
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error).toMatchObject({ code: 'DEMO_LIMIT_REACHED', details: { limit: 'server_day' } });
    expect(refused.json().error.details.retry_after).toBeGreaterThan(23 * 3_600);
    // Nothing is left behind by the refused ones.
    expect(await db.select().from(users)).toHaveLength(9);

    await db.update(restaurants).set({ createdAt: sql`now() - interval '25 hours'` });
    await startSession();
  });

  it('normal restaurants do not count as demos', async () => {
    await start({ demo: { sessionsPerDay: 1 } });
    await insertRestaurant();
    await startSession();
  });
});

describe('the AI share of demos', () => {
  it('stops demos at their share and leaves the rest of the day to other users', async () => {
    let asked = 0;
    const startChat = () => ({
      async send() {
        asked++;
        return { text: 'Hello! {{STATUS}}', toolCalls: [] };
      },
    });
    await start({ support: { startChat, maxRequestsPerDay: 5, maxDemoRequestsPerDay: 2 } });
    const session = await startSession();
    await placeOrder(session);
    const ask = async (token: string) => (await post('/api/support/ask', token, { question: 'Where is my order?' })).json();

    const demoAnswers = [];
    for (let i = 0; i < 6; i++) demoAnswers.push(await ask(session.customer.token));
    expect(demoAnswers.map((answer) => answer.answered_by)).toEqual(['ai', 'ai', 'template', 'template', 'template', 'template']);
    expect(demoAnswers[2]).toMatchObject({ template_reason: 'DAILY_LIMIT', facts: { status: 'PLACED' } });

    const customer = await insertUser();
    await insertOrder({ customerId: customer.id });
    const others = [];
    for (let i = 0; i < 4; i++) others.push((await ask(tokenFor(app, customer))).answered_by);
    expect(others).toEqual(['ai', 'ai', 'ai', 'template']); // 5 for the day, minus the 2 of demos
    expect(asked).toBe(5);
  });
});

describe('clean-up', () => {
  it('cancels only orders of ended demos that still wait for a rider', async () => {
    await start();
    const demoOrder = async (minutesOld: number, fields: Parameters<typeof insertOrder>[0]) => {
      const demoSessionId = crypto.randomUUID();
      const createdAt = sql`now() - ${minutesOld} * interval '1 minute'` as unknown as Date;
      const restaurant = await insertRestaurant({ demoSessionId, createdAt });
      return insertOrder({ restaurantId: restaurant.id, paymentStatus: 'PAID', ...fields });
    };
    const abandoned = await demoOrder(31, { status: 'READY' });
    const keep = [
      await demoOrder(29, { status: 'READY' }), // still running
      await demoOrder(31, { status: 'ACCEPTED' }), // costs nothing
      await demoOrder(31, { status: 'READY', riderId: (await insertRider({ activeLoad: 1 })).id }),
      await insertOrder({ status: 'READY', createdAt: sql`now() - interval '1 day'` as unknown as Date }), // not a demo
    ];
    expect(await cancelAbandonedDemoOrders(30, app.log)).toBe(1);
    expect(await cancelAbandonedDemoOrders(30, app.log)).toBe(0);
    expect((await readOrder(abandoned.id)).status).toBe('CANCELLED');
    for (const order of keep) expect((await readOrder(order.id)).status).toBe(order.status);
  });
});

describe('a whole delivery, played by the page', () => {
  it('works for two visitors at once next to a normal rider, and nobody gets a wrong offer', async () => {
    await start();
    const dispatch = startDispatch(app.log);
    try {
      const sessions = [await startSession(), await startSession()];
      // A normal rider standing at the first demo's restaurant: the nearest of all.
      const normal = await insertRider();
      const normalToken = tokenFor(app, { id: normal.userId, role: 'rider', readOnly: false }, { riderId: normal.id });
      await post(`/api/riders/${normal.id}/location`, normalToken, sessions[0]!.restaurant.location);

      await Promise.all(
        sessions.map(async (session) => {
          const orderId = await placeOrder(session);
          expect((await pay(session.customer.token, orderId)).json().result).toBe('ORDER_ACCEPTED');
          // The restaurant page finds the paid order in its list.
          const paid = (await get('/api/orders?status=ACCEPTED', session.restaurant.token)).json().orders;
          expect(paid.map((order: { id: string }) => order.id)).toEqual([orderId]);
          expect((await post(`/api/orders/${orderId}/status`, session.restaurant.token, { status: 'READY' })).statusCode).toBe(200);

          const offer = await waitFor(async () => {
            return (await get(`/api/riders/${session.rider.id}/offers?details=true`, session.rider.token)).json().offers[0];
          });
          expect(offer).toMatchObject({ order_id: orderId, restaurant_name: 'Demo Kitchen', pickup: session.restaurant.location });
          const accepted = await post(`/api/riders/${session.rider.id}/offers/${offer.offer_id}/accept`, session.rider.token);
          expect(accepted.statusCode, accepted.body).toBe(200);
          for (const status of ['PICKED_UP', 'DELIVERED']) {
            expect((await post(`/api/orders/${orderId}/status`, session.rider.token, { status })).statusCode).toBe(200);
          }
          expect((await get(`/api/orders/${orderId}`, session.customer.token)).json().rider_id).toBe(session.rider.id);
        }),
      );
      expect((await get(`/api/riders/${normal.id}/offers`, normalToken)).json()).toEqual({ offers: [] });
      expect(await db.select().from(orders).where(eq(orders.status, 'DELIVERED'))).toHaveLength(2);
      await expectNoInvariantBreaks();
    } finally {
      await dispatch.stop();
    }
  });
});

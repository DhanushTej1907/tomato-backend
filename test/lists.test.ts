// What the website's pages read: GET /api/orders, GET /api/restaurants and the offer details.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { closeDb } from '../src/db/client.js';
import { NO_LOGIN_PASSWORD_HASH } from '../src/modules/auth/service.js';
import { closeRedis } from '../src/redis.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { insertOffer, insertOrder, insertRestaurant, insertRider, insertUser } from './support/factories.js';

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
beforeEach(resetDb);
afterAll(async () => {
  await app.close();
  await closeRedis();
  await closeDb();
});

const get = (url: string, token?: string) => app.inject({ method: 'GET', url, headers: token ? bearer(token) : {} });
const minutesAgo = (n: number) => sql`now() - ${n} * interval '1 minute'` as unknown as Date;

/** Two customers, two restaurants, one rider and three orders between them. */
async function world() {
  const [asha, bala] = [await insertUser(), await insertUser()];
  const [dosa, pizza] = [await insertRestaurant({ name: 'Dosa House', lat: 12.9, lng: 77.5 }), await insertRestaurant()];
  const rider = await insertRider();
  const oldest = await insertOrder({ customerId: asha.id, restaurantId: dosa.id, status: 'ACCEPTED', createdAt: minutesAgo(3) });
  const middle = await insertOrder({ customerId: bala.id, restaurantId: dosa.id, status: 'READY', riderId: rider.id, createdAt: minutesAgo(2) });
  const newest = await insertOrder({ customerId: asha.id, restaurantId: pizza.id, createdAt: minutesAgo(1) });
  const owner = (r: typeof dosa) => ({ id: r.ownerUserId, role: 'restaurant' as const, readOnly: false });
  const tokens = {
    asha: tokenFor(app, asha),
    dosa: tokenFor(app, owner(dosa), { restaurantId: dosa.id }),
    rider: tokenFor(app, { id: rider.userId, role: 'rider', readOnly: false }, { riderId: rider.id }),
    admin: tokenFor(app, await insertUser({ role: 'admin', readOnly: true })),
  };
  return { oldest, middle, newest, dosa, rider, tokens };
}

async function listedIds(token: string, query = ''): Promise<string[]> {
  const res = await get(`/api/orders${query}`, token);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().orders.map((order: { id: string }) => order.id);
}

describe('GET /api/orders', () => {
  it('shows each role only its own orders, and an admin all of them, newest first', async () => {
    const { oldest, middle, newest, tokens } = await world();
    expect(await listedIds(tokens.asha)).toEqual([newest.id, oldest.id]);
    expect(await listedIds(tokens.dosa)).toEqual([middle.id, oldest.id]);
    expect(await listedIds(tokens.rider)).toEqual([middle.id]);
    expect(await listedIds(tokens.admin)).toEqual([newest.id, middle.id, oldest.id]);
  });

  it('gives the same order as GET /api/orders/:id, plus the restaurant', async () => {
    const { oldest, tokens } = await world();
    const listed = (await get('/api/orders?status=ACCEPTED', tokens.dosa)).json().orders[0];
    const { rider: _rider, eta: _eta, ...single } = (await get(`/api/orders/${oldest.id}`, tokens.dosa)).json();
    expect(listed).toEqual({ ...single, restaurant_name: 'Dosa House' });
    expect(listed.pickup).toEqual({ lat: 12.9, lng: 77.5 });
  });

  it('filters by one or more statuses', async () => {
    const { oldest, middle, tokens } = await world();
    expect(await listedIds(tokens.dosa, '?status=ACCEPTED')).toEqual([oldest.id]);
    expect(await listedIds(tokens.admin, '?status=ACCEPTED,READY')).toEqual([middle.id, oldest.id]);
    expect(await listedIds(tokens.rider, '?status=DELIVERED')).toEqual([]);
  });

  it('pages without a gap or an overlap, also when orders were created at the same moment', async () => {
    const customer = await insertUser();
    const createdAt = new Date();
    for (let i = 0; i < 5; i++) await insertOrder({ customerId: customer.id, createdAt });
    const token = tokenFor(app, customer);
    const pages = [
      await listedIds(token, '?limit=2'),
      await listedIds(token, '?limit=2&offset=2'),
      await listedIds(token, '?limit=2&offset=4'),
    ];
    expect(pages.map((page) => page.length)).toEqual([2, 2, 1]);
    expect(new Set(pages.flat()).size).toBe(5);
  });

  it('shows nothing to a restaurant or rider token without an id in it', async () => {
    await world();
    expect(await listedIds(tokenFor(app, await insertUser({ role: 'restaurant' })))).toEqual([]);
    expect(await listedIds(tokenFor(app, await insertUser({ role: 'rider' })))).toEqual([]);
  });

  it('refuses no token (401) and bad queries (400)', async () => {
    const { tokens } = await world();
    expect((await get('/api/orders')).statusCode).toBe(401);
    for (const query of ['status=COOKING', 'status=', 'limit=0', 'limit=101', 'offset=-1']) {
      expect((await get(`/api/orders?${query}`, tokens.asha)).statusCode, query).toBe(400);
    }
  });
});

describe('GET /api/restaurants', () => {
  it('lists restaurants whose owner can log in, by name, without test restaurants', async () => {
    const testOwner = await insertUser({ role: 'restaurant', passwordHash: NO_LOGIN_PASSWORD_HASH });
    await insertRestaurant({ name: 'Eval Kitchen 1', ownerUserId: testOwner.id });
    const b = await insertRestaurant({ name: 'B', avgPrepMin: 20 });
    const a = await insertRestaurant({ name: 'A' });
    const res = await get('/api/restaurants', tokenFor(app, await insertUser()));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      restaurants: [
        { id: a.id, name: 'A', lat: 12.9716, lng: 77.5946, avg_prep_min: 15 },
        { id: b.id, name: 'B', lat: 12.9716, lng: 77.5946, avg_prep_min: 20 },
      ],
    });
  });

  it('needs a login', async () => {
    expect((await get('/api/restaurants')).statusCode).toBe(401);
  });
});

describe('GET /api/riders/:id/offers?details=true', () => {
  it('adds the time left, the restaurant and both stops; without it the answer is as before', async () => {
    const { rider, tokens } = await world();
    const restaurant = await insertRestaurant({ name: 'Dosa House', lat: 12.9, lng: 77.5 });
    const order = await insertOrder({ status: 'READY', restaurantId: restaurant.id });
    const offer = await insertOffer({ orderId: order.id, riderId: rider.id, expiresAt: sql`now() + interval '20 seconds'` });
    const url = `/api/riders/${rider.id}/offers`;

    const plain = { offers: [{ offer_id: offer.id, order_id: order.id }] };
    expect((await get(url, tokens.rider)).json()).toEqual(plain);
    expect((await get(`${url}?details=false`, tokens.rider)).json()).toEqual(plain);

    const [detailed] = (await get(`${url}?details=true`, tokens.rider)).json().offers;
    expect(detailed).toEqual({
      offer_id: offer.id,
      order_id: order.id,
      expires_at: offer.expiresAt.toISOString(),
      expires_in_ms: expect.any(Number),
      restaurant_name: 'Dosa House',
      pickup: { lat: 12.9, lng: 77.5 },
      drop: { lat: 12.975, lng: 77.6 },
    });
    expect(detailed.expires_in_ms).toBeGreaterThan(15_000);
    expect(detailed.expires_in_ms).toBeLessThanOrEqual(20_000);
  });
});

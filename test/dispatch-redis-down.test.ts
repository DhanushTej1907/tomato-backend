// Redis failing never fails an order: the status change succeeds, the search is retried by
// the reconciler, and the server starts and answers /health while Redis is down.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { closeDb } from '../src/db/client.js';
import { setDispatchLogger } from '../src/modules/dispatch/log.js';
import { reconcileOnce } from '../src/modules/dispatch/reconciler.js';
import { startDispatch } from '../src/modules/dispatch/runner.js';
import { recentlyRequested } from '../src/modules/dispatch/searches.js';
import * as queue from '../src/queue/queue.js';
import { closeRedis } from '../src/redis.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { resetDispatchMemory, sleep } from './support/dispatch.js';
import { insertOrder, insertRestaurant } from './support/factories.js';
import { resetRedis } from './support/redis.js';

// addFindRider is wrapped in a spy that behaves like the real one unless a test says otherwise.
vi.mock('../src/queue/queue.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/queue/queue.js')>();
  return { ...real, addFindRider: vi.fn(real.addFindRider) };
});
const addFindRider = vi.mocked(queue.addFindRider);
const redisDown = () => Promise.reject(new Error('connect ECONNREFUSED'));
const redisHangs = () => new Promise<void>(() => {});

let app: App;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  setDispatchLogger(app.log); // silent in tests
});

afterAll(async () => {
  setDispatchLogger(null);
  await queue.closeQueue();
  await app.close();
  await closeRedis();
  await closeDb();
});

beforeEach(async () => {
  await resetDb();
  await resetRedis();
  resetDispatchMemory();
  addFindRider.mockClear();
});

async function acceptedOrder() {
  const restaurant = await insertRestaurant();
  const order = await insertOrder({ restaurantId: restaurant.id, status: 'ACCEPTED', paymentStatus: 'PAID' });
  const token = tokenFor(app, { id: restaurant.ownerUserId, role: 'restaurant', readOnly: false }, { restaurantId: restaurant.id });
  return { order, token };
}

const markReady = (token: string, orderId: string) =>
  app.inject({ method: 'POST', url: `/api/orders/${orderId}/status`, headers: bearer(token), payload: { status: 'READY' } });

describe('Redis down when an order becomes READY', () => {
  it('the status change still succeeds, the mark is cleared, and the next reconciler run queues it at once', async () => {
    const { order, token } = await acceptedOrder();
    addFindRider.mockImplementationOnce(redisDown);

    const res = await markReady(token, order.id);

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('READY');
    expect(recentlyRequested(order.id)).toBe(false); // not left waiting 60 s

    const result = await reconcileOnce(); // Redis is back (the real add)
    expect(result).toMatchObject({ queued: 1, queueFailed: false });
    expect(addFindRider).toHaveBeenLastCalledWith(
      { orderId: order.id, round: 1, attempt: 0 },
      expect.stringMatching(/^find-rider-/),
      0,
    );
  });

  it('a Redis that does not answer holds the request at most about 2 s', async () => {
    const { order, token } = await acceptedOrder();
    addFindRider.mockImplementationOnce(redisHangs);

    const started = Date.now();
    const res = await markReady(token, order.id);
    const elapsed = Date.now() - started;

    expect(res.statusCode).toBe(200);
    expect(elapsed).toBeGreaterThanOrEqual(1_900);
    expect(elapsed).toBeLessThan(3_500);
    expect(recentlyRequested(order.id)).toBe(false);
  });

  it('a reconciler run stops at the first failed add instead of waiting on every order', async () => {
    for (let i = 0; i < 3; i++) await insertOrder({ status: 'READY' });
    addFindRider.mockImplementation(redisDown);
    try {
      const result = await reconcileOnce();
      expect(result).toMatchObject({ queued: 0, queueFailed: true });
      expect(addFindRider).toHaveBeenCalledTimes(1);
    } finally {
      addFindRider.mockReset();
      const real = await vi.importActual<typeof import('../src/queue/queue.js')>('../src/queue/queue.js');
      addFindRider.mockImplementation(real.addFindRider);
    }
  });
});

describe('Redis down when the server starts', () => {
  it('dispatch starts at once, /health answers, the reconciler gives up within about 2 s, and stop() closes cleanly', async () => {
    const order = await insertOrder({ status: 'READY' });
    addFindRider.mockImplementation(redisHangs); // the queue cannot reach Redis either
    try {
      const started = Date.now();
      // The worker's connection points at a port where nothing listens.
      const dispatch = startDispatch(app.log, { redisUrl: 'redis://127.0.0.1:6390' });
      expect(Date.now() - started).toBeLessThan(200);

      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);

      // The startup reconciler is now waiting on the add for that order, so a second run
      // skips it as recently requested.
      expect(await reconcileOnce()).toMatchObject({ queued: 0, skippedRecent: 1 });
      // After 2 s the add gives up and the mark is cleared...
      await sleep(2_300);
      expect(recentlyRequested(order.id)).toBe(false);
      // ...so the next run tries again at once, and gives up within about 2 s.
      const reconcileStarted = Date.now();
      const result = await reconcileOnce();
      expect(result).toMatchObject({ queued: 0, queueFailed: true });
      expect(Date.now() - reconcileStarted).toBeLessThan(3_500);

      const stopStarted = Date.now();
      await dispatch.stop();
      expect(Date.now() - stopStarted).toBeLessThan(5_000);
    } finally {
      addFindRider.mockReset();
      const real = await vi.importActual<typeof import('../src/queue/queue.js')>('../src/queue/queue.js');
      addFindRider.mockImplementation(real.addFindRider);
    }
  }, 15_000);
});

// The per-process memory of each order's current search (src/modules/dispatch/searches.ts):
// which jobs count as superseded, and that the memory never grows without limit. The clock
// is passed in (nowMs), so "two minutes later" needs no sleeping. No job reaches Redis:
// addFindRider is replaced by a spy that records the job id and does nothing.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { closeDb } from '../src/db/client.js';
import {
  FORGET_AFTER_MS,
  isCurrentSearch,
  pruneSearches,
  REPLACED_KEEP_MS,
  requestSearch,
  searchMemoryForTests,
} from '../src/modules/dispatch/searches.js';
import { runFindRider } from '../src/modules/dispatch/service.js';
import * as queue from '../src/queue/queue.js';
import { findRiderJobId } from '../src/queue/jobs.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { resetDispatchMemory } from './support/dispatch.js';
import { insertOffer, insertOrder, insertRider, insertUser } from './support/factories.js';

vi.mock('../src/queue/queue.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/queue/queue.js')>();
  return { ...real, addFindRider: vi.fn(async () => {}) };
});
const addFindRider = vi.mocked(queue.addFindRider);

/** The job id of the last find-rider job "queued". */
const lastJobId = () => addFindRider.mock.calls.at(-1)![1];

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
  resetDispatchMemory();
  addFindRider.mockClear();
});

const ORDER = '11111111-1111-4111-8111-111111111111';
const T0 = 1_000_000_000_000;

describe('which find-rider jobs are superseded', () => {
  it('only a job this process replaced; the newest job and any job of another process are current', async () => {
    await requestSearch({ orderId: ORDER, round: 1, attempt: 0 }, 0, T0);
    const first = lastJobId();
    await requestSearch({ orderId: ORDER, round: 1, attempt: 1 }, 0, T0 + 1_000);
    const second = lastJobId();

    expect(isCurrentSearch(ORDER, first)).toBe(false); // we replaced it
    expect(isCurrentSearch(ORDER, second)).toBe(true);
    // Queued by the other server during a deploy (never seen here): it must run, or the
    // order would be stranded.
    expect(isCurrentSearch(ORDER, findRiderJobId(ORDER))).toBe(true);
  });

  it('a replaced job id is remembered for 2 minutes, then forgotten at the next request', async () => {
    await requestSearch({ orderId: ORDER, round: 1, attempt: 0 }, 0, T0);
    const first = lastJobId();
    await requestSearch({ orderId: ORDER, round: 1, attempt: 1 }, 0, T0);
    expect(searchMemoryForTests()).toEqual({ orders: 1, replacedIds: 1 });

    await requestSearch({ orderId: ORDER, round: 2, attempt: 0 }, 0, T0 + REPLACED_KEEP_MS + 1);

    // Only the job replaced just now is left; the first one is no longer remembered.
    expect(searchMemoryForTests()).toEqual({ orders: 1, replacedIds: 1 });
    expect(isCurrentSearch(ORDER, first)).toBe(true);
  });

  it('200 requests over an hour (an order waiting long for a rider) keep only the last 2 minutes of ids', async () => {
    const everyMs = 18_000; // 200 x 18 s = 1 hour
    for (let i = 0; i < 200; i++) {
      await requestSearch({ orderId: ORDER, round: 1 + i, attempt: 0 }, 0, T0 + i * everyMs);
    }
    const memory = searchMemoryForTests();
    expect(memory.orders).toBe(1);
    // Ids replaced in the last 2 minutes: 120 s / 18 s, so at most 7.
    expect(memory.replacedIds).toBeLessThanOrEqual(Math.floor(REPLACED_KEEP_MS / everyMs) + 1);
    expect(memory.replacedIds).toBeGreaterThan(0);
  });
});

describe('an order leaves the memory when it no longer needs a search', () => {
  it('after an accept', async () => {
    const order = await insertOrder({ status: 'READY', paymentStatus: 'PAID' });
    const rider = await insertRider();
    const offer = await insertOffer({ orderId: order.id, riderId: rider.id });
    await requestSearch({ orderId: order.id, round: 1, attempt: 0 });
    expect(searchMemoryForTests().orders).toBe(1);

    const res = await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${offer.id}/accept`,
      headers: bearer(tokenFor(app, { id: rider.userId, role: 'rider', readOnly: false }, { riderId: rider.id })),
    });

    expect(res.statusCode).toBe(200);
    expect(searchMemoryForTests().orders).toBe(0);
  });

  it('after a cancel of a READY order', async () => {
    const order = await insertOrder({ status: 'READY', paymentStatus: 'PAID' });
    await requestSearch({ orderId: order.id, round: 1, attempt: 0 });
    const admin = await insertUser({ role: 'admin' });

    const res = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: bearer(tokenFor(app, admin)),
      payload: { status: 'CANCELLED' },
    });

    expect(res.statusCode).toBe(200);
    expect(searchMemoryForTests().orders).toBe(0);
  });

  it('after a find-rider job finds the order no longer READY (cancelled through another process)', async () => {
    const order = await insertOrder({ status: 'CANCELLED' });
    await requestSearch({ orderId: order.id, round: 1, attempt: 0 });

    await runFindRider({ orderId: order.id, round: 1, attempt: 0 }, lastJobId());

    expect(searchMemoryForTests().orders).toBe(0);
  });

  it('pruneSearches drops an entry untouched for 5 minutes and keeps a fresher one', async () => {
    const OTHER = '22222222-2222-4222-8222-222222222222';
    await requestSearch({ orderId: ORDER, round: 1, attempt: 0 }, 0, T0);
    await requestSearch({ orderId: OTHER, round: 1, attempt: 0 }, 0, T0 + 60_000);

    pruneSearches(T0 + FORGET_AFTER_MS + 1);

    expect(searchMemoryForTests().orders).toBe(1);
    // The pruned order's old job now counts as current, as after a restart.
    expect(isCurrentSearch(ORDER, findRiderJobId(ORDER))).toBe(true);
  });
});

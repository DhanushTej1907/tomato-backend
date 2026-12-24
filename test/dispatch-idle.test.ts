// Idle mode: while no rider has pinged for 75 s, dispatch sends Redis and Postgres nothing,
// and the first ping resumes every waiting order. The reconciler ticks every 100 ms here.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { closeDb, db } from '../src/db/client.js';
import { orders } from '../src/db/schema.js';
import { startDispatch, type DispatchHandle } from '../src/modules/dispatch/runner.js';
import { recentlyRequested } from '../src/modules/dispatch/searches.js';
import { runFindRider } from '../src/modules/dispatch/service.js';
import { closeQueue } from '../src/queue/queue.js';
import { closeRedis, redis } from '../src/redis.js';
import { resetDb } from './support/db.js';
import { offersFor, pendingOffer, pingAt, resetDispatchMemory, sleep, waitFor } from './support/dispatch.js';
import { insertOrder, insertRestaurant, insertRider } from './support/factories.js';
import { resetRedis } from './support/redis.js';

let app: App;
let dispatch: DispatchHandle;

beforeAll(async () => {
  app = await buildApp();
  await resetDb();
  await resetRedis();
  resetDispatchMemory(); // no rider has pinged: idle from the start
  dispatch = startDispatch(app.log, { reconcileEveryMs: 100 });
  await sleep(300); // let the startup reconciler run (it finds nothing)
});

afterAll(async () => {
  await dispatch.stop();
  await closeQueue();
  await app.close();
  await closeRedis();
  await closeDb();
});

const readyOrder = async () => insertOrder({ restaurantId: (await insertRestaurant()).id, status: 'READY' });
const findRiderJobs = async () => (await redis.keys('bull:dispatch:find-rider-*')).length;

describe('idle mode', () => {
  it('a search that finds nobody while riders are idle parks the order: no retry is queued', async () => {
    const order = await readyOrder();

    // No mark exists for this order, so this call is its current search.
    await runFindRider({ orderId: order.id, round: 1, attempt: 0 }, 'direct');

    expect(await redis.zcard('bull:dispatch:delayed')).toBe(0); // no retry
    expect(await findRiderJobs()).toBe(0);
    expect(recentlyRequested(order.id)).toBe(false); // the first ping's reconciler will not skip it
    expect(await offersFor(order.id)).toHaveLength(0);
    await db.delete(orders);
  });

  it('the periodic reconciler does nothing while idle, and the first ping resumes the waiting order', async () => {
    const rider = await insertRider();
    const order = await readyOrder(); // READY, but no job queued for it: only the reconciler can find it

    await sleep(600); // six ticks while idle
    expect(await findRiderJobs()).toBe(0);
    expect(await offersFor(order.id)).toHaveLength(0);

    await pingAt(rider.id, 1); // riders are back: worker resumes, reconciler runs at once
    const offer = await waitFor(() => pendingOffer(order.id), 5_000, 'the parked order to be offered');
    expect(offer.riderId).toBe(rider.id);
  });
});

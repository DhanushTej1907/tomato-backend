// `npm run measure:redis -- [idle_seconds]`: counts the Redis commands dispatch sends.
//
// Upstash's free tier bills per command, so this answers two questions with real numbers:
// how many commands does one order cost, and how many does an idle worker send per hour?
// It uses MONITOR, which shows every command the Redis server runs: the ones clients send
// ("top-level") and the ones BullMQ's Lua scripts run inside Redis ("inside Lua").
//
// It runs only against the local test database and test Redis (database 1), set below
// before any app code loads, so it can never touch Neon or Upstash. It empties both, like
// the tests do. Takes about 2 x idle_seconds + 1.5 minutes (default idle_seconds = 300).
import { testEnv } from '../test/support/test-env.js';

Object.assign(process.env, testEnv, { LOG_LEVEL: 'silent', OFFER_TTL_SECONDS: '2' });

const idleSeconds = Number(process.argv[2] ?? 300);
if (!Number.isFinite(idleSeconds) || idleSeconds < 10) {
  console.error('Usage: npm run measure:redis -- [idle_seconds, at least 10]');
  process.exit(1);
}

// Loaded only now, so they read the test settings above.
const { default: Fastify } = await import('fastify');
const { Redis } = await import('ioredis');
const { eq, sql } = await import('drizzle-orm');
const { config } = await import('../src/config.js');
const { closeDb, db } = await import('../src/db/client.js');
const { offers, orders, riders } = await import('../src/db/schema.js');
const { onOrderReady } = await import('../src/modules/dispatch/hooks.js');
const { processJob } = await import('../src/modules/dispatch/service.js');
const { closeQueue } = await import('../src/queue/queue.js');
const { startWorker } = await import('../src/queue/worker.js');
const { closeRedis } = await import('../src/redis.js');
const { resetDb } = await import('../test/support/db.js');
const { pendingOffer, pingAt, resetDispatchMemory, sleep, waitFor } = await import('../test/support/dispatch.js');
const { insertOrder, insertRestaurant, insertRider } = await import('../test/support/factories.js');
const { resetRedis } = await import('../test/support/redis.js');

// ---------- counting ----------

interface Count {
  topLevel: number;
  insideLua: number;
  byCommand: Map<string, number>;
}
let current: Count | null = null;

// monitor() opens a second connection in monitor mode; both are closed at the end.
const monitorBase = new Redis(config.REDIS_URL);
const monitor = await monitorBase.monitor();
monitor.on('monitor', (_time: string, args: string[], source: string, database: string) => {
  if (!current || database !== '1') return;
  const lua = source === 'lua';
  if (lua) current.insideLua++;
  else current.topLevel++;
  if (!lua) {
    const name = (args[0] ?? '?').toUpperCase();
    current.byCommand.set(name, (current.byCommand.get(name) ?? 0) + 1);
  }
});

async function measure(label: string, run: () => Promise<void>): Promise<Count> {
  const count: Count = { topLevel: 0, insideLua: 0, byCommand: new Map() };
  current = count;
  await run();
  await sleep(200); // let the last MONITOR lines arrive
  current = null;
  const top = [...count.byCommand].sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name} ${n}`).join(', ');
  console.log(`\n${label}\n  top-level: ${count.topLevel}  (${top})\n  inside Lua: ${count.insideLua}`);
  return count;
}

/** Plays the accept of Prompt 7B in SQL: the offer is ACCEPTED, the order gets the rider. */
async function accept(orderId: string) {
  const offer = await waitFor(() => pendingOffer(orderId), 10_000, 'an offer');
  await db.update(offers).set({ status: 'ACCEPTED', respondedAt: sql`now()` }).where(eq(offers.id, offer.id));
  await db.update(orders).set({ riderId: offer.riderId, assignedAt: sql`now()` }).where(eq(orders.id, orderId));
  await db.update(riders).set({ activeLoad: sql`${riders.activeLoad} + 1` }).where(eq(riders.id, offer.riderId));
  return offer;
}

const readyOrder = async () => insertOrder({ restaurantId: (await insertRestaurant()).id, status: 'READY' });
const ttlMs = config.OFFER_TTL_SECONDS * 1000;

// ---------- setup ----------

await resetDb();
await resetRedis();
resetDispatchMemory();
const silentLog = Fastify({ logger: false }).log;
const worker = startWorker(processJob, silentLog);
const riderA = await insertRider({ capacity: 5 });
const riderB = await insertRider({ capacity: 5 });
await pingAt(riderA.id, 0.5); // pings are counted separately: 2 commands each
await pingAt(riderB.id, 1);
await sleep(2_000); // the worker connects and settles

console.log(`Counting Redis commands (offer TTL ${config.OFFER_TTL_SECONDS} s, idle windows ${idleSeconds} s)`);

// ---------- one order ----------

const happy = await measure('1. One order: READY -> offer -> accepted -> its timeout job finds nothing to do', async () => {
  const order = await readyOrder();
  await onOrderReady(order.id);
  await accept(order.id);
  await sleep(ttlMs + 1_000); // the offer-timeout job runs and finds the offer closed
});

const missed = await measure('2. One order whose first offer times out: offer A -> expires -> offer B -> accepted', async () => {
  const order = await readyOrder();
  await onOrderReady(order.id);
  // Wait for A's offer to expire and B to be offered, then accept B.
  await waitFor(async () => (await pendingOffer(order.id))?.riderId === riderB.id, 10_000, 'the offer to move to B');
  await accept(order.id);
  await sleep(ttlMs + 1_000);
});

// ---------- idle ----------

const running = await measure(`3. Idle worker, running, ${idleSeconds} s`, async () => {
  await sleep(idleSeconds * 1000);
});

await worker.pause();
console.log('\n(paused; waiting 65 s for the last blocking call to end before counting)');
await sleep(65_000);
const paused = await measure(`4. Idle worker, paused (as when no rider has pinged for 75 s), ${idleSeconds} s`, async () => {
  await sleep(idleSeconds * 1000);
});

const perHour = (count: Count) => Math.round((count.topLevel * 3600) / idleSeconds);
const perHourLua = (count: Count) => Math.round(((count.topLevel + count.insideLua) * 3600) / idleSeconds);
console.log(`
Summary
  one order, happy path:        ${happy.topLevel} top-level, ${happy.topLevel + happy.insideLua} including inside Lua
  one order, one timeout:       ${missed.topLevel} top-level, ${missed.topLevel + missed.insideLua} including inside Lua
  idle worker, running, per h:  ~${perHour(running)} top-level, ~${perHourLua(running)} including inside Lua
  idle worker, paused, per h:   ~${perHour(paused)} top-level, ~${perHourLua(paused)} including inside Lua
  (plus 2 commands per location ping, which dispatch does not send)`);

await worker.close();
await closeQueue();
monitor.disconnect();
monitorBase.disconnect();
await closeRedis();
await closeDb();

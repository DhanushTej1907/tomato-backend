// Many workers dispatching 50 orders at once, with rider bots that accept, decline or ignore
// their offers. Run twice:
//   A. one process with 3 BullMQ workers;
//   B. two real server processes sharing one queue, the database and Redis. Render runs the
//      old and new version side by side for a moment during a deploy, and each process has
//      its own memory (searches.ts, the last ping time). Every request goes to a random one.
// Never two PENDING offers for one order or one rider, never a 500, and no order stranded:
// all 50 must have a rider within 25 s. That is under the reconciler's 60 s "searched
// recently" window, so an order whose search chain died cannot be rescued in time.
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { closeDb, db } from '../src/db/client.js';
import { orders, restaurants, riders } from '../src/db/schema.js';
import { setDispatchLogger } from '../src/modules/dispatch/log.js';
import { processJob } from '../src/modules/dispatch/service.js';
import { closeQueue } from '../src/queue/queue.js';
import { startWorker } from '../src/queue/worker.js';
import { closeRedis } from '../src/redis.js';
import { bearer, tokenFor } from './support/auth.js';
import { resetDb } from './support/db.js';
import { kmNorth, resetDispatchMemory, sleep } from './support/dispatch.js';
import { insertOrder, insertRestaurant, insertRider } from './support/factories.js';
import { expectNoInvariantBreaks, invariantBreaks } from './support/invariants.js';
import { resetRedis } from './support/redis.js';

const ORDERS = 50;
const RIDERS = 30; // capacity 2 each: 60 places for 50 orders, so a late decline cannot strand one by chance
const RESTAURANTS = 5;
const DEADLINE_MS = 25_000;
const BOT_POLL_MS = 200;
const DECLINE_SHARE = 0.15;
const IGNORE_SHARE = 0.1;

let app: App; // signs tokens; in variant A it also serves the requests

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  setDispatchLogger(null);
  await closeQueue();
  await app.close();
  await closeRedis();
  await closeDb();
});

beforeEach(async () => {
  await resetDb();
  await resetRedis();
  resetDispatchMemory();
});

type Restaurant = typeof restaurants.$inferSelect;
type Order = typeof orders.$inferSelect;
type Rider = typeof riders.$inferSelect;

interface Reply {
  status: number;
  body: any;
}
/** Sends one request to the system under test: app.inject in variant A, a random server in B. */
type Send = (method: 'GET' | 'POST', url: string, token: string, payload?: object) => Promise<Reply>;

/** One log line from dispatch: the reason of a decision ("dispatch: OFFERED") or a warning. */
interface LogLine {
  level: string;
  msg: string;
}

function countReasons(lines: LogLine[]) {
  const count = (reason: string) => lines.filter((line) => line.msg === `dispatch: ${reason}`).length;
  return {
    offered: count('OFFERED'),
    superseded: count('SUPERSEDED'),
    riderBusy: count('RIDER_BUSY'),
    alreadyOffered: count('ALREADY_OFFERED'),
    jobsFailed: lines.filter((line) => line.msg === 'dispatch job failed').length,
  };
}

/** The whole scenario; returns what happened, for the assertions and the report. */
async function runScenario(send: Send, serverCount: number) {
  const restaurantList: Restaurant[] = [];
  for (let i = 0; i < RESTAURANTS; i++) restaurantList.push(await insertRestaurant());
  const orderList: Order[] = [];
  for (let i = 0; i < ORDERS; i++) {
    const restaurant = restaurantList[i % RESTAURANTS]!;
    orderList.push(await insertOrder({ restaurantId: restaurant.id, status: 'ACCEPTED', paymentStatus: 'PAID' }));
  }
  const riderList: Rider[] = [];
  for (let i = 0; i < RIDERS; i++) riderList.push(await insertRider({ capacity: 2 }));

  const riderToken = (rider: Rider) =>
    tokenFor(app, { id: rider.userId, role: 'rider', readOnly: false }, { riderId: rider.id });
  const restaurantToken = (restaurant: Restaurant) =>
    tokenFor(app, { id: restaurant.ownerUserId, role: 'restaurant', readOnly: false }, { restaurantId: restaurant.id });

  const unexpected: string[] = [];
  const expectStatus = (what: string, reply: Reply, allowed: number[]) => {
    if (!allowed.includes(reply.status)) unexpected.push(`${what}: ${reply.status} ${JSON.stringify(reply.body)}`);
  };

  // Every rider pings once per server (within 2 km of the restaurants), so each process
  // knows riders are active and wakes its worker.
  for (const rider of riderList) {
    const point = kmNorth(Math.random() * 2);
    for (let s = 0; s < serverCount; s++) {
      expectStatus('ping', await send('POST', `/api/riders/${rider.id}/location`, riderToken(rider), point), [202]);
    }
  }

  let stop = false;
  // Samples the two "at once" rules every 50 ms while dispatch runs.
  const worstSeen = { pendingPerOrder: 0, pendingPerRider: 0 };
  const sampler = (async () => {
    while (!stop) {
      const breaks = await invariantBreaks();
      worstSeen.pendingPerOrder = Math.max(worstSeen.pendingPerOrder, breaks.pendingPerOrder);
      worstSeen.pendingPerRider = Math.max(worstSeen.pendingPerRider, breaks.pendingPerRider);
      await sleep(50);
    }
  })();

  const bots = { accepted: 0, acceptRefused: 0, declined: 0, ignored: 0 };
  const botLoops = riderList.map(async (rider) => {
    const token = riderToken(rider);
    const answered = new Set<string>();
    while (!stop) {
      const list = await send('GET', `/api/riders/${rider.id}/offers`, token);
      expectStatus('GET offers', list, [200]);
      for (const { offer_id: offerId } of list.body?.offers ?? []) {
        if (answered.has(offerId)) continue;
        answered.add(offerId);
        const roll = Math.random();
        if (roll < IGNORE_SHARE) {
          bots.ignored++; // left to expire after OFFER_TTL_SECONDS (2 s in tests)
        } else if (roll < IGNORE_SHARE + DECLINE_SHARE) {
          const res = await send('POST', `/api/riders/${rider.id}/offers/${offerId}/decline`, token);
          expectStatus('decline', res, [200, 409]);
          if (res.status === 200) bots.declined++;
        } else {
          const res = await send('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, token);
          // 409 is fine: the offer timed out a moment before.
          expectStatus('accept', res, [200, 409]);
          if (res.status === 200) bots.accepted++;
          else bots.acceptRefused++;
        }
      }
      await sleep(BOT_POLL_MS);
    }
  });

  // All 50 become READY at once, each through a random server: the real hook queues the search.
  const started = Date.now();
  await Promise.all(
    orderList.map(async (order) => {
      const restaurant = restaurantList.find((r) => r.id === order.restaurantId)!;
      const res = await send('POST', `/api/orders/${order.id}/status`, restaurantToken(restaurant), { status: 'READY' });
      expectStatus('READY', res, [200]);
    }),
  );

  let assigned = 0;
  while (Date.now() - started < DEADLINE_MS) {
    const result = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM orders WHERE rider_id IS NOT NULL`,
    );
    assigned = result.rows[0]!.count;
    if (assigned === ORDERS) break;
    await sleep(200);
  }
  const elapsedMs = Date.now() - started;
  stop = true;
  await Promise.all([sampler, ...botLoops]);

  // For the failure message: what each unassigned order looks like.
  const stranded = await db.execute<{ id: string; status: string; offers: string | null }>(sql`
    SELECT orders.id, orders.status,
           (SELECT string_agg(offers.status::text, ',' ORDER BY offers.created_at) FROM offers WHERE offers.order_id = orders.id) AS offers
    FROM orders WHERE rider_id IS NULL`);

  return { assigned, elapsedMs, worstSeen, bots, unexpected, stranded: stranded.rows };
}

async function expectScenarioPassed(result: Awaited<ReturnType<typeof runScenario>>) {
  expect(result.unexpected, 'unexpected HTTP answers').toEqual([]);
  expect(result.worstSeen, 'two PENDING offers at once').toEqual({ pendingPerOrder: 0, pendingPerRider: 0 });
  expect(result.stranded, `orders without a rider after ${DEADLINE_MS / 1000} s`).toEqual([]);
  expect(result.assigned).toBe(ORDERS);
  // Every rider within capacity, and active_load equal to the open orders.
  const over = await db.select().from(riders).where(sql`${riders.activeLoad} > ${riders.capacity}`);
  expect(over).toEqual([]);
  await expectNoInvariantBreaks();
}

/** A logger that only records what dispatch says, for variant A. */
function recordingLogger(lines: LogLine[]): FastifyBaseLogger {
  const record = (level: string) => (fieldsOrMsg: unknown, msg?: string) => {
    lines.push({ level, msg: typeof fieldsOrMsg === 'string' ? fieldsOrMsg : (msg ?? '') });
  };
  const logger = {
    level: 'info',
    fatal: record('fatal'),
    error: record('error'),
    warn: record('warn'),
    info: record('info'),
    debug: () => {},
    trace: () => {},
    silent: () => {},
    child: () => logger,
  };
  return logger as unknown as FastifyBaseLogger;
}

describe('several workers and 50 READY orders', () => {
  it('A. one process, 3 workers: every order assigned, never two PENDING offers at once', async () => {
    const lines: LogLine[] = [];
    const log = recordingLogger(lines);
    setDispatchLogger(log);
    const workers = [startWorker(processJob, log), startWorker(processJob, log), startWorker(processJob, log)];
    try {
      const send: Send = async (method, url, token, payload) => {
        const res = await app.inject({ method, url, headers: bearer(token), payload });
        return { status: res.statusCode, body: res.body ? res.json() : null };
      };
      const result = await runScenario(send, 1);
      console.info('[race] one process, 3 workers:', {
        elapsedMs: result.elapsedMs,
        ...result.bots,
        ...countReasons(lines),
      });
      await expectScenarioPassed(result);
      expect(countReasons(lines).jobsFailed).toBe(0);
    } finally {
      await Promise.all(workers.map((worker) => worker.close()));
      setDispatchLogger(null);
    }
  }, 60_000);

  describe('B. two server processes sharing one queue', () => {
    const servers: { base: string; child: ChildProcess; lines: LogLine[]; stderr: string[] }[] = [];

    beforeAll(async () => {
      for (let i = 0; i < 2; i++) servers.push(await startServer());
    }, 60_000);

    afterAll(async () => {
      await Promise.all(servers.map((server) => stopServer(server.child)));
    });

    it('every order assigned, never two PENDING offers at once, no order stranded', async () => {
      const send: Send = async (method, url, token, payload) => {
        const server = servers[Math.floor(Math.random() * servers.length)]!;
        const res = await fetch(server.base + url, {
          method,
          headers: { ...bearer(token), ...(payload ? { 'content-type': 'application/json' } : {}) },
          body: payload ? JSON.stringify(payload) : undefined,
        });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : null };
      };
      const result = await runScenario(send, servers.length);
      console.info('[race] two processes:', {
        elapsedMs: result.elapsedMs,
        ...result.bots,
        perProcess: servers.map((server) => countReasons(server.lines)),
      });
      await expectScenarioPassed(result);
      for (const server of servers) {
        expect(countReasons(server.lines).jobsFailed, server.stderr.join('\n')).toBe(0);
      }
    }, 60_000);
  });
});

/** A free TCP port on this machine, for a child server. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

/**
 * Starts `node --import tsx src/server.ts` (the real server: API, worker, reconciler) with
 * the test settings, and waits until /health answers. Its JSON log lines are collected.
 */
async function startServer() {
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    env: {
      ...process.env, // the test settings from test-env.ts: test database, Redis db 1, short timings
      PORT: String(port),
      HOST: '127.0.0.1',
      LOG_LEVEL: 'info',
      // The bots send a few hundred requests a second from one IP; limits are not under test here.
      RATE_LIMIT_USER: '100000',
      RATE_LIMIT_IP: '100000',
      RATE_LIMIT_LOCATION: '100000',
      RATE_LIMIT_ORDERS: '100000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines: LogLine[] = [];
  const stderr: string[] = [];
  createInterface({ input: child.stdout! }).on('line', (text) => {
    try {
      const entry = JSON.parse(text) as { level: number; msg: string };
      lines.push({ level: String(entry.level), msg: entry.msg });
    } catch {
      // Not a log line.
    }
  });
  createInterface({ input: child.stderr! }).on('line', (text) => stderr.push(text));

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`Server exited during startup:\n${stderr.join('\n')}`);
    try {
      if ((await fetch(`${base}/health`)).ok) break;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) {
      child.kill();
      throw new Error(`Server did not answer /health within 30 s:\n${stderr.join('\n')}`);
    }
    await sleep(200);
  }
  return { base, child, lines, stderr };
}

async function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await exited;
}


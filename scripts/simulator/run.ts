// One simulation from start to finish: create the actors, place orders at a steady rate,
// let the riders work, stop, read every order back and return the numbers.
import { randomUUID } from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { haversineKm, randomPointNear, type Point } from '../../src/lib/geo.js';
import { signPayload } from '../../src/modules/payments/signature.js';
import { createApi, sleep, succeeded, type Api, type Reply, type ReplyCount, type Reset } from './api.js';
import { Ledger, type FinalCheck, type FinalOrder } from './ledger.js';
import { offerLoop, pingLoop, type Rider, type RiderWorld } from './riders.js';
import { finishStreams, watchOrder, type StreamResult, type WatchedOrder } from './tracking.js';

export const RESTAURANTS = 10;
export const RIDER_CAPACITY = 2;
export const WATCHED_ORDERS = 5;
const CITY_RADIUS_KM = 2; // riders and pickups start within this distance of the centre
const DROP_WITHIN_KM = 3;
const WATCHED_DROP_AT_LEAST_KM = 2.5; // far enough for several pings on the way
const READS_AT_ONCE = 20;

export interface SimulationOptions {
  baseUrl: string;
  orders: number;
  riders: number;
  customers: number;
  /** The orders arrive evenly over this many seconds. */
  durationS: number;
  /** Everything stops after this many seconds, delivered or not. */
  limitS: number;
  speed: number;
  ignoreRate: number;
  /** 5 s and 2 s on the command line; the test uses shorter ones. */
  pingEveryMs: number;
  pollEveryMs: number;
  webhookSecret: string;
  /** The server's EVAL_KEY, if it has one. */
  evalKey?: string | undefined;
}

export interface Signals {
  /** Stop the run early, but still verify and report (first Ctrl+C). */
  stop: AbortSignal;
  /** Skip the rest and report what we have (second Ctrl+C). */
  hurry: AbortSignal;
}

export interface SimulationResult {
  options: Omit<SimulationOptions, 'webhookSecret' | 'evalKey'>;
  endedBecause: 'all orders delivered' | 'no order left that could be delivered' | 'time limit' | 'interrupted';
  /** Why orders could not be delivered: "payment webhook: 400 INVALID_SIGNATURE" -> how many. */
  stuck: Map<string, number>;
  startMs: number;
  elapsedS: number;
  ledger: Ledger;
  /** null: verification was skipped, so nothing is proven. */
  finalCheck: FinalCheck | null;
  finalOrders: Map<string, FinalOrder | null>;
  streams: StreamResult[];
  replies: ReplyCount[];
  resets: Reset[];
  offersIgnored: number;
  lateAcceptsRefused: number;
  offersFromOlderRuns: number;
  kmDriven: number;
  batchesDriven: number;
  /** Unassigned orders cancelled after the check, so they do not disturb the next run. */
  cancelledAfterwards: number;
}

interface Actors {
  riders: { id: string; token: string; capacity: number }[];
  restaurants: { id: string; token: string }[];
  customers: { id: string; token: string }[];
}

export async function runSimulation(
  options: SimulationOptions,
  signals: Signals,
  log: (line: string) => void = () => {},
): Promise<SimulationResult> {
  // Both secrets are taken out here, so the result and the report never hold them.
  const { baseUrl, orders, webhookSecret, evalKey: _evalKey, ...rest } = options;
  const api = createApi(baseUrl);

  // A free Render server that sleeps needs up to a minute to wake up.
  const health = await api.call('health', 'GET', '/health', { timeoutMs: 90_000 });
  if (!succeeded(health)) throw new Error(`The server at ${baseUrl} does not answer /health. Is it running (npm run dev)?`);

  // Every run is a new city somewhere else. Riders are only offered orders within 8 km, so
  // orders left waiting by older runs never reach our riders, and riders of a run that ended
  // seconds ago (still "online" for 60 s) never get our offers.
  const centre: Point = { lat: 8 + Math.random() * 22, lng: 70 + Math.random() * 18 };
  const actors = await createActors(api, options, centre);
  log(`City centre ${centre.lat.toFixed(3)}, ${centre.lng.toFixed(3)}: ${actors.riders.length} riders, ${actors.restaurants.length} restaurants, ${actors.customers.length} customers`);

  const pickups = await findPickups(api, actors);

  const finished = new AbortController();
  const timeLimit = new AbortController();
  const stop = AbortSignal.any([finished.signal, timeLimit.signal, signals.stop, signals.hurry]);
  // Hundreds of waits listen to this signal; without this Node warns about a possible leak.
  setMaxListeners(0, stop);

  const ledger = new Ledger(new Map(actors.riders.map((rider) => [rider.id, rider.capacity])));
  // Orders that can no longer be delivered -> why. One order counts once, with its first reason.
  const stuckOrders = new Map<string, string>();
  function giveUp(orderId: string, step: string, reply: Reply): void {
    if (!stuckOrders.has(orderId)) stuckOrders.set(orderId, `${step}: ${reply.status || 'no reply'} ${reply.code}`);
  }
  // An order whose READY got no answer may still be delivered. It is then not stuck after all.
  const stillStuck = () => [...stuckOrders].filter(([orderId]) => (ledger.orders.get(orderId)?.deliveredAtMs ?? null) === null);

  const world: RiderWorld = {
    api,
    giveUp,
    ledger,
    stop,
    speed: options.speed,
    ignoreRate: options.ignoreRate,
    pingEveryMs: options.pingEveryMs,
    pollEveryMs: options.pollEveryMs,
    trips: new Map(),
    watched: new Map<string, WatchedOrder>(),
    offersFromOlderRuns: 0,
    offersIgnored: 0,
    lateAcceptsRefused: 0,
    kmDriven: 0,
    batchesDriven: 0,
  };
  const riders: Rider[] = actors.riders.map(({ id, token }) => {
    const home = randomPointNear(centre, CITY_RADIUS_KM);
    return { id, token, leg: { from: home, to: home, startMs: 0, endMs: 0 }, toDeliver: [], batchedWithPrevious: new Set(), pickedUp: new Set(), driving: null, ignored: new Map() };
  });

  const work: Promise<void>[] = [];
  riders.forEach((rider, i) => {
    work.push(pingLoop(world, rider, (i * options.pingEveryMs) / riders.length));
    work.push(offerLoop(world, rider, (i * options.pollEveryMs) / riders.length));
  });
  // One full round of pings first, so every rider is where the simulator thinks they are.
  await sleep(options.pingEveryMs, stop);

  const startMs = Date.now();
  const limitTimer = setTimeout(() => timeLimit.abort(), options.limitS * 1_000);
  const customerTokens = new Map<string, string>();
  const restaurantTokens = new Map<string, string>();

  async function placeOrder(i: number): Promise<void> {
    await sleep(startMs + (i * options.durationS * 1_000) / orders - Date.now(), stop);
    if (stop.aborted) return;
    const customer = actors.customers[i % actors.customers.length]!;
    const r = i % actors.restaurants.length;
    const restaurant = actors.restaurants[r]!;
    // Watch 5 orders, spread over the run.
    const watch = i % Math.ceil(orders / WATCHED_ORDERS) === 0;
    let drop: Point;
    do drop = randomPointNear(pickups[r]!, DROP_WITHIN_KM);
    while (watch && haversineKm(pickups[r]!, drop) < WATCHED_DROP_AT_LEAST_KM);

    const created = await api.call('create order', 'POST', '/api/orders', {
      token: customer.token,
      headers: { 'idempotency-key': randomUUID() },
      body: { restaurant_id: restaurant.id, items: [{ name: 'Simulated Dosa', qty: 1, price: 120.5 }], drop },
    });
    if (!succeeded(created)) return giveUp(`not created ${i}`, 'create order', created);
    const orderId: string = created.body.id;
    ledger.orderCreated(orderId);
    world.trips.set(orderId, { pickup: pickups[r]!, drop });
    customerTokens.set(orderId, customer.token);
    restaurantTokens.set(orderId, restaurant.token);
    if (watch) world.watched.set(orderId, await watchOrder(baseUrl, orderId, customer.token));

    if (stop.aborted) return;
    const paid = await pay(api, webhookSecret, orderId, created.body.total);
    if (!succeeded(paid)) return giveUp(orderId, 'payment webhook', paid);

    if (stop.aborted) return;
    ledger.readySent(orderId, Date.now());
    const ready = await api.call('READY', 'POST', `/api/orders/${orderId}/status`, {
      token: restaurant.token,
      body: { status: 'READY' },
    });
    if (!succeeded(ready)) giveUp(orderId, 'READY', ready);
  }
  const placing = Promise.all(Array.from({ length: orders }, (_, i) => placeOrder(i))).then(() => {});

  // Watch the progress until everything is delivered or something stops the run.
  let nextLogMs = startMs + 10_000;
  while (!stop.aborted) {
    if (ledger.deliveredCount() + stillStuck().length >= orders) finished.abort();
    if (Date.now() >= nextLogMs) {
      nextLogMs += 10_000;
      const seconds = Math.round((Date.now() - startMs) / 1_000);
      log(`${String(seconds).padStart(4)} s: ${ledger.orders.size} placed, ${ledger.deliveredCount()} delivered`);
    }
    await sleep(100, stop);
  }
  clearTimeout(limitTimer);
  const elapsedS = (Date.now() - startMs) / 1_000;
  const interrupted = signals.stop.aborted || signals.hurry.aborted;
  const endedBecause = interrupted
    ? 'interrupted'
    : timeLimit.signal.aborted
      ? 'time limit'
      : ledger.deliveredCount() >= orders
        ? 'all orders delivered'
        : 'no order left that could be delivered';
  log(`Stopped after ${elapsedS.toFixed(1)} s (${endedBecause}). Reading every order back...`);

  const finalOrders = new Map<string, FinalOrder | null>();
  let finalCheck: FinalCheck | null = null;
  let cancelledAfterwards = 0;
  let streams: StreamResult[] = [];

  async function verify(): Promise<void> {
    // Let requests that are still open finish (15 s at most), so nothing changes while we read.
    await Promise.all([placing, ...work]);
    await Promise.all(riders.map((rider) => rider.driving));
    streams = await finishStreams([...world.watched.values()], (id) => ledger.orders.get(id)!.deliveredAtMs !== null);

    await forEachOf([...ledger.orders.keys()], async (orderId) => {
      const reply = await api.callRetryingReset('read order', 'GET', `/api/orders/${orderId}`, { token: customerTokens.get(orderId)! });
      finalOrders.set(orderId, succeeded(reply) ? { status: reply.body.status, riderId: reply.body.rider_id, batchId: reply.body.batch_id } : null);
    });
    finalCheck = ledger.checkFinal(finalOrders);

    // Only after the check: withdraw our orders that no rider took, or the server would keep
    // searching for riders for them during the next run.
    const unassigned = [...finalOrders].filter(([, final]) => final && !final.riderId && final.status !== 'CANCELLED');
    await forEachOf(unassigned, async ([orderId]) => {
      const reply = await api.call('cancel leftover', 'POST', `/api/orders/${orderId}/status`, {
        token: restaurantTokens.get(orderId)!,
        body: { status: 'CANCELLED' },
      });
      if (succeeded(reply)) cancelledAfterwards++;
    });
  }
  // A second Ctrl+C ends the wait; finalCheck is then still null.
  await Promise.race([verify(), aborted(signals.hurry)]);

  const stuck = new Map<string, number>();
  for (const [, reason] of stillStuck()) stuck.set(reason, (stuck.get(reason) ?? 0) + 1);

  return {
    options: { baseUrl, orders, ...rest },
    endedBecause,
    stuck,
    startMs,
    elapsedS,
    ledger,
    finalCheck,
    finalOrders,
    streams,
    replies: api.counts(),
    resets: api.resets(),
    offersIgnored: world.offersIgnored,
    lateAcceptsRefused: world.lateAcceptsRefused,
    offersFromOlderRuns: world.offersFromOlderRuns,
    kmDriven: world.kmDriven,
    batchesDriven: world.batchesDriven,
    cancelledAfterwards,
  };
}

async function createActors(api: Api, options: SimulationOptions, near: Point): Promise<Actors> {
  const reply = await api.call('create actors', 'POST', '/api/eval/actors', {
    headers: options.evalKey ? { 'x-eval-key': options.evalKey } : {},
    body: { riders: options.riders, restaurants: RESTAURANTS, customers: options.customers, near, rider_capacity: RIDER_CAPACITY },
    timeoutMs: 30_000,
  });
  if (reply.status === 404) throw new Error('POST /api/eval/actors answered 404: start the server with EVAL_ENABLED=true');
  if (reply.status === 401) throw new Error('POST /api/eval/actors answered 401: EVAL_KEY in .env is not the one the server has');
  if (!succeeded(reply)) throw new Error(`POST /api/eval/actors failed: ${reply.status} ${reply.code}`);
  return reply.body;
}

/**
 * Where the restaurants really are. Only an order says so (`pickup`), so place one test order at
 * each restaurant, read it and cancel it. This happens before the clock starts.
 */
async function findPickups(api: Api, actors: Actors): Promise<Point[]> {
  const { token } = actors.customers[0]!;
  return Promise.all(
    actors.restaurants.map(async (restaurant) => {
      const created = await api.call('test order', 'POST', '/api/orders', {
        token,
        headers: { 'idempotency-key': randomUUID() },
        body: { restaurant_id: restaurant.id },
      });
      if (!succeeded(created)) throw new Error(`could not place a test order: ${created.status} ${created.code}`);
      const path = `/api/orders/${created.body.id}`;
      const read = await api.call('test order', 'GET', path, { token });
      await api.call('test order', 'POST', `${path}/status`, { token, body: { status: 'CANCELLED' } });
      if (!read.body?.pickup) throw new Error('GET /api/orders/:id gives no pickup point: the server runs an older version');
      return read.body.pickup;
    }),
  );
}

/** Plays the payment provider, like scripts/pay.ts. */
function pay(api: Api, secret: string, orderId: string, amount: number) {
  const body = JSON.stringify({
    id: `evt_sim_${randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  });
  return api.call('payment webhook', 'POST', '/api/payments/webhook', {
    headers: { 'x-signature': signPayload(secret, body, Math.floor(Date.now() / 1_000)) },
    body,
  });
}

/** Runs `task` for every item, 20 at a time. */
async function forEachOf<T>(items: T[], task: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  async function worker(): Promise<void> {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await task(item);
  }
  await Promise.all(Array.from({ length: READS_AT_ONCE }, worker));
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

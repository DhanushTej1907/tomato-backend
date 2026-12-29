// The tracking stream and hub without HTTP: a recorder stands in for the response, and the
// snapshot reads are functions the test controls. That makes the timing cases exact: news
// arriving while the snapshot loads, a client leaving mid-load, a failed load.
import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, pool } from '../src/db/client.js';
import { announceOrder, events } from '../src/events.js';
import { recordPing } from '../src/modules/riders/location.js';
import { closeAllStreams, openStream, trackingStatsForTests, type SnapshotLoaders } from '../src/modules/tracking/hub.js';
import { MAX_UNSENT_BYTES, sseOut, type SseOut } from '../src/modules/tracking/sse.js';
import { TrackStream } from '../src/modules/tracking/stream.js';
import { mergeOrder, type OrderFacts, type TrackState } from '../src/modules/tracking/view.js';
import { closeRedis } from '../src/redis.js';
import { resetRedis } from './support/redis.js';

const RESTAURANT = { lat: 12.9716, lng: 77.5946 };
const DROP = { lat: RESTAURANT.lat - 3 / 111.2, lng: RESTAURANT.lng };

/** An SseOut that records what would have been sent. */
function recorder() {
  const sent: { event: string; data: any }[] = [];
  const out: SseOut & { closed: boolean } = {
    closed: false,
    send: (event, data) => void sent.push({ event, data }),
    close() {
      out.closed = true;
    },
  };
  return { out, sent, names: () => sent.map((s) => s.event) };
}

function facts(fields: Partial<OrderFacts> = {}): OrderFacts {
  return { orderId: randomUUID(), status: 'READY', riderId: null, restaurant: RESTAURANT, drop: DROP, mate: null, ...fields };
}

/** Loaders that answer at once with these facts and positions. */
function loadersFor(order: OrderFacts, positions: Awaited<ReturnType<SnapshotLoaders['positions']>> = new Map()): SnapshotLoaders {
  return {
    orderFacts: async () => new Map([[order.orderId, { ...order }]]),
    positions: async () => positions,
  };
}

/** A promise the test resolves or rejects when it chooses. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function expectHubEmpty() {
  expect(trackingStatsForTests()).toEqual({ streams: 0, orders: 0, riders: 0, heartbeatRunning: false });
  expect(events.listenerCount('orderUpdated')).toBe(0);
  expect(events.listenerCount('riderMoved')).toBe(0);
}

beforeEach(resetRedis);

afterEach(() => {
  closeAllStreams();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeRedis();
  await closeDb();
});

describe('snapshot, then the news that arrived while it loaded', () => {
  it('sends a change announced during the snapshot read right after the snapshot', async () => {
    const riderId = randomUUID();
    const order = facts({ status: 'READY', riderId });
    const { out, sent, names } = recorder();
    const stream = new TrackStream(order.orderId, out);

    await openStream(stream, {
      orderFacts: async () => {
        // While "Postgres" is being read, the rider picks the order up and it is announced.
        announceOrder({ id: order.orderId, status: 'PICKED_UP', riderId });
        // The read itself still returns the older row.
        return new Map([[order.orderId, { ...order }]]);
      },
      positions: async () => new Map(),
    });

    expect(names()).toEqual(['snapshot', 'status']);
    expect(sent[0]!.data.status).toBe('READY');
    expect(sent[1]!.data.status).toBe('PICKED_UP');
  });

  it('sends nothing for news the snapshot already includes, or older news', async () => {
    const riderId = randomUUID();
    const order = facts({ status: 'PICKED_UP', riderId });
    const { out, names } = recorder();
    const stream = new TrackStream(order.orderId, out);

    await openStream(stream, {
      orderFacts: async () => {
        // Announced before the read, so the read already shows it.
        announceOrder({ id: order.orderId, status: 'PICKED_UP', riderId });
        return new Map([[order.orderId, { ...order }]]);
      },
      positions: async () => new Map(),
    });
    // An old announcement arriving late (two requests finishing out of order).
    announceOrder({ id: order.orderId, status: 'READY', riderId });

    expect(names()).toEqual(['snapshot']);
  });

  it('holds a ping that arrives between the order read and the snapshot', async () => {
    const riderId = randomUUID();
    const order = facts({ status: 'READY', riderId });
    const { out, sent, names } = recorder();
    const stream = new TrackStream(order.orderId, out);

    await openStream(stream, {
      orderFacts: async () => new Map([[order.orderId, { ...order }]]),
      positions: async () => {
        // The rider pings after Redis was read but before the snapshot is sent.
        events.emit('riderMoved', { riderId, lat: RESTAURANT.lat, lng: RESTAURANT.lng, atMs: Date.now() });
        return new Map();
      },
    });

    expect(names()).toEqual(['snapshot', 'location', 'eta']);
    expect(sent[0]!.data.rider.location_status).toBe('UNKNOWN');
    expect(sent[1]!.data.rider.location_status).toBe('LIVE');
  });
});

describe('leaving and failing cleanly', () => {
  it('a client who leaves while the snapshot loads leaves nothing behind', async () => {
    const riderId = randomUUID();
    const order = facts({ status: 'READY', riderId });
    const { out, sent } = recorder();
    const stream = new TrackStream(order.orderId, out);
    const read = deferred<Map<string, OrderFacts>>();

    const opening = openStream(stream, { orderFacts: () => read.promise, positions: async () => new Map() });
    expect(trackingStatsForTests().streams).toBe(1);

    // The client hangs up (routes.ts calls close() on the response's 'close').
    stream.close();
    // News for it now goes nowhere.
    announceOrder({ id: order.orderId, status: 'READY', riderId });
    // The read finishes after the client left.
    read.resolve(new Map([[order.orderId, { ...order }]]));
    await opening;

    expect(sent).toEqual([]);
    expectHubEmpty();
  });

  it('a failed snapshot read closes the stream and leaves nothing behind', async () => {
    const order = facts();
    const { out, sent } = recorder();
    const stream = new TrackStream(order.orderId, out);

    await openStream(stream, {
      orderFacts: async () => {
        throw new Error('connection terminated');
      },
      positions: async () => new Map(),
    });

    expect(sent).toEqual([]);
    expect(out.closed).toBe(true);
    expectHubEmpty();
  });

  it('a finished order sends its snapshot and closes', async () => {
    const order = facts({ status: 'DELIVERED', riderId: randomUUID() });
    const { out, sent, names } = recorder();

    await openStream(new TrackStream(order.orderId, out), loadersFor(order));

    expect(names()).toEqual(['snapshot']);
    expect(sent[0]!.data.rider).toBeNull();
    expect(out.closed).toBe(true);
    expectHubEmpty();
  });

  it('a final status is the last event, without the rider, and closes the stream', async () => {
    const riderId = randomUUID();
    const order = facts({ status: 'PICKED_UP', riderId });
    const { out, sent, names } = recorder();

    await openStream(new TrackStream(order.orderId, out), loadersFor(order));
    announceOrder({ id: order.orderId, status: 'DELIVERED', riderId });
    // Pings after delivery are not forwarded.
    events.emit('riderMoved', { riderId, lat: DROP.lat, lng: DROP.lng, atMs: Date.now() });

    expect(names()).toEqual(['snapshot', 'status']);
    expect(sent[1]!.data).toMatchObject({ status: 'DELIVERED' });
    expect(out.closed).toBe(true);
    expectHubEmpty();
  });
});

describe('location over time', () => {
  it('a position that goes stale is sent again as stale, with a stale ETA', async () => {
    const riderId = randomUUID();
    const order = facts({ status: 'READY', riderId });
    const now = Date.now();
    const pingedAt = now - 59_000;
    const { out, sent, names } = recorder();
    const stream = new TrackStream(order.orderId, out);

    await openStream(stream, loadersFor(order, new Map([[riderId, { ...RESTAURANT, lastSeenMs: pingedAt, online: true }]])));
    expect(sent[0]!.data.rider.location_status).toBe('LIVE');

    // Two seconds later the ping is over 60 s old.
    stream.heartbeat(now + 2_000);

    expect(names()).toEqual(['snapshot', 'location', 'eta', 'heartbeat']);
    expect(sent[1]!.data.rider).toMatchObject({
      location_status: 'STALE',
      location: { stale: true, updated_at: new Date(pingedAt).toISOString() },
    });
    expect(sent[2]!.data.eta).toMatchObject({ stale: true });
  });

  it('a ping reaches the stream without any Postgres query', async () => {
    // Only setInterval is faked, so the heartbeat (which does read Postgres) cannot fire
    // during the check. Redis and Postgres keep their real timers.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const riderId = randomUUID();
    const order = facts({ status: 'READY', riderId });
    const { out, names } = recorder();
    await openStream(new TrackStream(order.orderId, out), loadersFor(order));
    const querySpy = vi.spyOn(pool, 'query');

    await recordPing(riderId, RESTAURANT.lat, RESTAURANT.lng);

    expect(names()).toEqual(['snapshot', 'location', 'eta']);
    expect(querySpy).not.toHaveBeenCalled();
  });
});

describe('mergeOrder: never moves backwards', () => {
  const state = (fields: Partial<TrackState>): TrackState => ({
    ...facts(),
    position: null,
    positionUnavailable: false,
    ...fields,
  });

  it('takes a later status and a newly assigned rider, and ignores anything older', () => {
    const s = state({ status: 'READY', riderId: null });
    expect(mergeOrder(s, { status: 'READY', riderId: 'r1' })).toBe(true);
    expect(mergeOrder(s, { status: 'READY', riderId: null })).toBe(false);
    expect(s.riderId).toBe('r1');
    expect(mergeOrder(s, { status: 'PICKED_UP', riderId: 'r1' })).toBe(true);
    expect(mergeOrder(s, { status: 'READY', riderId: 'r1' })).toBe(false);
    expect(mergeOrder(s, { status: 'DELIVERED', riderId: 'r1' })).toBe(true);
    // DELIVERED and CANCELLED are both final: one never replaces the other.
    expect(mergeOrder(s, { status: 'CANCELLED', riderId: 'r1' })).toBe(false);
    expect(s.status).toBe('DELIVERED');
  });
});

describe('sseOut: a slow client is dropped', () => {
  function fakeResponse(writableLength: number) {
    return {
      writableEnded: false,
      destroyed: false,
      writableLength,
      write: vi.fn(),
      end: vi.fn(),
      destroy: vi.fn(),
    };
  }
  const log = { warn: vi.fn() } as unknown as FastifyBaseLogger;

  it('destroys the connection once more than 64 KB wait unread', () => {
    const res = fakeResponse(MAX_UNSENT_BYTES + 1);
    sseOut(res as unknown as ServerResponse, log).send('location', { order_id: 'x' });
    expect(res.write).toHaveBeenCalledWith('event: location\ndata: {"order_id":"x"}\n\n');
    expect(res.destroy).toHaveBeenCalled();
  });

  it('keeps a client that reads in time', () => {
    const res = fakeResponse(100);
    sseOut(res as unknown as ServerResponse, log).send('heartbeat', { at: 'now' });
    expect(res.destroy).not.toHaveBeenCalled();
  });
});

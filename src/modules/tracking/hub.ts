// The tracking hub: a switchboard in memory that passes each announcement to the open
// streams that care about it. Two lists:
//   streamsByOrder  order id -> streams watching that order
//   streamsByRider  rider id -> streams whose order that rider carries
// A ping is looked up in streamsByRider, so it reaches its watchers without a Postgres
// query (CLAUDE.md rule 5).
//
// It listens to the event bus and runs the heartbeat timer only while at least one stream
// is open. With no stream open it does nothing, so Neon and Upstash can sleep.
//
// The bus is per process, and during a Render deploy two servers run for a while: a change
// made on the other one is never announced here. So each heartbeat re-reads every watched
// order (one query, two if any is in a batch) and rider position (one Redis pipeline) and sends what was missed.
import type { FastifyBaseLogger } from 'fastify';
import { config } from '../../config.js';
import { events, type BatchFormed, type OrderUpdate, type RiderMove } from '../../events.js';
import type { TrackStream } from './stream.js';
import { assignedRiderId, loadOrderFacts, loadPositions, toKnownPosition, type OrderFacts } from './view.js';

let logger: FastifyBaseLogger | null = null;

/** The hub runs outside requests, so it gets the app's logger at startup (routes.ts). */
export function setTrackingLogger(log: FastifyBaseLogger): void {
  logger = log;
}

function warn(fields: Record<string, unknown>, message: string): void {
  if (logger) logger.warn(fields, message);
  else console.warn(message, fields);
}

const allStreams = new Set<TrackStream>();
const streamsByOrder = new Map<string, Set<TrackStream>>();
const streamsByRider = new Map<string, Set<TrackStream>>();
let heartbeatTimer: NodeJS.Timeout | null = null;
// A tick waits for Postgres and Redis (up to about 2 s each when they are down). This stops
// a slow tick and the next one running at the same time.
let tickRunning = false;

function addTo(map: Map<string, Set<TrackStream>>, key: string, stream: TrackStream): void {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(stream);
}

function removeFrom(map: Map<string, Set<TrackStream>>, key: string, stream: TrackStream): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(stream);
  // Drop empty entries, so the maps hold only orders and riders someone is watching.
  if (set.size === 0) map.delete(key);
}

export function addStream(stream: TrackStream): void {
  if (stream.closed || allStreams.has(stream)) return;
  if (allStreams.size === 0) startListening();
  allStreams.add(stream);
  addTo(streamsByOrder, stream.orderId, stream);
}

export function removeStream(stream: TrackStream): void {
  if (!allStreams.delete(stream)) return;
  removeFrom(streamsByOrder, stream.orderId, stream);
  if (stream.watchedRiderId) removeFrom(streamsByRider, stream.watchedRiderId, stream);
  stream.watchedRiderId = null;
  if (allStreams.size === 0) stopListening();
}

/** From now on, this rider's pings reach the stream. Called when the stream learns who carries its order. */
export function watchRider(stream: TrackStream, riderId: string | null): void {
  // A closed stream, or one not in the hub, must never be added back: it would leak.
  if (riderId === null || stream.closed || !allStreams.has(stream) || stream.watchedRiderId === riderId) return;
  if (stream.watchedRiderId) removeFrom(streamsByRider, stream.watchedRiderId, stream);
  stream.watchedRiderId = riderId;
  addTo(streamsByRider, riderId, stream);
}

// A listener runs inside the emit() call of whoever announced, for example the request that
// just committed an accept. A throw here would fail that request after its commit, so it is
// caught and logged instead.
function onOrderUpdated(update: OrderUpdate): void {
  try {
    // A copy: a stream that reaches DELIVERED closes and leaves the set while we loop.
    for (const stream of [...(streamsByOrder.get(update.orderId) ?? [])]) {
      // On accept the rider becomes known: start forwarding their pings to this stream.
      watchRider(stream, assignedRiderId(update.status, update.riderId));
      stream.receive({ kind: 'order', status: update.status, riderId: update.riderId });
    }
    // The rider's other streams: in a batch, this order's pickup, delivery or cancel changes
    // the route of the other one too, so its ETA changes. Still no Postgres query.
    if (update.riderId) {
      for (const stream of [...(streamsByRider.get(update.riderId) ?? [])]) {
        if (stream.orderId !== update.orderId) {
          stream.receive({ kind: 'mateStatus', orderId: update.orderId, status: update.status });
        }
      }
    }
  } catch (error) {
    warn({ orderId: update.orderId, reason: (error as Error).message }, 'tracking: could not forward an order update');
  }
}

function onBatchFormed({ first, second }: BatchFormed): void {
  try {
    for (const stream of [...(streamsByOrder.get(first.orderId) ?? [])]) {
      stream.receive({ kind: 'mate', mate: { ...second, deliveredFirst: false } });
    }
    for (const stream of [...(streamsByOrder.get(second.orderId) ?? [])]) {
      stream.receive({ kind: 'mate', mate: { ...first, deliveredFirst: true } });
    }
  } catch (error) {
    warn({ orderId: second.orderId, reason: (error as Error).message }, 'tracking: could not forward a batch');
  }
}

function onRiderMoved(move: RiderMove): void {
  try {
    for (const stream of [...(streamsByRider.get(move.riderId) ?? [])]) {
      stream.receive({ kind: 'position', available: true, position: { lat: move.lat, lng: move.lng, atMs: move.atMs } });
    }
  } catch (error) {
    warn({ riderId: move.riderId, reason: (error as Error).message }, 'tracking: could not forward a rider move');
  }
}

function startListening(): void {
  events.on('orderUpdated', onOrderUpdated);
  events.on('batchFormed', onBatchFormed);
  events.on('riderMoved', onRiderMoved);
  heartbeatTimer = setInterval(() => void heartbeatTick(), config.TRACK_HEARTBEAT_SECONDS * 1000);
  // The timer alone does not keep the process alive.
  heartbeatTimer.unref();
}

function stopListening(): void {
  events.off('orderUpdated', onOrderUpdated);
  events.off('batchFormed', onBatchFormed);
  events.off('riderMoved', onRiderMoved);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

/**
 * One heartbeat for every open stream: re-read the orders and rider positions, send what
 * was missed, then send `heartbeat`. A failed read is logged and the heartbeat still goes
 * out (it keeps the connection alive); the next tick simply tries again. Never throws.
 */
async function heartbeatTick(): Promise<void> {
  if (tickRunning) return;
  tickRunning = true;
  try {
    const streams = [...allStreams];
    if (streams.length === 0) return;

    let facts: Map<string, OrderFacts> | null = null;
    try {
      facts = await loadOrderFacts([...streamsByOrder.keys()]);
    } catch (error) {
      warn({ reason: (error as Error).message }, 'tracking: heartbeat could not read orders; trying again next tick');
    }

    // The riders to read: from the fresh order rows, or what the streams already know.
    const riderIds = new Set<string>();
    for (const stream of streams) {
      const fact = facts?.get(stream.orderId);
      const riderId = fact ? assignedRiderId(fact.status, fact.riderId) : stream.watchedRiderId;
      if (riderId) riderIds.add(riderId);
    }
    // One pipeline for all of them; null if Redis is down (never throws).
    const positions = riderIds.size > 0 ? await loadPositions([...riderIds]) : new Map();

    const nowMs = Date.now();
    for (const stream of streams) {
      if (stream.closed) continue;
      const fact = facts?.get(stream.orderId);
      if (fact) {
        watchRider(stream, assignedRiderId(fact.status, fact.riderId));
        // The mate first, so a newly assigned order's first ETA already counts it.
        stream.receive({ kind: 'mate', mate: fact.mate }, nowMs);
        stream.receive({ kind: 'order', status: fact.status, riderId: fact.riderId }, nowMs);
      }
      const riderId = stream.watchedRiderId;
      if (riderId) {
        const found = positions?.get(riderId);
        stream.receive(
          { kind: 'position', available: positions !== null, position: found ? toKnownPosition(found) : null },
          nowMs,
        );
      }
      stream.heartbeat(nowMs);
    }
  } catch (error) {
    warn({ reason: (error as Error).message }, 'tracking: heartbeat failed; trying again next tick');
  } finally {
    tickRunning = false;
  }
}

export interface SnapshotLoaders {
  orderFacts: typeof loadOrderFacts;
  positions: typeof loadPositions;
}

const realLoaders: SnapshotLoaders = { orderFacts: loadOrderFacts, positions: loadPositions };

/**
 * Starts a stream: join the hub, read the snapshot, send it and what arrived meanwhile.
 * Never throws. `loaders` lets a test control the reads; the route uses the real ones.
 */
export async function openStream(stream: TrackStream, loaders: SnapshotLoaders = realLoaders): Promise<void> {
  // 1. Join first. From here on every announcement for this order reaches the stream,
  //    which holds it until the snapshot below has been sent (CLAUDE.md, no lost update).
  addStream(stream);
  try {
    // 2. The order from Postgres.
    const facts = (await loaders.orderFacts([stream.orderId])).get(stream.orderId);
    // The client left while we were reading: close() already took the stream out of the
    // hub, so stop here and add nothing back.
    if (stream.closed) return;
    if (!facts) {
      // Orders are never deleted, and the route has just read this one. Close rather than guess.
      stream.close();
      return;
    }
    // 3. Watch the rider BEFORE reading Redis, so a ping between that read and the snapshot
    //    is held too. An accept announced while step 2 ran may already have named the rider.
    const riderId = assignedRiderId(facts.status, facts.riderId) ?? stream.watchedRiderId;
    watchRider(stream, riderId);
    const positions = riderId ? await loaders.positions([riderId]) : new Map();
    if (stream.closed) return;
    // 4. The snapshot, then the held news.
    const found = riderId ? positions?.get(riderId) : undefined;
    stream.start(facts, found ? toKnownPosition(found) : null, positions === null);
  } catch (error) {
    // Postgres failed. Close cleanly: the browser reconnects by itself after the
    // `retry: 3000` it got first, and the next try gets a fresh snapshot.
    warn({ orderId: stream.orderId, reason: (error as Error).message }, 'tracking: snapshot failed, closing the stream');
    stream.close();
  }
}

/** Ends every open stream. Runs when the server shuts down (preClose in routes.ts). */
export function closeAllStreams(): void {
  for (const stream of [...allStreams]) stream.close();
}

/** Tests only: what the hub holds right now. All zero and false when no stream is open. */
export function trackingStatsForTests() {
  return {
    streams: allStreams.size,
    orders: streamsByOrder.size,
    riders: streamsByRider.size,
    heartbeatRunning: heartbeatTimer !== null,
  };
}

// The pretend riders. Each one runs two loops at the same time: pingLoop sends the position
// every 5 s, always, and offerLoop asks for offers every 2 s. After an accept, drive()
// delivers the rider's orders one after another, or two of them on one route when the server
// says they are a batch.
import { AVERAGE_SPEED_KMH, ROAD_FACTOR } from '../../src/lib/eta.js';
import { haversineKm, type Point } from '../../src/lib/geo.js';
import { outcomeUnknown, sleep, succeeded, type Api, type Reply } from './api.js';
import type { Ledger } from './ledger.js';
import { positionKey, type WatchedOrder } from './tracking.js';

export const PING_EVERY_MS = 5_000;
export const POLL_EVERY_MS = 2_000;

/** A straight ride from one point to another. */
export interface Leg {
  from: Point;
  to: Point;
  startMs: number;
  endMs: number;
}

export interface Trip {
  pickup: Point;
  drop: Point;
}

export interface Rider {
  id: string;
  token: string;
  leg: Leg;
  /** Accepted orders, oldest first. The first one is being delivered now. */
  toDeliver: string[];
  /** Accepted orders that the server put in a batch with the order before them in toDeliver. */
  batchedWithPrevious: Set<string>;
  pickedUp: Set<string>;
  driving: Promise<void> | null;
  /** Offers this rider chose not to answer: offer id -> order id. */
  ignored: Map<string, string>;
}

/** What all riders share during a run. */
export interface RiderWorld {
  api: Api;
  ledger: Ledger;
  /** Fires when the run stops. */
  stop: AbortSignal;
  /** How many times faster than a real rider (20 km/h). */
  speed: number;
  pingEveryMs: number;
  pollEveryMs: number;
  /** The share of offers a rider leaves unanswered, 0 to 1. */
  ignoreRate: number;
  trips: Map<string, Trip>;
  watched: Map<string, WatchedOrder>;
  /** Call when an order can no longer be delivered, with the step and the reply that ended it. */
  giveUp(orderId: string, step: string, reply: Reply): void;
  /** Offers for orders that are not from this run. */
  offersFromOlderRuns: number;
  offersIgnored: number;
  /** Late accepts the server refused with 409 OFFER_EXPIRED, as it must. */
  lateAcceptsRefused: number;
  /** Straight-line km that all riders drove for orders. */
  kmDriven: number;
  /** Batches whose two orders were really collected on one trip. */
  batchesDriven: number;
}

/** Where a rider on this leg is at `nowMs`. */
export function positionAt(leg: Leg, nowMs: number): Point {
  const length = leg.endMs - leg.startMs;
  const done = length <= 0 ? 1 : Math.min(1, Math.max(0, (nowMs - leg.startMs) / length));
  return {
    lat: leg.from.lat + (leg.to.lat - leg.from.lat) * done,
    lng: leg.from.lng + (leg.to.lng - leg.from.lng) * done,
  };
}

/** The same distance and speed the server's ETA assumes, made `speed` times faster. */
export function travelMs(from: Point, to: Point, speed: number): number {
  const hours = (haversineKm(from, to) * ROAD_FACTOR) / (AVERAGE_SPEED_KMH * speed);
  return hours * 3_600_000;
}

/** Sends the position every 5 s until the run stops, whether the rider is busy or waiting. */
export async function pingLoop(world: RiderWorld, rider: Rider, firstPingAfterMs: number): Promise<void> {
  // Each rider starts at a different moment, so 100 riders do not all ping at once.
  let nextMs = Date.now() + firstPingAfterMs;
  while (!world.stop.aborted) {
    await sleep(nextMs - Date.now(), world.stop);
    if (world.stop.aborted) return;
    const point = positionAt(rider.leg, Date.now());
    const reply = await world.api.callRetryingReset('location', 'POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: point,
    });
    if (succeeded(reply)) {
      for (const [orderId, watched] of world.watched) {
        if (world.ledger.carries(rider.id, orderId)) watched.positionsSent.add(positionKey(point));
      }
    }
    // The next free slot in this rider's own rhythm, also after a slow reply.
    do nextMs += world.pingEveryMs;
    while (nextMs < Date.now());
  }
}

/** Asks for offers every 2 s and answers them: accepts most, leaves some unanswered. */
export async function offerLoop(world: RiderWorld, rider: Rider, firstPollAfterMs: number): Promise<void> {
  await sleep(firstPollAfterMs, world.stop);
  while (!world.stop.aborted) {
    const reply = await world.api.callRetryingReset('offers', 'GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
    // A failed poll says nothing about any offer, so only a real answer is acted on.
    if (succeeded(reply)) await handleOffers(world, rider, reply.body.offers);
    await sleep(world.pollEveryMs, world.stop);
  }
}

type Offer = { offer_id: string; order_id: string };

async function handleOffers(world: RiderWorld, rider: Rider, offers: Offer[]): Promise<void> {
  const { api, ledger } = world;
  const listed = new Set(offers.map((offer) => offer.offer_id));

  // Late accepts. The server lists an offer only while `expires_at > now()` by the database
  // clock. So when an offer nobody answered is no longer listed, the server itself has just
  // told us its time is over, and an accept sent now must be refused. We compare no clocks
  // and need not know OFFER_TTL_SECONDS, so a wrong clock on this PC cannot cause a false alarm.
  for (const [offerId, orderId] of rider.ignored) {
    if (listed.has(offerId)) continue;
    rider.ignored.delete(offerId);
    const result = await accept(world, rider, offerId, orderId);
    if (result === 'ACCEPTED') ledger.lateAcceptsWon++;
    if (result === 'EXPIRED') world.lateAcceptsRefused++;
  }

  for (const { offer_id: offerId, order_id: orderId } of offers) {
    if (world.stop.aborted) return;
    if (rider.ignored.has(offerId)) continue;
    if (!ledger.isOurs(orderId)) {
      // An order of an older run. Decline it, so it neither blocks this rider for 30 s nor
      // enters our numbers.
      world.offersFromOlderRuns++;
      await api.call('decline', 'POST', `/api/riders/${rider.id}/offers/${offerId}/decline`, {
        token: rider.token,
        expected409: ['OFFER_EXPIRED'],
      });
      continue;
    }
    ledger.offerSeen(orderId, Date.now());
    if (Math.random() < world.ignoreRate) {
      world.offersIgnored++;
      rider.ignored.set(offerId, orderId);
      continue;
    }
    await accept(world, rider, offerId, orderId);
  }
}

async function accept(
  world: RiderWorld,
  rider: Rider,
  offerId: string,
  orderId: string,
): Promise<'ACCEPTED' | 'EXPIRED' | 'OTHER'> {
  const reply = await world.api.call('accept', 'POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, {
    token: rider.token,
    // The only normal refusal. Nobody cancels orders during a run and each rider answers an
    // offer once, so any other 409 would be a surprise and is reported as a real error.
    expected409: ['OFFER_EXPIRED'],
  });
  if (succeeded(reply)) {
    world.ledger.accepted(orderId, rider.id, Date.now());
    rider.toDeliver.push(orderId);
    if (reply.body.order.batch_id) rider.batchedWithPrevious.add(orderId);
    rider.driving ??= drive(world, rider).finally(() => {
      rider.driving = null;
    });
    return 'ACCEPTED';
  }
  // The accept may have worked although we never heard so. Not repeated: the final check
  // reads the order and allows this rider.
  if (outcomeUnknown(reply)) world.ledger.acceptUnknown(orderId, rider.id);
  return reply.code === 'OFFER_EXPIRED' ? 'EXPIRED' : 'OTHER';
}

/**
 * Delivers the rider's orders, oldest first, until none is left. The two orders of a batch are
 * one route: collect both, deliver the first, then the second. A batch can form while the rider
 * is on the way to the first restaurant, so we look for it only after that pickup.
 */
async function drive(world: RiderWorld, rider: Rider): Promise<void> {
  while (rider.toDeliver.length > 0 && !world.stop.aborted) {
    const orderId = rider.toDeliver[0]!;
    if (!rider.pickedUp.has(orderId)) await pickUp(world, rider, orderId);
    const next = rider.toDeliver[1];
    if (next && rider.batchedWithPrevious.has(next)) {
      await pickUp(world, rider, next);
      if (rider.pickedUp.has(orderId) && rider.pickedUp.has(next)) world.batchesDriven++;
      // Could not be collected: it is given up already, so do not try it again.
      else if (!rider.pickedUp.has(next)) rider.toDeliver.splice(1, 1);
    }
    if (rider.pickedUp.has(orderId)) await dropOff(world, rider, orderId);
    rider.toDeliver.shift();
  }
}

const setStatus = (world: RiderWorld, rider: Rider, orderId: string, status: string) =>
  world.api.call(status, 'POST', `/api/orders/${orderId}/status`, { token: rider.token, body: { status } });

async function pickUp(world: RiderWorld, rider: Rider, orderId: string): Promise<void> {
  await travel(world, rider, world.trips.get(orderId)!.pickup);
  if (world.stop.aborted) return;
  const reply = await setStatus(world, rider, orderId, 'PICKED_UP');
  if (succeeded(reply)) rider.pickedUp.add(orderId);
  else world.giveUp(orderId, 'PICKED_UP', reply);
}

async function dropOff(world: RiderWorld, rider: Rider, orderId: string): Promise<void> {
  const { ledger, stop } = world;
  await travel(world, rider, world.trips.get(orderId)!.drop);
  if (stop.aborted) return;
  // Before the request, not after: see "Capacity without false alarms" in ledger.ts.
  ledger.deliverySent(orderId, rider.id);
  const reply = await setStatus(world, rider, orderId, 'DELIVERED');
  if (succeeded(reply)) return ledger.delivered(orderId, Date.now());
  if (!outcomeUnknown(reply)) ledger.deliveryRefused(orderId, rider.id);
  world.giveUp(orderId, 'DELIVERED', reply);
}

/** Moves the rider: pingLoop reads the position from the leg while this waits. */
async function travel(world: RiderWorld, rider: Rider, to: Point): Promise<void> {
  const nowMs = Date.now();
  const from = positionAt(rider.leg, nowMs);
  const ms = travelMs(from, to, world.speed);
  rider.leg = { from, to, startMs: nowMs, endMs: nowMs + ms };
  await sleep(ms, world.stop);
  if (!world.stop.aborted) world.kmDriven += haversineKm(from, to);
}

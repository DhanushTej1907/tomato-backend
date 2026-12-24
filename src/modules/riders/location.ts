// Where riders are, kept only in Redis. Pings arrive every 5 s per rider, so this path
// never touches Postgres (CLAUDE.md rule 5). Two keys, each holding one entry per rider,
// so memory stays flat however long riders keep pinging:
//   riders:geo   a GEO set: member = rider id, position = lng/lat. GEOSEARCH finds the nearest.
//   riders:seen  a sorted set: member = rider id, score = time of the last ping in ms.
//
// Clock: every function takes `nowMs`, defaulting to Date.now(), so tests can move time
// instead of sleeping. The app clock is fine here, unlike offer expiry (rule 6, which uses
// the database clock): last-seen time only decides who is *offered* an order, the Postgres
// guards still decide who gets it, and 60 s is far more than any clock difference.
import type { ChainableCommander } from 'ioredis';
import { config } from '../../config.js';
import type { Point } from '../../lib/geo.js';
import { redis } from '../../redis.js';

const GEO_KEY = 'riders:geo';
const SEEN_KEY = 'riders:seen';

// The sweeper removes at most this many riders per run; the next run takes the rest. It
// keeps one ZREM from carrying an unbounded list of ids.
const MAX_REMOVED_PER_SWEEP = 1_000;

export interface Ping extends Point {
  riderId: string;
}

export interface NearbyRider extends Point {
  riderId: string;
  distanceKm: number;
  lastSeenMs: number;
}

export interface RiderPosition extends Point {
  /** null if the rider has a position but no last-seen time (a half-written ping). */
  lastSeenMs: number | null;
  online: boolean;
}

// Time of the newest ping this process has recorded. The sweeper reads it to stay idle,
// sending Redis nothing, when no rider has pinged for a while.
let lastPingMs = 0;

export function lastPingAt(): number {
  return lastPingMs;
}

const offlineAfterMs = () => config.RIDER_OFFLINE_SECONDS * 1000;

/** A rider is online if their last ping is less than RIDER_OFFLINE_SECONDS old. */
function isOnline(lastSeenMs: number, nowMs: number): boolean {
  return nowMs - lastSeenMs < offlineAfterMs();
}

/**
 * Sends a pipeline and returns each command's result. ioredis does not throw when a
 * command inside a pipeline fails: it returns [error, result] pairs. Without this check a
 * failed GEOADD would look like success.
 */
async function execOrThrow(pipeline: ChainableCommander): Promise<unknown[]> {
  const results = await pipeline.exec();
  // exec() gives null only for a MULTI cancelled by WATCH, which we never use.
  if (!results) throw new Error('Redis pipeline returned no results');
  for (const [error] of results) {
    if (error) throw error;
  }
  return results.map(([, result]) => result);
}

/**
 * Stores the positions of one or more riders in ONE round trip: a pipeline sends both
 * commands together and reads both replies together. GEOADD and ZADD each take many
 * members, so 1 rider or 500 is still 2 commands.
 *
 * A pipeline is not a transaction (MULTI). If GEOADD lands and ZADD fails, the rider has
 * a new position with an old last-seen time, so searches treat them as offline until
 * their next ping: the safe direction.
 */
export async function recordPings(pings: Ping[], nowMs = Date.now()): Promise<void> {
  // Nothing to send. Also required: GEOADD and ZADD with no members are Redis errors.
  if (pings.length === 0) return;
  const pipeline = redis.pipeline();
  // Redis takes longitude first.
  pipeline.geoadd(GEO_KEY, ...pings.flatMap((ping) => [ping.lng, ping.lat, ping.riderId]));
  pipeline.zadd(SEEN_KEY, ...pings.flatMap((ping) => [nowMs, ping.riderId]));
  await execOrThrow(pipeline);
  lastPingMs = Math.max(lastPingMs, nowMs);
}

export async function recordPing(riderId: string, lat: number, lng: number, nowMs = Date.now()): Promise<void> {
  await recordPings([{ riderId, lat, lng }], nowMs);
}

/**
 * Online riders within radiusKm of a point, nearest first. Two round trips: GEOSEARCH
 * finds who is in range, then ZMSCORE reads all their last-seen times at once.
 */
export async function findNearby(lat: number, lng: number, radiusKm: number, nowMs = Date.now()): Promise<NearbyRider[]> {
  // Each entry: [riderId, distance in km, [lng, lat]], as strings.
  const found = (await redis.geosearch(
    GEO_KEY,
    'FROMLONLAT', lng, lat,
    'BYRADIUS', radiusKm, 'km',
    'ASC', 'WITHDIST', 'WITHCOORD',
  )) as [string, string, [string, string]][];
  // Nobody in range. Also required: ZMSCORE with no members is a Redis error.
  if (found.length === 0) return [];

  const seen = (await redis.zmscore(SEEN_KEY, found.map(([riderId]) => riderId))) as (string | null)[];

  const riders: NearbyRider[] = [];
  found.forEach(([riderId, distance, [foundLng, foundLat]], i) => {
    const score = seen[i];
    // No last-seen time, or too old: the rider is offline, even if the sweeper has not
    // removed them yet. This check, not the sweeper, decides who is online.
    if (score === null || score === undefined) return;
    const lastSeenMs = Number(score);
    if (!isOnline(lastSeenMs, nowMs)) return;
    riders.push({ riderId, distanceKm: Number(distance), lat: Number(foundLat), lng: Number(foundLng), lastSeenMs });
  });
  return riders;
}

/** Where one rider is and whether they are online, or null if Redis has no position for them. */
export async function getPosition(riderId: string, nowMs = Date.now()): Promise<RiderPosition | null> {
  const [positions, score] = await execOrThrow(redis.pipeline().geopos(GEO_KEY, riderId).zscore(SEEN_KEY, riderId));
  const point = (positions as ([string, string] | null)[])[0];
  if (!point) return null;
  const lastSeenMs = score === null ? null : Number(score);
  return {
    lat: Number(point[1]),
    lng: Number(point[0]),
    lastSeenMs,
    online: lastSeenMs !== null && isOnline(lastSeenMs, nowMs),
  };
}

/**
 * Deletes riders whose last ping is RIDER_OFFLINE_SECONDS old or more, from both keys.
 * Returns how many were removed.
 *
 * Not atomic, on purpose: a rider who pings between the read and the ZREM is removed just
 * after that ping, and is invisible until their next ping 5 s later. That is harmless,
 * because this only frees memory; findNearby checks last-seen times itself.
 */
export async function removeStale(nowMs = Date.now()): Promise<number> {
  const cutoffMs = nowMs - offlineAfterMs();
  const staleIds = await redis.zrangebyscore(SEEN_KEY, '-inf', cutoffMs, 'LIMIT', 0, MAX_REMOVED_PER_SWEEP);
  // Nobody stale: one read, no writes.
  if (staleIds.length === 0) return 0;
  await execOrThrow(redis.pipeline().zrem(GEO_KEY, ...staleIds).zrem(SEEN_KEY, ...staleIds));
  return staleIds.length;
}

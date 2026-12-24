// Removes riders who stopped pinging, every 15 s, but only while riders are active.
// Searches already skip silent riders (findNearby checks last-seen times), so this only
// keeps Redis from filling up with old entries.
//
// Started by server.ts, not by buildApp(): in tests a background sweep with the real clock
// would delete pings that a test recorded at an injected time in the past.
import type { FastifyBaseLogger } from 'fastify';
import { config } from '../../config.js';
import { lastPingAt, removeStale } from './location.js';

export const SWEEP_INTERVAL_MS = 15_000;

/**
 * True while a ping arrived within RIDER_OFFLINE_SECONDS plus one sweep interval. The
 * extra interval makes sure one last sweep runs after the final rider goes silent. After
 * that the sweeper sends Redis nothing, which saves Upstash commands on an idle server.
 * The check is in memory: it costs no Redis command.
 */
export function ridersActive(nowMs: number): boolean {
  return nowMs - lastPingAt() <= config.RIDER_OFFLINE_SECONDS * 1000 + SWEEP_INTERVAL_MS;
}

/** One sweep: removes stale riders if riders are active. Returns how many were removed. */
export async function sweepOnce(nowMs = Date.now()): Promise<number> {
  if (!ridersActive(nowMs)) return 0;
  return removeStale(nowMs);
}

/** Starts sweeping every 15 s. Returns a function that stops it. */
export function startLocationSweeper(log: FastifyBaseLogger): () => void {
  const timer = setInterval(() => {
    // A failed sweep is logged and retried on the next tick; it must never crash the
    // process. Each Redis command gives up after 2 s, so sweeps cannot pile up.
    sweepOnce()
      .then((removed) => {
        if (removed > 0) log.info({ removed }, 'removed silent riders from the location store');
      })
      .catch((error: Error) => log.warn({ reason: error.message }, 'location sweep failed'));
  }, SWEEP_INTERVAL_MS);
  // The timer alone does not keep the process alive.
  timer.unref();
  return () => clearInterval(timer);
}

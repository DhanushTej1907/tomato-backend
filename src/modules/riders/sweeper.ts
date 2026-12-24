// Removes riders silent for 30 min (RIDER_FORGET_SECONDS), every 15 s, but only while
// riders are active. Searches already skip riders silent for 60 s (findNearby checks
// last-seen times), so this only keeps Redis from filling up with old entries.
//
// While nobody pings (75 s after the last ping) a sweep sends Redis nothing at all, so an
// idle Upstash sees no commands. Riders left behind then are removed the next time riders
// are active; until then memory still holds at most one entry per rider.
//
// Started by server.ts, not by buildApp(): in tests a background sweep with the real clock
// would delete pings that a test recorded at an injected time in the past.
import type { FastifyBaseLogger } from 'fastify';
import { removeStale, ridersActive } from './location.js';

export const SWEEP_INTERVAL_MS = 15_000;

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

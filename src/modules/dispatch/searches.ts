// Which search is the current one for each order, kept in this process's memory.
//
// Why: several things can ask for a search for the same order (READY, an offer timing
// out, a retry, the reconciler). Without this, each would start its own chain of retries
// and the chains would multiply. Here, every new request replaces the order's entry, and a
// find-rider job that is no longer the latest one stops at once (SUPERSEDED).
//
// This is only about wasted work. Correctness never depends on it: two searches running at
// once are still stopped by the unique indexes on offers. After a restart the map is
// empty, and every job counts as current until a new request is made.
import { addFindRider } from '../../queue/queue.js';
import { findRiderJobId, type FindRiderData } from '../../queue/jobs.js';

interface Search {
  jobId: string;
  requestedAtMs: number;
  // The job's round and attempt, so a decline or freed capacity can carry on from them.
  data: FindRiderData;
}

const latest = new Map<string, Search>();

// How long Redis gets to accept a new job. BullMQ's connection never times out by itself
// (it must not, see queue.ts), so without this a Redis outage would hold the caller,
// for example the HTTP request that marked the order READY, forever.
export const ADD_TIMEOUT_MS = 2_000;

// The reconciler leaves an order alone if a search was requested this recently: it is
// still waiting for its next retry (at most 30 s away). Older than this, the job is
// presumed lost (Redis was flushed or failed over) and the reconciler queues a new one.
export const RECENT_MS = 60_000;

// Entries older than this are dropped, so the map does not grow with every order ever seen.
const FORGET_AFTER_MS = 10 * 60_000;

/** Rejects if `promise` has not settled after `ms`. The late result is ignored. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  // A late rejection must not become an "unhandled rejection" that crashes Node.
  promise.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Queue did not answer within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Queues a find-rider job and makes it the order's current search. Throws if Redis does not
 * accept it within 2 s; callers log that and rely on the reconciler.
 */
export async function requestSearch(data: FindRiderData, delayMs = 0, nowMs = Date.now()): Promise<void> {
  // The id is chosen and recorded BEFORE the add: the worker may start the job before
  // this function resumes, and it must already find itself to be the current search.
  const jobId = findRiderJobId(data.orderId);
  const search: Search = { jobId, requestedAtMs: nowMs, data };
  latest.set(data.orderId, search);
  try {
    await withTimeout(addFindRider(data, jobId, delayMs), ADD_TIMEOUT_MS);
  } catch (error) {
    // No job exists (or we cannot tell), so forget this request: the next reconciler run
    // then queues the order at once instead of waiting RECENT_MS. Only if no newer
    // request has replaced ours meanwhile.
    if (latest.get(data.orderId) === search) latest.delete(data.orderId);
    throw error;
  }
}

/** True if this find-rider job is the order's current search, or nothing is known (after a restart). */
export function isCurrentSearch(orderId: string, jobId: string): boolean {
  const search = latest.get(orderId);
  return !search || search.jobId === jobId;
}

/** The round and attempt of the order's current search, if this process knows it. */
export function currentSearchData(orderId: string): FindRiderData | undefined {
  return latest.get(orderId)?.data;
}

/** True if a search for this order was requested within RECENT_MS. */
export function recentlyRequested(orderId: string, nowMs = Date.now()): boolean {
  const search = latest.get(orderId);
  return search !== undefined && nowMs - search.requestedAtMs < RECENT_MS;
}

/** The order needs no more searching (gone, assigned, cancelled) or is parked until riders return. */
export function forgetSearch(orderId: string): void {
  latest.delete(orderId);
}

/** Drops entries nobody has touched for 10 minutes. Called by the reconciler. */
export function pruneSearches(nowMs = Date.now()): void {
  for (const [orderId, search] of latest) {
    if (nowMs - search.requestedAtMs > FORGET_AFTER_MS) latest.delete(orderId);
  }
}

/** Tests only: as if the process had just started. */
export function resetSearchesForTests(): void {
  latest.clear();
}

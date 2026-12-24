// The producer side of the dispatch queue: adding jobs. Everything BullMQ-specific stays in
// src/queue/, so it can be swapped for another queue without touching dispatch.
import { Queue, type JobsOptions } from 'bullmq';
import { Redis } from 'ioredis';
import { config } from '../config.js';
import {
  FIND_RIDER,
  OFFER_TIMEOUT,
  offerTimeoutJobId,
  QUEUE_NAME,
  type FindRiderData,
  type OfferTimeoutData,
} from './jobs.js';

/**
 * A Redis connection for BullMQ, separate from the API's one in src/redis.ts. BullMQ waits
 * on Redis on purpose (a worker blocks for up to 60 s when the queue is empty) and runs
 * multi-step Lua scripts, so it must never time out or give up mid-command:
 * maxRetriesPerRequest null (BullMQ refuses a worker without it) and no commandTimeout.
 * While Redis is down, commands wait and ioredis keeps reconnecting by itself.
 *
 * `url` is only for a test that points it at a port where nothing listens.
 */
export function createBullConnection(url: string = config.REDIS_URL): Redis {
  const client = new Redis(url, {
    maxRetriesPerRequest: null,
    // Plain RESP2, like src/redis.ts: no extra HELLO command for Upstash to count.
    protocol: 2,
  });
  // An 'error' event with no listener crashes Node. Log only the message or code: the
  // error object can contain the connection URL.
  client.on('error', (error: NodeJS.ErrnoException) => {
    console.error('BullMQ Redis connection error:', error.message || error.code || error.name);
  });
  return client;
}

// Same for every job. A completed or failed job is deleted at once, so Redis keeps no
// history (and no ids that could block a later add). Three attempts, 1 s then 2 s apart,
// ride out a short Postgres blip; after that the reconciler is the safety net.
const JOB_OPTIONS: JobsOptions = {
  removeOnComplete: true,
  removeOnFail: true,
  attempts: 3,
  backoff: { type: 'exponential', delay: 1_000 },
};

let connection: Redis | null = null;
let queue: Queue | null = null;

// Created on first use, not on import, so /health and tests that never add a job open no
// connection to Redis.
function getQueue(): Queue {
  if (!queue) {
    connection = createBullConnection();
    queue = new Queue(QUEUE_NAME, { connection });
    queue.on('error', (error) => console.error('BullMQ queue error:', error.message));
  }
  return queue;
}

/** Queues a find-rider job with this id (from findRiderJobId), now or after delayMs. */
export async function addFindRider(data: FindRiderData, jobId: string, delayMs = 0): Promise<void> {
  await getQueue().add(FIND_RIDER, data, { ...JOB_OPTIONS, jobId, delay: Math.max(0, Math.round(delayMs)) });
}

/** Queues an offer-timeout job to run after delayMs. */
export async function addOfferTimeout(data: OfferTimeoutData, delayMs: number): Promise<void> {
  await getQueue().add(OFFER_TIMEOUT, data, {
    ...JOB_OPTIONS,
    jobId: offerTimeoutJobId(data.offerId),
    delay: Math.max(0, Math.round(delayMs)),
  });
}

/** Closes the queue and its connection. Safe to call when it was never opened. */
export async function closeQueue(): Promise<void> {
  const [openQueue, openConnection] = [queue, connection];
  queue = null;
  connection = null;
  if (openQueue) await openQueue.close();
  // We created this client, so we close it: BullMQ leaves a client it was given open.
  // disconnect() rather than quit() if it never connected, so close never waits for Redis.
  if (openConnection) {
    if (openConnection.status === 'ready') await openConnection.quit();
    else openConnection.disconnect();
  }
}

// The consumer side: a BullMQ worker that runs dispatch jobs in this same process.
import { Worker, type Job } from 'bullmq';
import type { FastifyBaseLogger } from 'fastify';
import { QUEUE_NAME } from './jobs.js';
import { createBullConnection } from './queue.js';

const CLOSE_TIMEOUT_MS = 3_000;

/** What the rest of the app gets back: no BullMQ types leak out. */
export interface WorkerHandle {
  pause(): Promise<void>;
  resume(): Promise<void>;
  close(): Promise<void>;
}

/** Runs `handle(name, data, jobId)` for each job, up to 5 at a time. */
export function startWorker(
  handle: (name: string, data: unknown, jobId: string) => Promise<void>,
  log: FastifyBaseLogger,
  redisUrl?: string,
): WorkerHandle {
  const connection = createBullConnection(redisUrl);
  const worker = new Worker(QUEUE_NAME, (job: Job) => handle(job.name, job.data, job.id!), {
    connection,
    concurrency: 5,
    // When the queue is empty, one blocking call waits up to 60 s (in seconds). With no
    // jobs that is about 60 calls an hour instead of BullMQ's default 720.
    drainDelay: 60,
    // The check for jobs left behind by a crashed worker, every 5 minutes (in ms).
    stalledInterval: 300_000,
  });
  // Without a listener an 'error' event would crash Node. Only the message is logged.
  worker.on('error', (error) => log.warn({ reason: error.message }, 'dispatch worker error'));
  worker.on('failed', (job, error) =>
    log.warn({ jobId: job?.id, name: job?.name, reason: error.message }, 'dispatch job failed'),
  );

  return {
    // true: do not wait for running jobs. They finish on their own; close() waits for them.
    pause: () => worker.pause(true),
    resume: () => worker.resume(),
    async close() {
      // worker.close() waits for running jobs to finish. If Redis is unreachable it waits
      // for Redis forever (BullMQ retries its connection every 15 s), and with no Redis no
      // job can be running. So it gets 3 s; after that we drop the connection and go on.
      let timer: NodeJS.Timeout | undefined;
      const closed = await Promise.race([
        worker.close().then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), CLOSE_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
      if (!closed) log.warn('dispatch worker did not close within 3 s (Redis unreachable?); dropping its connection');
      // BullMQ closes the blocking connection it made itself, but not the one we gave it.
      if (connection.status === 'ready') await connection.quit();
      else connection.disconnect();
    },
  };
}

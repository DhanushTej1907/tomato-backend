// Starts and stops everything dispatch runs in the background: the worker, the reconciler
// every 30 s, and the idle switch. Started by server.ts, never by buildApp(), so tests that
// build an app run none of it unless they start it themselves.
import type { FastifyBaseLogger } from 'fastify';
import { events } from '../../events.js';
import { startWorker } from '../../queue/worker.js';
import { ridersActive } from '../riders/location.js';
import { setDispatchLogger } from './log.js';
import { reconcileOnce } from './reconciler.js';
import { processJob } from './service.js';

export const RECONCILE_INTERVAL_MS = 30_000;

export interface DispatchHandle {
  stop(): Promise<void>;
}

/**
 * Nothing here waits for Redis: the worker connects in the background and ioredis keeps
 * retrying, so the server starts (and /health answers) even when Redis is down.
 *
 * Idle switch: while no rider has pinged for 75 s every rider is offline, so there is
 * nothing to dispatch. The worker is paused (no blocking polls to Redis) and the periodic
 * reconciler skips its run (no Postgres query, so Neon can sleep). The first ping emits
 * `ridersReturned`: the worker resumes and the reconciler runs at once, so orders parked
 * meanwhile continue.
 */
export interface DispatchOptions {
  /** Tests only: a Redis URL for the worker (a dead port), and a faster reconciler tick. */
  redisUrl?: string;
  reconcileEveryMs?: number;
}

export function startDispatch(log: FastifyBaseLogger, options: DispatchOptions = {}): DispatchHandle {
  setDispatchLogger(log);
  const worker = startWorker(processJob, log, options.redisUrl);

  // pause() and resume() are async; chaining them keeps them in the order they were asked.
  let paused = false;
  let control: Promise<void> = Promise.resolve();
  function setPaused(wanted: boolean, why: string): void {
    if (paused === wanted) return;
    paused = wanted;
    log.info({ why }, wanted ? 'dispatch worker paused' : 'dispatch worker resumed');
    control = control
      .then(() => (wanted ? worker.pause() : worker.resume()))
      .catch((error: Error) => log.warn({ reason: error.message }, 'dispatch worker pause/resume failed'));
  }

  // One reconciler run at a time; a request during a run is simply skipped.
  let running: Promise<void> | null = null;
  function reconcile(why: string): void {
    if (running) return;
    running = reconcileOnce()
      .then((result) => log.info({ why, ...result }, 'dispatch reconciler ran'))
      .catch((error: Error) => log.warn({ why, reason: error.message }, 'dispatch reconciler failed'))
      .finally(() => {
        running = null;
      });
  }

  function tick(): void {
    if (ridersActive(Date.now())) {
      setPaused(false, 'riders active');
      reconcile('periodic');
    } else {
      setPaused(true, 'no rider has pinged for 75 s');
    }
  }

  const onRidersReturned = () => {
    setPaused(false, 'riders returned');
    reconcile('riders returned');
  };
  events.on('ridersReturned', onRidersReturned);

  const timer = setInterval(tick, options.reconcileEveryMs ?? RECONCILE_INTERVAL_MS);
  // The timer alone does not keep the process alive.
  timer.unref();

  // Startup: recover what a crash or restart left behind, then pause if nobody is pinging.
  reconcile('startup');
  if (!ridersActive(Date.now())) setPaused(true, 'no rider has pinged since startup');

  return {
    async stop() {
      clearInterval(timer);
      events.off('ridersReturned', onRidersReturned);
      await running;
      await control;
      // Waits for jobs that are running to finish, then closes the worker's connections.
      await worker.close();
      setDispatchLogger(null);
    },
  };
}

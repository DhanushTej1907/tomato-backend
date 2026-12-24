// Entry point: build the app, listen on a port, and shut down cleanly on Ctrl+C or a
// deploy. Render sends SIGTERM before it stops the old instance; Ctrl+C sends SIGINT.
import { buildApp } from './app.js';
import { config } from './config.js';
import { closeDb } from './db/client.js';
import { startDispatch } from './modules/dispatch/runner.js';
import { startLocationSweeper } from './modules/riders/sweeper.js';
import { closeQueue } from './queue/queue.js';
import { closeRedis } from './redis.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

const app = await buildApp();
// Background work lives here, not in buildApp(), so tests that build an app run none of it.
const stopSweeper = startLocationSweeper(app.log);
// The dispatch worker, the reconciler and the idle switch. Returns at once: it never waits
// for Redis, so the server starts and /health answers even while Redis is down.
const dispatch = startDispatch(app.log);

let shuttingDown = false;

async function shutdown(signal: string) {
  // A second Ctrl+C while we are already closing is ignored, not a second close.
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, 'shutting down');

  // If something hangs (a stuck connection), do not wait forever. unref() means this timer
  // alone does not keep the process alive once everything else has closed.
  const forceExit = setTimeout(() => {
    app.log.error('shutdown timed out, forcing exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  try {
    stopSweeper();
    // Stops accepting new requests and lets in-flight ones finish (they may still queue a
    // job, so the queue stays open until after this).
    await app.close();
    // Stops the reconciler timer, then waits for running jobs and closes the worker.
    await dispatch.stop();
    // Only now close the connections that requests and jobs were using.
    await closeQueue();
    await closeRedis();
    await closeDb();
    process.exit(0);
  } catch (error) {
    app.log.error({ err: error }, 'error during shutdown');
    process.exit(1);
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ host: config.HOST, port: config.PORT });
} catch (error) {
  app.log.error({ err: error }, 'failed to start');
  process.exit(1);
}

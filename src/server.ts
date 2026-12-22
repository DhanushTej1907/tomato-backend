// Entry point: build the app, listen on a port, and shut down cleanly on Ctrl+C or a
// deploy. Render sends SIGTERM before it stops the old instance; Ctrl+C sends SIGINT.
import { buildApp } from './app.js';
import { config } from './config.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

const app = await buildApp();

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
    // Stops accepting new requests, lets in-flight ones finish, then runs every onClose
    // hook. Later prompts close Postgres, Redis and the dispatch worker in those hooks.
    await app.close();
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

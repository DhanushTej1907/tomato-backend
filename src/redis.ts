// One Redis connection for the API: rider positions now, and the dispatch lock later.
// The BullMQ worker gets its own connections (Prompt 7A), because it needs different
// settings: it waits on Redis on purpose, so it must never time out or give up.
import { Redis } from 'ioredis';
import { config } from './config.js';

export const redis = new Redis(config.REDIS_URL, {
  // Connect on the first command, not when this file is imported. So /health, which sends
  // no command, never touches Redis (CLAUDE.md rule 11), and a test file that never uses
  // Redis never opens a socket.
  lazyConnect: true,
  // Plain RESP2, which every Redis host speaks. ioredis 6 would otherwise send HELLO 3 on
  // every connect, one more command for Upstash to count.
  protocol: 2,
  // Fail fast when Redis is down or slow: a command gives up after about 2 s, including
  // while it waits for a reconnect. A rider pings again 5 s later anyway, so failing one
  // ping with 503 is better than holding the request open.
  maxRetriesPerRequest: 1,
  commandTimeout: 2_000,
});

// ioredis reports a lost or refused connection as an 'error' event, and an 'error' event
// with no listener crashes the whole Node process. With this listener it just reconnects.
// Only the message or code is logged: the error object can contain the connection URL. A
// refused connection can come with an empty message (Node tried IPv6 and IPv4 and joined
// both failures), so fall back to its code, such as ECONNREFUSED.
redis.on('error', (error: NodeJS.ErrnoException) => {
  console.error('Redis connection error:', error.message || error.code || error.name);
});

/** Closes the connection after pending replies arrive. Call once on shutdown, and at the end of a test file. */
export async function closeRedis(): Promise<void> {
  // 'wait' means no command was ever sent, so there is nothing to close; 'end' means it is
  // already closed. quit() in those states would connect first, or throw.
  if (redis.status === 'wait' || redis.status === 'end') return;
  await redis.quit();
}

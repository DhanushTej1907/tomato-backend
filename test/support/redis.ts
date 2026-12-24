// Empties the test Redis between tests, so each test starts with no rider positions.
import { config } from '../../src/config.js';
import { redis } from '../../src/redis.js';

/**
 * Deletes every key in the test Redis database (FLUSHDB empties only the selected
 * database, here database 1). Same idea as the _test guard in resetDb(): refuse unless the
 * app's Redis is the local one marked for tests, so this can never empty Upstash or the
 * development database.
 */
export async function resetRedis(): Promise<void> {
  const host = new URL(config.REDIS_URL).hostname;
  if (config.REDIS_URL !== config.TEST_REDIS_URL || !['localhost', '127.0.0.1'].includes(host)) {
    throw new Error('resetRedis() refused: REDIS_URL is not the local test Redis.');
  }
  await redis.flushdb();
}

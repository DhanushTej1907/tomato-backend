// Vitest runs this once before all test files: make sure the test database exists and
// has every migration. It does not import src/config.ts, because it runs before the test
// environment is applied; it takes the URL from test-env.ts instead.
import { Redis } from 'ioredis';
import { ensureDatabase, migrateDatabase } from './temp-db.js';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './test-env.js';

export async function setup(): Promise<void> {
  await checkRedis();
  // Both refuse a database whose name does not end in _test (temp-db.ts).
  await ensureDatabase(TEST_DATABASE_URL);
  await migrateDatabase(TEST_DATABASE_URL);
}

/**
 * Fails fast with a clear message if the local Redis is not running. Without this, every
 * test that uses Redis would wait for its command timeout and fail with a vague error.
 */
async function checkRedis(): Promise<void> {
  // No reconnects, no retries: one try, answered within 2 s either way.
  const client = new Redis(TEST_REDIS_URL, {
    lazyConnect: true,
    connectTimeout: 2_000,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
  client.on('error', () => {
    // Reported by the catch below.
  });
  try {
    await client.ping();
  } catch (error) {
    throw new Error(
      `Cannot reach the local Redis (${(error as Error).message}). Is Docker running? Run: docker compose up -d`,
    );
  } finally {
    client.disconnect();
  }
}

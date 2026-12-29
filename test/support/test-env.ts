// Made-up settings for tests. Tests never read .env and never touch Neon or Upstash.
// The Postgres user and password are the local Docker ones from docker-compose.yml.
export const TEST_DATABASE_URL = 'postgres://tomato:tomato@localhost:5432/tomato_test';
// Redis database 1 of the local Docker Redis; development uses database 0.
export const TEST_REDIS_URL = 'redis://localhost:6379/1';

export const testEnv = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  // The app always connects to DATABASE_URL, so in tests it points at the test database.
  DATABASE_URL: TEST_DATABASE_URL,
  TEST_DATABASE_URL,
  REDIS_URL: TEST_REDIS_URL,
  TEST_REDIS_URL,
  JWT_SECRET: 'test-only-jwt-secret-not-used-anywhere-real',
  PAYMENT_WEBHOOK_SECRET: 'whsec_test_fake',
  EVAL_ENABLED: 'true',
  // Empty, even if this PC has a real key set: automated tests must never call Gemini.
  GEMINI_API_KEY: '',
  // Short dispatch timings, so offer timeouts and retries take seconds, not minutes.
  OFFER_TTL_SECONDS: '2',
  DISPATCH_RETRY_SECONDS: '0.2,0.2,0.2,0.3',
  // Tracking heartbeats (and their re-reads) every 0.5 s instead of 15 s.
  TRACK_HEARTBEAT_SECONDS: '0.5',
};

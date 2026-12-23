// Made-up settings for tests. Tests never read .env and never touch Neon or Upstash.
// The Postgres user and password are the local Docker ones from docker-compose.yml.
export const TEST_DATABASE_URL = 'postgres://tomato:tomato@localhost:5432/tomato_test';

export const testEnv = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  // The app always connects to DATABASE_URL, so in tests it points at the test database.
  DATABASE_URL: TEST_DATABASE_URL,
  TEST_DATABASE_URL,
  REDIS_URL: 'redis://localhost:6379/1',
  TEST_REDIS_URL: 'redis://localhost:6379/1',
  JWT_SECRET: 'test-only-jwt-secret-not-used-anywhere-real',
  PAYMENT_WEBHOOK_SECRET: 'whsec_test_fake',
  EVAL_ENABLED: 'true',
};

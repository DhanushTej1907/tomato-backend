import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Made-up values only. Tests never read .env and never touch Neon or Upstash.
    env: {
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_test',
      REDIS_URL: 'redis://localhost:6379/1',
      JWT_SECRET: 'test-only-jwt-secret-not-used-anywhere-real',
      PAYMENT_WEBHOOK_SECRET: 'whsec_test_fake',
      EVAL_ENABLED: 'true',
    },
  },
});

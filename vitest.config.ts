import { defineConfig } from 'vitest/config';
import { testEnv } from './test/support/test-env.js';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    env: testEnv,
    // Runs once before any test: creates and migrates the test database.
    globalSetup: ['test/support/global-setup.ts'],
    // Every test file shares one database and empties it before each test. Running the
    // files one at a time stops one file's cleanup from deleting another file's rows.
    fileParallelism: false,
  },
});

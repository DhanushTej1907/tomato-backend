// Vitest runs this once before all test files: make sure the test database exists and
// has every migration. It does not import src/config.ts, because it runs before the test
// environment is applied; it takes the URL from test-env.ts instead.
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { TEST_DATABASE_URL } from './test-env.js';

export async function setup(): Promise<void> {
  const url = new URL(TEST_DATABASE_URL);
  const dbName = url.pathname.slice(1);

  // Tests empty every table. This guard means they can only ever do that to a database
  // whose name says it is for tests, never to a real one.
  if (!dbName.endsWith('_test')) {
    throw new Error(`Refusing to run tests against "${dbName}": the name must end in _test.`);
  }
  // CREATE DATABASE cannot take its name as a $1 parameter, so the name goes into the
  // SQL text. Allowing only these characters makes that safe.
  if (!/^[a-z0-9_]+$/.test(dbName)) {
    throw new Error(`Test database name "${dbName}" may contain only a-z, 0-9 and _.`);
  }

  // Connect to the built-in "postgres" database, because tomato_test may not exist yet.
  const adminUrl = new URL(TEST_DATABASE_URL);
  adminUrl.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  try {
    await admin.connect();
  } catch (error) {
    throw new Error(
      `Cannot reach the local Postgres (${(error as Error).message}). ` +
        'Is Docker running? Run: docker compose up -d',
    );
  }
  try {
    const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (found.rowCount === 0) {
      await admin.query(`CREATE DATABASE "${dbName}"`);
    }
  } finally {
    await admin.end();
  }

  // Apply any migration the test database has not had yet. Safe to repeat.
  const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  try {
    await migrate(drizzle(pool), { migrationsFolder: 'drizzle' });
  } finally {
    await pool.end();
  }
}

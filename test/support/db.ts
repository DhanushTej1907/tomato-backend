// Empties the test database between tests, so each test starts from nothing.
import { pool } from '../../src/db/client.js';
import { config } from '../../src/config.js';

/**
 * Deletes every row in every table of the public schema with one TRUNCATE.
 * The table list is read from Postgres, so tables added later are included without
 * editing this file. Drizzle's own record of applied migrations lives in the "drizzle"
 * schema, so it is left alone.
 */
export async function resetDb(): Promise<void> {
  // Same guard as global-setup.ts: never empty a database that is not for tests.
  if (!new URL(config.DATABASE_URL).pathname.endsWith('_test')) {
    throw new Error('resetDb() refused: DATABASE_URL is not a *_test database.');
  }
  const { rows } = await pool.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
  );
  if (rows.length === 0) return;
  const tables = rows.map((row) => `"public"."${row.tablename}"`).join(', ');
  // CASCADE: tables point at each other with foreign keys; truncating them together is allowed.
  await pool.query(`TRUNCATE ${tables} RESTART IDENTITY CASCADE`);
}

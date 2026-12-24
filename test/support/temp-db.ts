// Creating, migrating and dropping test databases. global-setup.ts uses it for the shared
// tomato_test database; a test that changes the schema (drops an index) uses it for a
// database of its own, so no other test ever sees that change.
// It does not import src/config.ts: global-setup runs before the test environment exists.
import { randomBytes } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { TEST_DATABASE_URL } from './test-env.js';

/** The database name in a URL, checked: it must end in _test and use only a-z, 0-9 and _. */
function testDbName(url: string): string {
  const name = new URL(url).pathname.slice(1);
  // Tests empty or drop these databases. This guard means they can only ever do that to a
  // database whose name says it is for tests, never to a real one.
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to use "${name}" for tests: the name must end in _test.`);
  }
  // CREATE and DROP DATABASE cannot take the name as a $1 parameter, so it goes into the
  // SQL text. Allowing only these characters makes that safe.
  if (!/^[a-z0-9_]+$/.test(name)) {
    throw new Error(`Test database name "${name}" may contain only a-z, 0-9 and _.`);
  }
  return name;
}

/** Runs `work` on a connection to the built-in "postgres" database (the target may not exist yet). */
async function withAdmin<T>(url: string, work: (admin: pg.Client) => Promise<T>): Promise<T> {
  const adminUrl = new URL(url);
  adminUrl.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  try {
    await admin.connect();
  } catch (error) {
    throw new Error(
      `Cannot reach the local Postgres (${(error as Error).message}). Is Docker running? Run: docker compose up -d`,
    );
  }
  try {
    return await work(admin);
  } finally {
    await admin.end();
  }
}

/** Creates the database if it does not exist yet. */
export async function ensureDatabase(url: string): Promise<void> {
  const name = testDbName(url);
  await withAdmin(url, async (admin) => {
    const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (found.rowCount === 0) await admin.query(`CREATE DATABASE "${name}"`);
  });
}

/** Applies every migration in drizzle/ that the database has not had yet. Safe to repeat. */
export async function migrateDatabase(url: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: url });
  try {
    await migrate(drizzle(pool), { migrationsFolder: 'drizzle' });
  } finally {
    await pool.end();
  }
}

/** A URL for a new, not yet created database next to tomato_test, with a random name. */
export function tempDatabaseUrl(): string {
  const url = new URL(TEST_DATABASE_URL);
  url.pathname = `/tomato_tmp_${randomBytes(6).toString('hex')}_test`;
  return url.toString();
}

/** Creates and migrates the database at `url` (from tempDatabaseUrl). */
export async function createTempDatabase(url: string): Promise<void> {
  await ensureDatabase(url);
  await migrateDatabase(url);
}

/** Drops the database, closing any connection still open to it. */
export async function dropTempDatabase(url: string): Promise<void> {
  const name = testDbName(url);
  if (!name.startsWith('tomato_tmp_')) throw new Error(`Refusing to drop "${name}": not a temporary database.`);
  await withAdmin(url, (admin) => admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
}

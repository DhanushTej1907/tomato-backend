// One connection pool for the whole process. A pool keeps a few open connections and
// lends one to each query, which is faster than connecting every time.
// Creating the pool opens no connection; the first query does. So /health, which runs no
// query, still never touches Postgres (CLAUDE.md rule 11).
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { config } from '../config.js';
import * as schema from './schema.js';

export const pool = new pg.Pool({ connectionString: config.DATABASE_URL });

export const db = drizzle(pool, { schema });

export type Db = typeof db;

/** The handle db.transaction() passes to its callback. Functions that must run inside a caller's transaction take one. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Closes every pooled connection. Call once on shutdown, and at the end of a test file. */
export async function closeDb(): Promise<void> {
  await pool.end();
}

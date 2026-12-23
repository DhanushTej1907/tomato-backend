// One connection pool for the whole process. A pool keeps a few open connections and
// lends one to each query, which is faster than connecting every time.
// Creating the pool opens no connection; the first query does. So /health, which runs no
// query, still never touches Postgres (CLAUDE.md rule 11).
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { config } from '../config.js';
import * as schema from './schema.js';

export const pool = new pg.Pool({ connectionString: config.DATABASE_URL });

// Neon can close a connection while it sits idle in the pool (scale to zero, compute
// restarts). pg reports that as an 'error' event on the pool, and an 'error' event with no
// listener crashes the whole Node process. With this listener the pool just drops that
// connection and opens a new one for the next query. Only the message is logged: the error
// object can contain connection details.
pool.on('error', (error) => {
  console.error('Postgres idle connection error:', error.message);
});

export const db = drizzle(pool, { schema });

export type Db = typeof db;

/** The handle db.transaction() passes to its callback. Functions that must run inside a caller's transaction take one. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Closes every pooled connection. Call once on shutdown, and at the end of a test file. */
export async function closeDb(): Promise<void> {
  await pool.end();
}

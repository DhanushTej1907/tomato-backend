// `npm run db:migrate`: applies every migration in drizzle/ that this database has not
// had yet. Drizzle records the applied ones in the table drizzle.__drizzle_migrations,
// so running this twice is safe: the second run does nothing.
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { closeDb, db } from './client.js';

try {
  await migrate(db, { migrationsFolder: 'drizzle' });
  console.log('Migrations applied.');
} catch (error) {
  // Print only the message: a connection error object can include the connection string.
  console.error('Migration failed:', (error as Error).message);
  process.exitCode = 1;
} finally {
  await closeDb();
}

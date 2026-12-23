// Settings for drizzle-kit, the command-line tool that writes migration SQL from
// src/db/schema.ts. `generate` only compares files, so no database URL is needed here.
// Migrations are applied by src/db/migrate.ts (`npm run db:migrate`).
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
});

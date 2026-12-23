// `npm run db:seed`: creates the public test logins from README.md. Safe to repeat.
import { seedTestLogins, TEST_LOGINS } from '../modules/auth/test-logins.js';
import { closeDb } from './client.js';

try {
  await seedTestLogins();
  console.log('Test logins ready (password in README.md, "Test logins"):');
  for (const login of TEST_LOGINS) {
    console.log(`  ${login.role.padEnd(10)} ${login.email}${login.readOnly ? '  (read-only)' : ''}`);
  }
} catch (error) {
  console.error('Seed failed:', (error as Error).message);
  process.exitCode = 1;
} finally {
  await closeDb();
}

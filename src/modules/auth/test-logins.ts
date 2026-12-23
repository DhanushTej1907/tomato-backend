// The four public test logins listed in README.md, one per role.
// The password is public on purpose and protects nothing. That is why the admin login is
// read-only: anyone can use it, so it must not be able to change anything.
import bcrypt from 'bcryptjs';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { restaurants, riders, users } from '../../db/schema.js';
import { BCRYPT_COST } from './service.js';
import type { Role } from './tokens.js';

export const TEST_LOGIN_PASSWORD = 'tomato-demo-123';

export const TEST_LOGINS: { email: string; role: Role; name: string; readOnly: boolean }[] = [
  { email: 'customer@tomato.test', role: 'customer', name: 'Test Customer', readOnly: false },
  { email: 'restaurant@tomato.test', role: 'restaurant', name: 'Test Restaurant Owner', readOnly: false },
  { email: 'rider@tomato.test', role: 'rider', name: 'Test Rider', readOnly: false },
  { email: 'admin@tomato.test', role: 'admin', name: 'Read-only Admin', readOnly: true },
];

/** Creates the test logins, or resets them to these values. Safe to run any number of times. */
export async function seedTestLogins(): Promise<void> {
  const passwordHash = await bcrypt.hash(TEST_LOGIN_PASSWORD, BCRYPT_COST);

  await db.transaction(async (tx) => {
    for (const login of TEST_LOGINS) {
      // Upsert: insert, or if the email exists, reset its fields (so a changed role or a
      // read_only flag is always put back).
      const [user] = await tx
        .insert(users)
        .values({ ...login, passwordHash })
        .onConflictDoUpdate({
          target: users.email,
          set: { role: login.role, name: login.name, readOnly: login.readOnly, passwordHash },
        })
        .returning({ id: users.id });

      if (login.role === 'rider') {
        await tx.insert(riders).values({ userId: user!.id, capacity: 2 }).onConflictDoNothing();
      }
      if (login.role === 'restaurant') {
        const [existing] = await tx
          .select({ id: restaurants.id })
          .from(restaurants)
          .where(eq(restaurants.ownerUserId, user!.id))
          .limit(1);
        if (!existing) {
          // Central Bengaluru (MG Road).
          await tx.insert(restaurants).values({
            ownerUserId: user!.id,
            name: 'Test Kitchen',
            lat: 12.9756,
            lng: 77.6066,
          });
        }
      }
    }
  });
}

/** Used by a test to check that seeding twice creates no duplicates. */
export async function countTestLoginUsers(): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(users)
    .where(inArray(users.email, TEST_LOGINS.map((login) => login.email)));
  return row?.n ?? 0;
}

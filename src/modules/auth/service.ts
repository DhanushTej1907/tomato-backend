// Login: check email and password, then collect what goes into the token.
import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { restaurants, riders, users } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { claimsFor, type TokenClaims } from './tokens.js';

// bcrypt work factor: 2^10 rounds, about 50-100 ms per check. Slow on purpose, so a
// stolen password_hash column is expensive to guess against.
export const BCRYPT_COST = 10;

// Users created by /api/eval/actors have this instead of a hash. bcrypt.compare
// returns false for it, so they can never log in with a password.
export const NO_LOGIN_PASSWORD_HASH = '!no-login';

// Compared against when the email is unknown, so an unknown email takes as long as a
// wrong password. Otherwise response time would reveal which emails exist.
const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', BCRYPT_COST);

export interface LoginResult {
  claims: TokenClaims;
  user: { id: string; role: TokenClaims['role']; name: string };
}

export async function login(email: string, password: string): Promise<LoginResult> {
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.email, email.trim().toLowerCase()))
    .limit(1);

  const passwordOk = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !passwordOk) {
    // Same answer for both cases, so the response does not reveal which emails exist.
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is wrong');
  }

  // Riders and restaurant owners carry their rider or restaurant id in the token, so later
  // checks such as "is this your rider id?" need no query.
  let riderId: string | null = null;
  let restaurantId: string | null = null;
  if (user.role === 'rider') {
    const [rider] = await db.select({ id: riders.id }).from(riders).where(eq(riders.userId, user.id));
    riderId = rider?.id ?? null;
  } else if (user.role === 'restaurant') {
    // An owner could have several restaurants; test owners have one, and the token holds the first.
    const [restaurant] = await db
      .select({ id: restaurants.id })
      .from(restaurants)
      .where(eq(restaurants.ownerUserId, user.id))
      .orderBy(restaurants.createdAt)
      .limit(1);
    restaurantId = restaurant?.id ?? null;
  }

  return {
    claims: claimsFor(user, { riderId, restaurantId }),
    user: { id: user.id, role: user.role, name: user.name },
  };
}

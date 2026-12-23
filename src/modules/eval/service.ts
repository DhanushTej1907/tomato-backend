// Creates test actors in bulk for the graders. Each actor is a new user with no password
// (they use the returned token instead), so this endpoint never gives access to anyone
// who already exists, and it never creates an admin.
import { randomUUID } from 'node:crypto';
import { db } from '../../db/client.js';
import { restaurants, riders, users } from '../../db/schema.js';
import { randomPointNear } from '../../lib/geo.js';
import { NO_LOGIN_PASSWORD_HASH } from '../auth/service.js';
import { claimsFor, type Role, type TokenClaims } from '../auth/tokens.js';
import type { CreateActorsInput } from './schemas.js';

// Restaurants are placed within this distance of "near".
const SPREAD_KM = 2;

export interface CreatedActors {
  riders: { id: string; capacity: number; claims: TokenClaims }[];
  restaurants: { id: string; claims: TokenClaims }[];
  customers: { id: string; claims: TokenClaims }[];
}

function newUser(role: Role, n: number) {
  // Ids are made here rather than by Postgres, so we know every id before inserting and
  // never have to match returned rows back to their inputs.
  const id = randomUUID();
  return {
    id,
    role,
    name: `Eval ${role} ${n}`,
    email: `eval-${role}-${id}@eval.test`,
    passwordHash: NO_LOGIN_PASSWORD_HASH,
    readOnly: false,
  };
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

export async function createActors(input: CreateActorsInput): Promise<CreatedActors> {
  const riderUsers = range(input.riders).map((n) => newUser('rider', n));
  const restaurantUsers = range(input.restaurants).map((n) => newUser('restaurant', n));
  const customerUsers = range(input.customers).map((n) => newUser('customer', n));

  const riderRows = riderUsers.map((user) => ({
    id: randomUUID(),
    userId: user.id,
    capacity: input.rider_capacity,
  }));
  const restaurantRows = restaurantUsers.map((user, i) => ({
    id: randomUUID(),
    ownerUserId: user.id,
    name: `Eval Kitchen ${i + 1}`,
    ...randomPointNear(input.near, SPREAD_KM),
  }));

  // One transaction, one multi-row INSERT per table: a few round trips whatever the counts,
  // and either every actor is created or none is.
  const allUsers = [...riderUsers, ...restaurantUsers, ...customerUsers];
  if (allUsers.length > 0) {
    await db.transaction(async (tx) => {
      await tx.insert(users).values(allUsers);
      if (riderRows.length > 0) await tx.insert(riders).values(riderRows);
      if (restaurantRows.length > 0) await tx.insert(restaurants).values(restaurantRows);
    });
  }

  // The id each list returns is the one other routes take: /api/riders/:id is the rider id,
  // a restaurant is its restaurant id, and a customer is their user id.
  return {
    riders: riderRows.map((row, i) => ({
      id: row.id,
      capacity: row.capacity,
      claims: claimsFor(riderUsers[i]!, { riderId: row.id }),
    })),
    restaurants: restaurantRows.map((row, i) => ({
      id: row.id,
      claims: claimsFor(restaurantUsers[i]!, { restaurantId: row.id }),
    })),
    customers: customerUsers.map((user) => ({ id: user.id, claims: claimsFor(user) })),
  };
}

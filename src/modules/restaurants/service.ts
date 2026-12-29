import { asc, eq, ne } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { restaurants, users } from '../../db/schema.js';
import { NO_LOGIN_PASSWORD_HASH } from '../auth/service.js';
import type { RestaurantsResponse } from './schemas.js';

/**
 * The restaurants a customer can order from, by name. Only those whose owner can log in:
 * nobody would ever cook for the others, which are test actors (/api/eval/actors).
 */
export async function listRestaurants(): Promise<RestaurantsResponse> {
  const rows = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      lat: restaurants.lat,
      lng: restaurants.lng,
      avg_prep_min: restaurants.avgPrepMin,
    })
    .from(restaurants)
    .innerJoin(users, eq(users.id, restaurants.ownerUserId))
    .where(ne(users.passwordHash, NO_LOGIN_PASSWORD_HASH))
    .orderBy(asc(restaurants.name), asc(restaurants.id));
  return { restaurants: rows };
}

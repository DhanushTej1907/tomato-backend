// The website's demo. One visitor gets a customer, a restaurant and a rider of their own, and
// the visitor's browser plays all three through the normal public API. Nothing here places,
// dispatches or delivers an order.
import { randomUUID } from 'node:crypto';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { orders, restaurants, riders, users } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import { randomPointNear, type Point } from '../../lib/geo.js';
import { NO_LOGIN_PASSWORD_HASH } from '../auth/service.js';
import { claimsFor, type AuthUser, type Role, type TokenClaims } from '../auth/tokens.js';
import { assertCanViewOrder, changeOrderStatus, getOrder } from '../orders/service.js';
import type { WebhookResponse } from '../payments/schemas.js';
import { receiveWebhook } from '../payments/service.js';
import { signPayload } from '../payments/signature.js';
import { recordPing } from '../riders/location.js';

export interface DemoSettings {
  sessionMinutes: number;
  sessionsPerDay: number;
  sessionsPerIpHour: number;
}

/** The website shows a recorded demo when it gets this code. */
export function demoLimitReached(limit: 'ip_hour' | 'server_day', retryAfter: number): AppError {
  const message =
    limit === 'ip_hour' ? 'Too many demos from this address, please try again later' : 'All demos for today are used, please try again later';
  return new AppError(429, 'DEMO_LIMIT_REACHED', message, { limit, retry_after: retryAfter });
}

// Central Bengaluru (MG Road). All demos are here and still never meet: dispatch compares
// demo_session_id (dispatch/offers.ts).
const CITY_CENTRE: Point = { lat: 12.9756, lng: 77.6066 };
const RESTAURANT_SPREAD_KM = 1.5;
// Fixed distances, so every demo takes about the same time, in a random direction.
const RIDER_KM = 0.8;
const DROP_KM = 1.5;

/** A point exactly `km` away in a random direction: randomPointNear takes the distance from its first random number. */
function pointAtDistance(from: Point, km: number): Point {
  const numbers = [1, Math.random()];
  return randomPointNear(from, km, () => numbers.shift()!);
}

function demoUser(role: Role, name: string) {
  const id = randomUUID();
  return { id, role, name, email: `demo-${role}-${id}@demo.test`, passwordHash: NO_LOGIN_PASSWORD_HASH, readOnly: false };
}

export interface DemoSession {
  sessionId: string;
  customer: { id: string; claims: TokenClaims };
  restaurant: { id: string; claims: TokenClaims; name: string; location: Point };
  rider: { id: string; claims: TokenClaims; location: Point };
  drop: Point;
}

/** Creates one visitor's three actors, or throws 429 DEMO_LIMIT_REACHED if today's demos are used up. */
export async function createDemoSession(settings: DemoSettings, log: FastifyBaseLogger): Promise<DemoSession> {
  const sessionId = randomUUID();
  const customer = demoUser('customer', 'Demo Customer');
  const owner = demoUser('restaurant', 'Demo Restaurant Owner');
  const riderUser = demoUser('rider', 'Demo Rider');
  const location = randomPointNear(CITY_CENTRE, RESTAURANT_SPREAD_KM);
  const restaurant = { id: randomUUID(), ownerUserId: owner.id, name: 'Demo Kitchen', ...location, demoSessionId: sessionId };
  const rider = { id: randomUUID(), userId: riderUser.id, demoSessionId: sessionId };
  const riderStart = pointAtDistance(location, RIDER_KM);

  await db.transaction(async (tx) => {
    // One at a time: without this lock two visitors could both count 39 and both become number
    // 40. Counted in Postgres, so a restart does not start the day again.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('demo-sessions', 0))`);
    const [today] = await tx
      .select({
        started: sql<number>`count(*)::int`,
        // When the oldest of them is 24 hours old, a place becomes free.
        nextFreeInSeconds: sql<number>`ceil(extract(epoch FROM (min(${restaurants.createdAt}) + interval '24 hours' - now())))::int`,
      })
      .from(restaurants)
      .where(and(isNotNull(restaurants.demoSessionId), sql`${restaurants.createdAt} > now() - interval '24 hours'`));
    if (today!.started >= settings.sessionsPerDay) throw demoLimitReached('server_day', today!.nextFreeInSeconds);

    await tx.insert(users).values([customer, owner, riderUser]);
    await tx.insert(restaurants).values(restaurant);
    await tx.insert(riders).values(rider);
  });

  // So the rider can get an offer before the page sends its first ping. Like the test actors:
  // without Redis the demo still starts, and the rider appears with their first ping.
  try {
    await recordPing(rider.id, riderStart.lat, riderStart.lng);
  } catch (error) {
    log.warn({ reason: (error as Error).message }, 'demo: could not record the starting position');
  }

  const claims = (user: typeof customer, ids?: Parameters<typeof claimsFor>[1]): TokenClaims => ({ ...claimsFor(user, ids), demo: true });
  return {
    sessionId,
    customer: { id: customer.id, claims: claims(customer) },
    restaurant: { id: restaurant.id, claims: claims(owner, { restaurantId: restaurant.id }), name: restaurant.name, location },
    rider: { id: rider.id, claims: claims(riderUser, { riderId: rider.id }), location: riderStart },
    drop: pointAtDistance(location, DROP_KM),
  };
}

/**
 * Cancels the orders of ended demos that still wait for a rider: the visitor closed the page, so
 * nobody can take them any more, and dispatch would search every 30 s for ever. Other
 * abandoned orders cost nothing and stay as they are. Returns how many it cancelled. Never throws.
 */
export async function cancelAbandonedDemoOrders(sessionMinutes: number, log: FastifyBaseLogger): Promise<number> {
  let cancelled = 0;
  try {
    const abandoned = await db
      .select({ orderId: orders.id, restaurantId: restaurants.id, ownerUserId: restaurants.ownerUserId })
      .from(orders)
      .innerJoin(restaurants, eq(restaurants.id, orders.restaurantId))
      .where(
        and(
          isNotNull(restaurants.demoSessionId),
          sql`${restaurants.createdAt} <= now() - ${sessionMinutes} * interval '1 minute'`,
          eq(orders.status, 'READY'),
          isNull(orders.riderId),
        ),
      );
    for (const { orderId, restaurantId, ownerUserId } of abandoned) {
      // As the demo's own restaurant, through the normal function with its locks and guards.
      const restaurant: AuthUser = { userId: ownerUserId, role: 'restaurant', restaurantId, riderId: null, readOnly: false };
      await changeOrderStatus(restaurant, orderId, 'CANCELLED');
      cancelled++;
    }
  } catch (error) {
    // The next demo's clean-up tries again.
    log.warn({ reason: (error as Error).message }, 'demo: clean-up stopped');
  }
  if (cancelled > 0) log.info({ cancelled }, 'demo: cancelled orders of ended demos');
  return cancelled;
}

/**
 * A pretend payment for the customer's own order. The server plays the payment provider: it
 * writes the event, signs it and gives it to the same function as the real webhook. The secret
 * never leaves the server, and the amount comes from the database, not from the browser.
 */
export async function payForDemo(user: AuthUser, orderId: string): Promise<WebhookResponse> {
  const order = await getOrder(orderId);
  assertCanViewOrder(user, order); // the route lets in customers only, so this means: their own order

  const event = {
    // One id per order: a second click is a repeated event, which changes nothing.
    id: `demo_${order.id}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.totalPaise / 100 },
  };
  const rawBody = Buffer.from(JSON.stringify(event));
  const signature = signPayload(config.PAYMENT_WEBHOOK_SECRET, rawBody, Math.floor(Date.now() / 1000));
  return receiveWebhook(signature, rawBody);
}

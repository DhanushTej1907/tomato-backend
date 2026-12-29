// Helpers for dispatch tests: positions near a test restaurant, pings, and waiting for
// something the background worker does.
import { eq } from 'drizzle-orm';
import { db } from '../../src/db/client.js';
import { offers } from '../../src/db/schema.js';
import { resetSearchesForTests } from '../../src/modules/dispatch/searches.js';
import { recordPing, resetLastPingForTests } from '../../src/modules/riders/location.js';

/** Where test restaurants are (the factories' default). */
export const CENTER = { lat: 12.9716, lng: 77.5946 };

/** A point `km` kilometres due north of CENTER (one degree of latitude is about 111.2 km). */
export function kmNorth(km: number) {
  return { lat: CENTER.lat + km / 111.2, lng: CENTER.lng };
}

/** A point this many km north and east of another (negative: south, west). */
export function kmFrom(point: { lat: number; lng: number }, north: number, east: number) {
  const kmPerDegree = 111.195;
  return {
    lat: point.lat + north / kmPerDegree,
    lng: point.lng + east / (kmPerDegree * Math.cos((point.lat * Math.PI) / 180)),
  };
}

/** The rider pings from `km` km north of the restaurant, now. */
export async function pingAt(riderId: string, km: number): Promise<void> {
  const point = kmNorth(km);
  await recordPing(riderId, point.lat, point.lng);
}

/** Forgets every ping and every search, as if the server had just started. */
export function resetDispatchMemory(): void {
  resetLastPingForTests();
  resetSearchesForTests();
}

/** Polls `check` every 50 ms until it returns something truthy, or fails after `timeoutMs`. */
export async function waitFor<T>(check: () => Promise<T>, timeoutMs = 8_000, what = 'condition'): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(50);
  }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The first ping after a quiet spell starts a reconciler run in the background. Tests that
 * call dispatch functions themselves wait for it to finish first, so it cannot pick up
 * the orders they create next.
 */
export const settle = () => sleep(300);

export const offersFor = (orderId: string) => db.select().from(offers).where(eq(offers.orderId, orderId));

/** The order's PENDING offer, if any. */
export async function pendingOffer(orderId: string) {
  return (await offersFor(orderId)).find((offer) => offer.status === 'PENDING');
}

// The batching rules are pure functions, so they are checked by hand here: no database, no Redis.
import { describe, expect, it } from 'vitest';
import { estimateEtaMinutes, isDeliveredFirst, routeKm } from '../src/lib/eta.js';
import { haversineKm } from '../src/lib/geo.js';
import { canBatch, MAX_DETOUR, rankRiders, type RouteOrder } from '../src/modules/dispatch/scoring.js';
import { CENTER, kmFrom } from './support/dispatch.js';

const order = (fields: Partial<RouteOrder> = {}): RouteOrder => ({ status: 'READY', restaurant: CENTER, drop: kmFrom(CENTER, 3, 0), ...fields });

// The example in ARCHITECTURE.md: the first customer lives 3 km north of the restaurant, the
// second one some way east of the first.
const first = order();
const eastOfFirst = (km: number) => order({ drop: kmFrom(CENTER, 3, km) });
/** How much further the second customer's food travels: 0.265 is 26.5 %. */
const secondDetour = (km: number) => {
  const { drop } = eastOfFirst(km);
  return routeKm([CENTER, first.drop, drop]) / haversineKm(CENTER, drop) - 1;
};

describe('canBatch: the detour', () => {
  it('1 km east is 26.5 % further: yes. 1.4 km east is 32.9 %: no', () => {
    expect(secondDetour(1)).toBeCloseTo(0.265, 3);
    expect(canBatch(first, eastOfFirst(1))).toBe(true);
    expect(secondDetour(1.4)).toBeCloseTo(0.329, 3);
    expect(canBatch(first, eastOfFirst(1.4))).toBe(false);
  });

  it('just under 30 % is a batch and just over is not', () => {
    // Exactly 30 % is at about 1.2005 km east.
    expect(secondDetour(1.198)).toBeLessThan(MAX_DETOUR);
    expect(secondDetour(1.198)).toBeGreaterThan(MAX_DETOUR - 0.001);
    expect(canBatch(first, eastOfFirst(1.198))).toBe(true);
    expect(secondDetour(1.203)).toBeGreaterThan(MAX_DETOUR);
    expect(secondDetour(1.203)).toBeLessThan(MAX_DETOUR + 0.001);
    expect(canBatch(first, eastOfFirst(1.203))).toBe(false);
  });

  it('protects a customer near the restaurant from waiting for a far drop first', () => {
    const near = order({ drop: kmFrom(CENTER, 0.5, 0) });
    expect(canBatch(first, near)).toBe(false);
    // The other way round it is on the way: the near one is dropped first.
    expect(canBatch(near, first)).toBe(true);
  });

  it('protects the first customer too when the second restaurant is the wrong way', () => {
    // The first customer lives 1 km north. A restaurant 0.4 km south adds 0.8 km: 80 %.
    const close = order({ drop: kmFrom(CENTER, 1, 0) });
    expect(canBatch(close, order({ restaurant: kmFrom(CENTER, -0.4, 0), drop: kmFrom(CENTER, 1, 0) }))).toBe(false);
    expect(canBatch(close, order({ restaurant: kmFrom(CENTER, 0.4, 0), drop: kmFrom(CENTER, 1, 0) }))).toBe(true);
  });

  it('works when a customer is at the restaurant itself (nothing to divide by)', () => {
    const atRestaurant = order({ drop: CENTER });
    expect(canBatch(first, atRestaurant)).toBe(false);
    expect(canBatch(atRestaurant, atRestaurant)).toBe(true);
  });
});

describe('canBatch: restaurants and status', () => {
  it('takes restaurants up to 500 m apart', () => {
    const from = (km: number) => order({ restaurant: kmFrom(CENTER, 0, km) });
    expect(canBatch(first, from(0.4))).toBe(true);
    expect(canBatch(first, from(0.499))).toBe(true);
    expect(canBatch(first, from(0.501))).toBe(false);
    expect(canBatch(first, from(0.6))).toBe(false);
  });

  it('never with an order that is picked up or finished', () => {
    for (const status of ['PICKED_UP', 'DELIVERED', 'CANCELLED']) {
      expect(canBatch(order({ status }), order())).toBe(false);
      expect(canBatch(order(), order({ status }))).toBe(false);
    }
  });
});

describe('rankRiders', () => {
  const rider = (riderId: string, distanceKm: number, openOrders: RouteOrder[] = []) => ({ riderId, distanceKm, openOrders });
  const far = order({ drop: kmFrom(CENTER, -3, 0) });

  it('puts batch riders first, then free, then busy ones, each nearest first', () => {
    const ranked = rankRiders(order(), [
      rider('busy near', 0.1, [far]),
      rider('free near', 0.5),
      rider('batch near', 1, [order()]),
      rider('free far', 2),
      rider('batch far', 2.5, [order()]),
      rider('picked up', 0.2, [order({ status: 'PICKED_UP' })]),
      rider('two orders already', 0.3, [order(), order()]),
    ]);
    expect(ranked.map((r) => r.riderId)).toEqual([
      'batch near', 'batch far', 'free near', 'free far', 'busy near', 'picked up', 'two orders already',
    ]);
    expect(ranked.map((r) => r.group)).toEqual(['BATCH', 'BATCH', 'FREE', 'FREE', 'BUSY', 'BUSY', 'BUSY']);
  });

  it('never removes a rider, and without a batch it is nearest first as before', () => {
    expect(rankRiders(order(), [])).toEqual([]);
    expect(rankRiders(order(), [rider('b', 2), rider('a', 1)]).map((r) => r.riderId)).toEqual(['a', 'b']);
    expect(rankRiders(order(), [rider('only a busy one', 1, [far])])).toHaveLength(1);
  });
});

describe('the ETA in a batch', () => {
  const rider = kmFrom(CENTER, 0, -2); // 2 km from both restaurants' corner
  const restaurant2 = kmFrom(CENTER, 0, 0.4);
  const drop1 = kmFrom(CENTER, 3, 0);
  const drop2 = kmFrom(CENTER, 3, 1);
  const minutes = (...stops: { lat: number; lng: number }[]) => Math.ceil((routeKm([rider, ...stops]) * 1.3) / 20 * 60);
  /** Both ETAs, for these two statuses. */
  const etas = (status1: string, status2: string) => {
    const one = { status: status1, restaurant: CENTER, drop: drop1 };
    const two = { status: status2, restaurant: restaurant2, drop: drop2 };
    return [
      estimateEtaMinutes({ ...one, rider, mate: { ...two, deliveredFirst: false } }),
      estimateEtaMinutes({ ...two, rider, mate: { ...one, deliveredFirst: true } }),
    ];
  };

  it('counts every stop still ahead, at each stage', () => {
    expect(etas('READY', 'READY')).toEqual([minutes(CENTER, restaurant2, drop1), minutes(CENTER, restaurant2, drop1, drop2)]);
    expect(etas('PICKED_UP', 'READY')).toEqual([minutes(restaurant2, drop1), minutes(restaurant2, drop1, drop2)]);
    expect(etas('PICKED_UP', 'PICKED_UP')).toEqual([minutes(drop1), minutes(drop1, drop2)]);
    expect(etas('DELIVERED', 'PICKED_UP')).toEqual([null, minutes(drop2)]);
  });

  it('a cancelled mate leaves the route', () => {
    expect(etas('READY', 'CANCELLED')).toEqual([minutes(CENTER, drop1), null]);
    expect(etas('CANCELLED', 'READY')).toEqual([null, minutes(restaurant2, drop2)]);
  });

  it('delivers the order accepted first, first', () => {
    const at = (orderId: string, assignedAtMs: number) => ({ orderId, assignedAtMs });
    expect(isDeliveredFirst(at('b', 1), at('a', 2))).toBe(true);
    expect(isDeliveredFirst(at('a', 2), at('b', 1))).toBe(false);
    expect(isDeliveredFirst(at('a', 1), at('b', 1))).toBe(true);
  });
});

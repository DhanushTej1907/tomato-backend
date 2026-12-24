// The ETA is one pure function, so it is checked by hand here: no database, no Redis.
import { describe, expect, it } from 'vitest';
import { AVERAGE_SPEED_KMH, estimateEtaMinutes, ROAD_FACTOR } from '../src/lib/eta.js';
import { haversineKm } from '../src/lib/geo.js';

const RESTAURANT = { lat: 12.9716, lng: 77.5946 };
// One degree of latitude is about 111.2 km.
const north = (km: number) => ({ lat: RESTAURANT.lat + km / 111.2, lng: RESTAURANT.lng });
const DROP = north(-3); // the customer, 3 km south of the restaurant

const minutesFor = (km: number) => Math.ceil(((km * ROAD_FACTOR) / AVERAGE_SPEED_KMH) * 60);

describe('estimateEtaMinutes', () => {
  it('before pickup: rider to restaurant, plus restaurant to customer', () => {
    const rider = north(5);
    const km = haversineKm(rider, RESTAURANT) + haversineKm(RESTAURANT, DROP);
    expect(estimateEtaMinutes({ status: 'READY', rider, restaurant: RESTAURANT, drop: DROP })).toBe(minutesFor(km));
    // About 8 km x 1.3 / 20 km/h = 31.2 min, rounded up.
    expect(estimateEtaMinutes({ status: 'READY', rider, restaurant: RESTAURANT, drop: DROP })).toBe(32);
  });

  it('after pickup: rider to customer only', () => {
    const rider = north(1); // 4 km from the customer
    expect(estimateEtaMinutes({ status: 'PICKED_UP', rider, restaurant: RESTAURANT, drop: DROP })).toBe(
      minutesFor(haversineKm(rider, DROP)),
    );
    expect(estimateEtaMinutes({ status: 'PICKED_UP', rider, restaurant: RESTAURANT, drop: DROP })).toBe(16);
  });

  it('is at least 1 minute, even at the door', () => {
    expect(estimateEtaMinutes({ status: 'PICKED_UP', rider: DROP, restaurant: RESTAURANT, drop: DROP })).toBe(1);
  });

  it('falls as the rider gets closer', () => {
    const etas = [5, 3, 1].map((km) =>
      estimateEtaMinutes({ status: 'READY', rider: north(km), restaurant: RESTAURANT, drop: DROP }),
    );
    expect(etas).toEqual([32, 24, 16]);
  });

  it('is null without a rider position, and for any status but READY and PICKED_UP', () => {
    expect(estimateEtaMinutes({ status: 'READY', rider: null, restaurant: RESTAURANT, drop: DROP })).toBeNull();
    for (const status of ['PLACED', 'ACCEPTED', 'DELIVERED', 'CANCELLED']) {
      expect(estimateEtaMinutes({ status, rider: north(1), restaurant: RESTAURANT, drop: DROP })).toBeNull();
    }
  });
});

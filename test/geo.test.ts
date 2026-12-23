import { describe, expect, it } from 'vitest';
import { haversineKm, randomPointNear } from '../src/lib/geo.js';

describe('haversineKm', () => {
  it('matches a known distance', () => {
    // Bengaluru city centre to the airport (BLR): about 28 km in a straight line.
    const centre = { lat: 12.9716, lng: 77.5946 };
    const airport = { lat: 13.1989, lng: 77.7068 };

    expect(haversineKm(centre, airport)).toBeCloseTo(27.95, 0);
  });

  it('is zero for the same point', () => {
    expect(haversineKm({ lat: 10, lng: 20 }, { lat: 10, lng: 20 })).toBe(0);
  });
});

describe('randomPointNear', () => {
  const centre = { lat: 12.9716, lng: 77.5946 };

  it('always stays within the radius', () => {
    for (let i = 0; i < 1000; i++) {
      const point = randomPointNear(centre, 2);
      expect(haversineKm(centre, point)).toBeLessThanOrEqual(2.001);
    }
  });

  it('reaches the edge when the random number is 1', () => {
    // random() returns 1 then 0: full distance, bearing north.
    const values = [1, 0];
    const point = randomPointNear(centre, 2, () => values.shift()!);

    expect(haversineKm(centre, point)).toBeCloseTo(2, 2);
    expect(point.lat).toBeGreaterThan(centre.lat);
  });
});

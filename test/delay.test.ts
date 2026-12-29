// classifyDelay: every reason, just before and just after its limit. No database.
import { describe, expect, it } from 'vitest';
import { classifyDelay, type DelayInput } from '../src/modules/support/delay.js';

const base: DelayInput = { status: 'PLACED', waitingMin: 0, avgPrepMin: 15, untakenOffers: 0, rider: null, tripKm: 0 };
const why = (fields: Partial<DelayInput>) => classifyDelay({ ...base, ...fields });
const live = (km: number | null) => ({ locationStatus: 'LIVE' as const, kmToNextStop: km });

describe('classifyDelay', () => {
  it('PLACED: late after 5 minutes without payment', () => {
    expect(why({ waitingMin: 4.9 })).toBe('NOT_LATE');
    expect(why({ waitingMin: 5 })).toBe('PAYMENT_PENDING');
  });

  it("ACCEPTED: late after the restaurant's own preparation time", () => {
    expect(why({ status: 'ACCEPTED', waitingMin: 15 })).toBe('NOT_LATE');
    expect(why({ status: 'ACCEPTED', waitingMin: 15.1 })).toBe('RESTAURANT_PREP_SLOW');
    expect(why({ status: 'ACCEPTED', waitingMin: 15.1, avgPrepMin: 30 })).toBe('NOT_LATE');
  });

  it('READY without a rider: late after 2 minutes, and the offers tell why', () => {
    expect(why({ status: 'READY', waitingMin: 1.9, untakenOffers: 5 })).toBe('NOT_LATE');
    expect(why({ status: 'READY', waitingMin: 2, untakenOffers: 1 })).toBe('NO_RIDER_AVAILABLE');
    expect(why({ status: 'READY', waitingMin: 2, untakenOffers: 2 })).toBe('OFFERS_TIMING_OUT');
  });

  it('a far rider is normal at first, and late 5 minutes after taking the order', () => {
    const far = { status: 'READY' as const, rider: live(4), tripKm: 8 };
    expect(why({ ...far, waitingMin: 0 })).toBe('NOT_LATE');
    expect(why({ ...far, waitingMin: 4.9 })).toBe('NOT_LATE');
    expect(why({ ...far, waitingMin: 5 })).toBe('RIDER_FAR_AWAY');
  });

  it('a rider within 3 km is not far, and distance does not matter after pickup', () => {
    expect(why({ status: 'READY', rider: live(3), tripKm: 8, waitingMin: 5 })).toBe('NOT_LATE');
    expect(why({ status: 'READY', rider: live(3.1), tripKm: 8, waitingMin: 5 })).toBe('RIDER_FAR_AWAY');
    expect(why({ status: 'PICKED_UP', rider: live(7), tripKm: 8, waitingMin: 5 })).toBe('NOT_LATE');
  });

  it('a silent rider is stalled at once', () => {
    for (const locationStatus of ['STALE', 'UNKNOWN'] as const) {
      expect(why({ status: 'PICKED_UP', rider: { locationStatus, kmToNextStop: 1 }, tripKm: 1 })).toBe('RIDER_STALLED');
    }
  });

  it('a trip is stalled 10 minutes after it should have ended, also when Redis is down', () => {
    // 5 km x 1.3 / 20 km/h = 19.5 minutes, plus 10.
    for (const rider of [live(1), { locationStatus: 'UNAVAILABLE' as const, kmToNextStop: null }]) {
      expect(why({ status: 'PICKED_UP', rider, tripKm: 5, waitingMin: 29.4 })).toBe('NOT_LATE');
      expect(why({ status: 'PICKED_UP', rider, tripKm: 5, waitingMin: 29.6 })).toBe('RIDER_STALLED');
    }
  });

  it('finished orders have no reason', () => {
    expect(why({ status: 'DELIVERED', waitingMin: 999 })).toBeNull();
    expect(why({ status: 'CANCELLED', waitingMin: 999 })).toBeNull();
  });
});

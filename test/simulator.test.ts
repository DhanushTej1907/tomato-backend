// Tests for the load simulator (scripts/simulator/). First its judgement: it must notice a
// double assignment and an overloaded rider, and must not raise a false alarm. Then one small
// real run against a real local server, so the simulator keeps matching the API.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Ledger, percentile, type FinalOrder } from '../scripts/simulator/ledger.js';
import { findFailures, formatReport } from '../scripts/simulator/report.js';
import { positionAt, travelMs } from '../scripts/simulator/riders.js';
import { runSimulation } from '../scripts/simulator/run.js';
import { checkStream } from '../scripts/simulator/tracking.js';
import { formatUpstashEstimate } from '../scripts/simulator/redis-count.js';
import { buildApp } from '../src/app.js';
import { closeDb } from '../src/db/client.js';
import { startDispatch } from '../src/modules/dispatch/runner.js';
import { closeQueue } from '../src/queue/queue.js';
import { closeRedis } from '../src/redis.js';
import { resetDb } from './support/db.js';
import { resetDispatchMemory } from './support/dispatch.js';
import { expectNoInvariantBreaks } from './support/invariants.js';
import { resetRedis } from './support/redis.js';

afterAll(async () => {
  await closeQueue();
  await closeRedis();
  await closeDb();
});

/** A ledger with riders A and B (capacity 2) and the given orders. */
function ledgerWith(...orderIds: string[]): Ledger {
  const ledger = new Ledger(new Map([['A', 2], ['B', 2]]));
  for (const id of orderIds) ledger.orderCreated(id);
  return ledger;
}
const finals = (entries: Record<string, FinalOrder | null>) => new Map(Object.entries(entries));

describe('ledger: double assignment', () => {
  it('reports two riders who both got 200 for one order', () => {
    const ledger = ledgerWith('o1', 'o2');
    ledger.accepted('o1', 'A', 1);
    ledger.accepted('o2', 'A', 1);
    expect(ledger.doubleAssignments()).toEqual([]);
    ledger.accepted('o1', 'B', 2);
    expect(ledger.doubleAssignments()).toEqual(['order o1 was accepted by A and B']);
  });

  it('accepts a final read that matches', () => {
    const ledger = ledgerWith('o1', 'o2');
    ledger.accepted('o1', 'A', 1);
    ledger.delivered('o1', 2);
    const check = ledger.checkFinal(finals({ o1: { status: 'DELIVERED', riderId: 'A' }, o2: { status: 'READY', riderId: null } }));
    expect(check).toEqual({ mismatches: [], notVerified: [], overloadedRiders: [] });
  });

  it('reports a final rider other than the one who got 200, a lost rider, and one out of nowhere', () => {
    const ledger = ledgerWith('o1', 'o2', 'o3');
    ledger.accepted('o1', 'A', 1);
    ledger.accepted('o2', 'A', 1);
    const check = ledger.checkFinal(
      finals({ o1: { status: 'READY', riderId: 'B' }, o2: { status: 'READY', riderId: null }, o3: { status: 'READY', riderId: 'B' } }),
    );
    expect(check.mismatches).toHaveLength(3);
  });

  it('reports a delivery that did not last', () => {
    const ledger = ledgerWith('o1');
    ledger.accepted('o1', 'A', 1);
    ledger.delivered('o1', 2);
    expect(ledger.checkFinal(finals({ o1: { status: 'PICKED_UP', riderId: 'A' } })).mismatches).toHaveLength(1);
  });

  it('allows the rider whose accept got no answer, but nobody else', () => {
    const ledger = ledgerWith('o1', 'o2');
    ledger.acceptUnknown('o1', 'A');
    ledger.acceptUnknown('o2', 'A');
    const check = ledger.checkFinal(finals({ o1: { status: 'READY', riderId: 'A' }, o2: { status: 'READY', riderId: 'B' } }));
    expect(check.mismatches).toHaveLength(1);
  });

  it('says so when an order could not be read back', () => {
    const check = ledgerWith('o1', 'o2').checkFinal(finals({ o1: null }));
    expect(check.notVerified).toEqual(['o1', 'o2']);
  });
});

describe('ledger: capacity', () => {
  it('reports a third order on a rider with capacity 2', () => {
    const ledger = ledgerWith('o1', 'o2', 'o3');
    ledger.accepted('o1', 'A', 1);
    ledger.accepted('o2', 'A', 2);
    expect(ledger.capacityBreaches).toEqual([]);
    ledger.accepted('o3', 'A', 3);
    expect(ledger.capacityBreaches).toEqual(['rider A carried 3 orders, capacity 2']);
    expect(ledger.highestLoad).toBe(3);
  });

  it('raises no false alarm when a new accept answers before the DELIVERED reply arrives', () => {
    const ledger = ledgerWith('o1', 'o2', 'o3');
    ledger.accepted('o1', 'A', 1);
    ledger.accepted('o2', 'A', 2);
    ledger.deliverySent('o1', 'A'); // the server frees the rider at once, its reply is slow
    ledger.accepted('o3', 'A', 3);
    ledger.delivered('o1', 4);
    expect(ledger.capacityBreaches).toEqual([]);
  });

  it('counts the order again when DELIVERED was refused', () => {
    const ledger = ledgerWith('o1', 'o2', 'o3');
    ledger.accepted('o1', 'A', 1);
    ledger.accepted('o2', 'A', 2);
    ledger.deliverySent('o1', 'A');
    ledger.deliveryRefused('o1', 'A');
    ledger.accepted('o3', 'A', 3);
    expect(ledger.capacityBreaches).toHaveLength(1);
  });

  it('reports a rider with too many open orders in the final read', () => {
    const ledger = ledgerWith('o1', 'o2', 'o3', 'o4');
    for (const id of ['o1', 'o2', 'o3', 'o4']) ledger.acceptUnknown(id, 'A');
    const open = { status: 'PICKED_UP', riderId: 'A' };
    const check = ledger.checkFinal(finals({ o1: open, o2: open, o3: open, o4: { status: 'DELIVERED', riderId: 'A' } }));
    expect(check.overloadedRiders).toEqual(['rider A has 3 open orders, capacity 2']);
  });
});

describe('small calculations', () => {
  it('percentile returns a real value by nearest rank', () => {
    const values = Array.from({ length: 20 }, (_, i) => 20 - i); // 20..1, unsorted on purpose
    expect(percentile(values, 50)).toBe(10);
    expect(percentile(values, 95)).toBe(19);
    expect(percentile(values, 100)).toBe(20);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 50)).toBeNull();
  });

  it('moves a rider along a leg and stops at its end', () => {
    const leg = { from: { lat: 0, lng: 0 }, to: { lat: 1, lng: 2 }, startMs: 100, endMs: 200 };
    expect(positionAt(leg, 50)).toEqual({ lat: 0, lng: 0 });
    expect(positionAt(leg, 150)).toEqual({ lat: 0.5, lng: 1 });
    expect(positionAt(leg, 999)).toEqual({ lat: 1, lng: 2 });
  });

  it('travels at 20 km/h with the road factor, times the speed flag', () => {
    const oneKmNorth = { lat: 1 / 111.195, lng: 0 };
    // 1 km x 1.3 at 20 km/h is 234 s.
    expect(travelMs({ lat: 0, lng: 0 }, oneKmNorth, 1) / 1_000).toBeCloseTo(234, 0);
    expect(travelMs({ lat: 0, lng: 0 }, oneKmNorth, 30) / 1_000).toBeCloseTo(7.8, 1);
  });

  it('estimates 2 Redis commands per ping', () => {
    expect(formatUpstashEstimate({ orders: 300, riders: 100, limitS: 120 }).join(' ')).toContain('4800 of them are location pings');
  });
});

describe('checkStream', () => {
  const at = (lat: number) => ({ rider: { location: { lat, lng: 77 } } });
  const good = [
    { event: 'snapshot', data: { status: 'PLACED', rider: null } },
    { event: 'status', data: { status: 'READY' } },
    { event: 'location', data: at(12) },
    { event: 'heartbeat', data: {} },
    { event: 'status', data: { status: 'PICKED_UP' } },
    { event: 'location', data: at(12.1) },
    { event: 'status', data: { status: 'DELIVERED' } },
  ];
  const facts = { ended: true, delivered: true, positionsSent: 5 };

  it('passes a full stream', () => {
    expect(checkStream('o1', good, facts)).toMatchObject({ ok: true });
  });

  it.each([
    ['no snapshot', good.slice(1), facts],
    ['no final status', good.slice(0, -1), facts],
    ['a status going back', [...good.slice(0, 5), good[1]!, good[6]!], facts],
    ['a rider who never moves', good.filter((_, i) => i !== 5), facts],
    ['a stream left open', good, { ...facts, ended: false }],
    ['a stream cut before the end', good.slice(0, 4), { ...facts, delivered: false, positionsSent: 1 }],
  ])('fails on %s', (_name, events, given) => {
    expect(checkStream('o1', events, given)).toMatchObject({ ok: false });
  });
});

describe('a small real run', () => {
  beforeEach(async () => {
    await resetDb();
    await resetRedis();
    resetDispatchMemory();
  });

  const options = {
    orders: 12,
    riders: 8,
    customers: 3,
    durationS: 2,
    limitS: 45,
    speed: 150,
    ignoreRate: 0.3, // some offers run out (2 s in tests), so late accepts are tried too
    pingEveryMs: 500,
    pollEveryMs: 200,
    webhookSecret: 'whsec_test_fake',
  };
  const never = new AbortController().signal;

  async function withServer<T>(use: (baseUrl: string) => Promise<T>): Promise<T> {
    const app = await buildApp({ evalEnabled: true });
    const dispatch = startDispatch(app.log);
    try {
      return await use(await app.listen({ host: '127.0.0.1', port: 0 }));
    } finally {
      await app.close();
      await dispatch.stop();
    }
  }

  it('delivers every order and passes its own checks', { timeout: 70_000 }, async () => {
    const lines: string[] = [];
    const result = await withServer((baseUrl) =>
      runSimulation({ ...options, baseUrl }, { stop: never, hurry: never }, (line) => lines.push(line)),
    );

    const report = formatReport(result).join('\n');
    expect(findFailures(result), report).toEqual([]);
    expect(result.endedBecause).toBe('all orders delivered');
    expect(result.ledger.deliveredCount()).toBe(12);
    expect(result.streams).toHaveLength(4); // every 3rd of 12 orders
    // The database agrees with the simulator.
    await expectNoInvariantBreaks();
    // Neither the secret nor a token (every JWT starts with eyJ) is ever printed.
    const printed = `${lines.join('\n')}\n${report}`;
    expect(printed).not.toContain('whsec_');
    expect(printed).not.toContain('eyJ');
  });

  it('still verifies and reports when it is stopped early, and cancels unassigned orders', { timeout: 40_000 }, async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 2_500);
    // Every offer is ignored, so no order ever gets a rider.
    const result = await withServer((baseUrl) =>
      runSimulation({ ...options, ignoreRate: 1, baseUrl }, { stop: stop.signal, hurry: never }),
    );

    expect(result.endedBecause).toBe('interrupted');
    expect(result.finalCheck).toMatchObject({ mismatches: [], notVerified: [] });
    expect(result.ledger.orders.size).toBeGreaterThan(0);
    expect(result.cancelledAfterwards).toBe(result.ledger.orders.size);
    // Nothing was accepted, so nothing was proven: that must not count as a pass.
    expect(findFailures(result)).toEqual(['no order was ever accepted']);
    expect(formatReport(result).join('\n')).toContain('PARTIAL');
  });
});

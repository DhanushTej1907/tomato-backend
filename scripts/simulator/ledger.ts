// The simulator's notebook. It writes down what the server told us (this rider's accept got
// 200, this order was delivered) and at the end compares that with what the server says about
// each order. No network and no clock here, so test/simulator.test.ts can check every rule.

export interface OrderRecord {
  id: string;
  /** When we SENT "READY". Starting the clock here can only make our times look longer. */
  readySentAtMs: number | null;
  firstOfferSeenAtMs: number | null;
  acceptedAtMs: number | null;
  deliveredAtMs: number | null;
  /** One entry per accept that got 200. More than one is a double assignment. */
  acceptedBy: string[];
  /** Riders whose accept got no clear answer (network error, 5xx): it may have worked. */
  maybeAcceptedBy: string[];
}

/** What GET /api/orders/:id says at the end. */
export interface FinalOrder {
  status: string;
  riderId: string | null;
  /** The same on both orders of a batch. */
  batchId?: string | null;
}

export interface FinalCheck {
  /** Orders whose final rider or status is not what the replies we got promised. */
  mismatches: string[];
  /** Orders we could not read back, so nothing is proven about them. */
  notVerified: string[];
  /** Riders who carry more open orders than their capacity, by the final read. */
  overloadedRiders: string[];
}

export class Ledger {
  readonly orders = new Map<string, OrderRecord>();
  readonly capacityBreaches: string[] = [];
  highestLoad = 0;
  /** Accepts that succeeded after the server had already stopped listing the offer. Must stay 0. */
  lateAcceptsWon = 0;

  // The orders each rider certainly carries right now.
  private readonly carrying = new Map<string, Set<string>>();

  /** capacityOf: rider id -> how many orders that rider may carry. */
  constructor(private readonly capacityOf: Map<string, number>) {}

  orderCreated(id: string): void {
    this.orders.set(id, {
      id,
      readySentAtMs: null,
      firstOfferSeenAtMs: null,
      acceptedAtMs: null,
      deliveredAtMs: null,
      acceptedBy: [],
      maybeAcceptedBy: [],
    });
  }

  /** False for an order of an older run (or somebody else's). */
  isOurs(orderId: string): boolean {
    return this.orders.has(orderId);
  }

  readySent(orderId: string, nowMs: number): void {
    this.orders.get(orderId)!.readySentAtMs = nowMs;
  }

  offerSeen(orderId: string, nowMs: number): void {
    this.orders.get(orderId)!.firstOfferSeenAtMs ??= nowMs;
  }

  /** Call when the 200 for an accept ARRIVES. */
  accepted(orderId: string, riderId: string, nowMs: number): void {
    const order = this.orders.get(orderId)!;
    order.acceptedBy.push(riderId);
    order.acceptedAtMs ??= nowMs;
    this.addLoad(riderId, orderId);
  }

  acceptUnknown(orderId: string, riderId: string): void {
    this.orders.get(orderId)!.maybeAcceptedBy.push(riderId);
  }

  // Capacity without false alarms. The server raises a rider's load somewhere between our
  // accept request and its reply, and lowers it somewhere between our DELIVERED request and
  // its reply; we cannot see exactly when. So we count an order only while the rider holds it
  // for certain: from the accept's reply until just before DELIVERED is sent. Our number can
  // be lower than the true load for a moment but never higher, so if it goes over the
  // capacity, the true load did too.
  private addLoad(riderId: string, orderId: string): void {
    const held = this.carrying.get(riderId) ?? new Set<string>();
    this.carrying.set(riderId, held);
    held.add(orderId);
    this.highestLoad = Math.max(this.highestLoad, held.size);
    const capacity = this.capacityOf.get(riderId) ?? 0;
    if (held.size > capacity) {
      this.capacityBreaches.push(`rider ${riderId} carried ${held.size} orders, capacity ${capacity}`);
    }
  }

  /** Call just BEFORE sending DELIVERED. */
  deliverySent(orderId: string, riderId: string): void {
    this.carrying.get(riderId)?.delete(orderId);
  }

  /** The server clearly refused DELIVERED (a 4xx): the rider still carries the order. */
  deliveryRefused(orderId: string, riderId: string): void {
    this.addLoad(riderId, orderId);
  }

  delivered(orderId: string, nowMs: number): void {
    this.orders.get(orderId)!.deliveredAtMs = nowMs;
  }

  carries(riderId: string, orderId: string): boolean {
    return this.carrying.get(riderId)?.has(orderId) ?? false;
  }

  deliveredCount(): number {
    return [...this.orders.values()].filter((order) => order.deliveredAtMs !== null).length;
  }

  /** Orders for which more than one accept got 200. */
  doubleAssignments(): string[] {
    return [...this.orders.values()]
      .filter((order) => order.acceptedBy.length > 1)
      .map((order) => `order ${order.id} was accepted by ${order.acceptedBy.join(' and ')}`);
  }

  /** Compares the notebook with the final read of every order (null: could not be read). */
  checkFinal(finalOrders: Map<string, FinalOrder | null>): FinalCheck {
    const check: FinalCheck = { mismatches: [], notVerified: [], overloadedRiders: [] };
    const openByRider = new Map<string, number>();

    for (const order of this.orders.values()) {
      const final = finalOrders.get(order.id);
      if (!final) {
        check.notVerified.push(order.id);
        continue;
      }
      // With a clear 200, the order must have exactly that rider. Without one it must have no
      // rider, or one whose accept got no clear answer.
      const allowed = order.acceptedBy.length > 0 ? order.acceptedBy : [null, ...order.maybeAcceptedBy];
      if (!allowed.includes(final.riderId)) {
        check.mismatches.push(
          `order ${order.id}: rider_id is ${final.riderId}, but the accept that got 200 was from ${order.acceptedBy.join(' and ') || 'nobody'}`,
        );
      }
      if (order.deliveredAtMs !== null && final.status !== 'DELIVERED') {
        check.mismatches.push(`order ${order.id}: DELIVERED got 200, but the status is ${final.status}`);
      }
      if (final.riderId && (final.status === 'READY' || final.status === 'PICKED_UP')) {
        openByRider.set(final.riderId, (openByRider.get(final.riderId) ?? 0) + 1);
      }
    }

    for (const [riderId, open] of openByRider) {
      const capacity = this.capacityOf.get(riderId) ?? 0;
      if (open > capacity) check.overloadedRiders.push(`rider ${riderId} has ${open} open orders, capacity ${capacity}`);
    }
    return check;
  }
}

/**
 * The value that `percent` % of the values are at or below ("nearest rank": always one of the
 * real values, never an average). percentile(times, 50) is the median. null if there are none.
 */
export function percentile(values: number[], percent: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((percent / 100) * sorted.length) - 1)]!;
}

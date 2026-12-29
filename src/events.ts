// A small in-process event bus: one part of the app announces something, another reacts,
// and neither imports the other. In-process only: it does not cross to another server
// (live tracking re-reads Postgres on each heartbeat to cover that, see tracking/hub.ts).
import { EventEmitter } from 'node:events';
import type { orderStatus } from './db/schema.js';
import type { Point } from './lib/geo.js';

type OrderStatus = (typeof orderStatus.enumValues)[number];

/** An order changed: its status, or a rider was assigned. Emitted only after the commit. */
export interface OrderUpdate {
  orderId: string;
  status: OrderStatus;
  riderId: string | null;
}

/** A rider's position was stored. atMs is the ping's time (app clock, like riders:seen). */
export interface RiderMove {
  riderId: string;
  lat: number;
  lng: number;
  atMs: number;
}

/** One of the two orders of a batch, with what tracking needs for the other one's ETA. */
export interface BatchOrder {
  orderId: string;
  status: OrderStatus;
  assignedAtMs: number;
  restaurant: Point;
  drop: Point;
}

/** Two orders became one route. `first` is delivered first. */
export interface BatchFormed {
  first: BatchOrder;
  second: BatchOrder;
}

/** Every event and the arguments its listeners receive. */
interface AppEvents {
  /** A rider pinged after 75 s with no pings at all: dispatch wakes up (see dispatch/runner.ts). */
  ridersReturned: [];
  /** Emitted after the transaction commits, never inside it: a rolled-back change is never shown. */
  orderUpdated: [OrderUpdate];
  /** Emitted after the batch is committed. */
  batchFormed: [BatchFormed];
  /** Emitted after the ping is stored in Redis. */
  riderMoved: [RiderMove];
}

// Node's EventEmitter, typed with the list above, so emitting a misspelled event or the
// wrong arguments is a compile error.
export const events = new EventEmitter<AppEvents>();

/** Announces an order change. Call it only after the transaction that made the change has committed. */
export function announceOrder(order: { id: string; status: OrderStatus; riderId: string | null }): void {
  events.emit('orderUpdated', { orderId: order.id, status: order.status, riderId: order.riderId });
}

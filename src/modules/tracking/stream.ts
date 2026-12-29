// One open tracking connection. It remembers what it last sent and, when news arrives,
// sends only what changed: a `status`, `location` or `eta` event.
//
// Before its snapshot is sent it only collects news in `waiting`. The hub (hub.ts) adds the
// stream BEFORE the snapshot is read, so anything announced while Postgres and Redis are
// being read is held here and replayed after the snapshot: no update is lost in that gap.
import { removeStream } from './hub.js';
import type { SseOut } from './sse.js';
import {
  buildView,
  FINAL_STATUSES,
  mergeMate,
  mergeMateStatus,
  mergeOrder,
  mergePosition,
  type BatchMate,
  type KnownPosition,
  type OrderFacts,
  type OrderStatus,
  type TrackState,
  type TrackView,
} from './view.js';

/** A piece of news for a stream. */
export type Change =
  /** The order's status or rider, from an announcement or a heartbeat re-read. */
  | { kind: 'order'; status: OrderStatus; riderId: string | null }
  /** The order is in a batch with this one (null: a read that found no batch). */
  | { kind: 'mate'; mate: BatchMate | null }
  /** Another order of the same rider changed. Only matters if it is the batch mate. */
  | { kind: 'mateStatus'; orderId: string; status: OrderStatus }
  /**
   * A read of the location store. available: false means Redis could not be reached.
   * position is the rider's position, or null if none is stored.
   */
  | { kind: 'position'; available: boolean; position: KnownPosition | null };

const iso = (ms: number) => new Date(ms).toISOString();
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export class TrackStream {
  closed = false;
  /** The rider whose pings this stream receives. Only the hub changes it. */
  watchedRiderId: string | null = null;

  private state: TrackState | null = null;
  private waiting: Change[] = [];
  private sent: TrackView | null = null;

  constructor(
    readonly orderId: string,
    private readonly out: SseOut,
  ) {}

  /** News arrives. Held until the snapshot is sent; after that, applied and sent at once. */
  receive(change: Change, nowMs = Date.now()): void {
    if (this.closed) return;
    if (this.state === null) {
      this.waiting.push(change);
      return;
    }
    this.apply(change);
    this.sendChanges(nowMs);
  }

  /** Sends the snapshot, then everything that arrived while it was being read. */
  start(facts: OrderFacts, position: KnownPosition | null, positionUnavailable: boolean, nowMs = Date.now()): void {
    if (this.closed || this.state !== null) return;
    this.state = { ...facts, position, positionUnavailable };
    const view = buildView(this.state, nowMs);
    this.out.send('snapshot', { order_id: this.orderId, status: view.status, rider: view.rider, eta: view.eta, at: iso(nowMs) });
    this.sent = view;
    // A finished order: the snapshot is all there is to say.
    if (FINAL_STATUSES.includes(view.status)) {
      this.close();
      return;
    }
    // Replay the held news. Each piece is merged "forward only" (view.ts), so news that the
    // snapshot already includes changes nothing and sends nothing.
    const held = this.waiting;
    this.waiting = [];
    for (const change of held) this.receive(change, nowMs);
  }

  /** Every heartbeat: send what time alone changed (a position going stale), then `heartbeat`. */
  heartbeat(nowMs = Date.now()): void {
    if (this.closed || this.state === null) return;
    this.sendChanges(nowMs);
    if (!this.closed) this.out.send('heartbeat', { at: iso(nowMs) });
  }

  /** Ends the stream and leaves the hub. Safe to call more than once. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.waiting = [];
    this.out.close();
    removeStream(this);
  }

  private apply(change: Change): void {
    const state = this.state!;
    if (change.kind === 'order') {
      mergeOrder(state, change);
      return;
    }
    if (change.kind === 'mate') return mergeMate(state, change.mate);
    if (change.kind === 'mateStatus') return mergeMateStatus(state, change.orderId, change.status);
    state.positionUnavailable = !change.available;
    if (change.position) mergePosition(state, change.position);
  }

  private sendChanges(nowMs: number): void {
    const view = buildView(this.state!, nowMs);
    const before = this.sent!;
    this.sent = view;
    if (view.status !== before.status) {
      this.out.send('status', { order_id: this.orderId, status: view.status, at: iso(nowMs) });
    }
    // Delivered or cancelled: the final status is the last event, and the rider is no longer shown.
    if (FINAL_STATUSES.includes(view.status)) {
      this.close();
      return;
    }
    if (!same(view.rider, before.rider)) this.out.send('location', { order_id: this.orderId, rider: view.rider });
    if (!same(view.eta, before.eta)) this.out.send('eta', { order_id: this.orderId, eta: view.eta });
  }
}

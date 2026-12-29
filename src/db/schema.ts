// Every table, as TypeScript. `npm run db:generate` compares this file with the earlier
// migrations in drizzle/ and writes the SQL needed to catch up.
//
// Column names are written out in snake_case so the names here match the SQL exactly.
// The constraints at the bottom of `riders`, `orders` and `offers` are the last line of
// defence against double assignment (CLAUDE.md rules 1 to 3): even buggy code cannot
// get past them, because Postgres itself refuses the row.
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// ---------- enums: Postgres refuses any value not in the list ----------

export const userRole = pgEnum('user_role', ['customer', 'restaurant', 'rider', 'admin']);

export const orderStatus = pgEnum('order_status', [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
]);

export const offerStatus = pgEnum('offer_status', [
  'PENDING',
  'ACCEPTED',
  'DECLINED',
  'EXPIRED',
  'CANCELLED',
]);

export const paymentStatus = pgEnum('payment_status', ['PENDING', 'PAID', 'REFUND_PENDING']);

export const riderStatus = pgEnum('rider_status', ['ACTIVE', 'INACTIVE']);

// ---------- shared columns ----------

// gen_random_uuid() is built into Postgres 13+, so the database makes the id.
const id = () => uuid('id').primaryKey().defaultRandom();
// timestamptz stores an exact moment; the database clock fills it in (CLAUDE.md rule 6).
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const moment = (name: string) => timestamp(name, { withTimezone: true });
// Set only on the restaurant and the rider of one visitor's demo (src/modules/demo). Dispatch
// offers an order only to a rider with the same value, null included, so demos and normal
// orders never mix.
const demoSessionId = () => uuid('demo_session_id');

// ---------- tables ----------

export const users = pgTable('users', {
  id: id(),
  role: userRole('role').notNull(),
  name: text('name').notNull(),
  email: text('email').notNull().unique('users_email_unique'),
  passwordHash: text('password_hash').notNull(),
  // The public admin login in the README is read-only: it can look at everything but
  // change nothing (see assertCanWrite in src/modules/auth/guards.ts).
  readOnly: boolean('read_only').notNull().default(false),
  createdAt: createdAt(),
});

export const restaurants = pgTable('restaurants', {
  id: id(),
  ownerUserId: uuid('owner_user_id')
    .notNull()
    .references(() => users.id),
  name: text('name').notNull(),
  lat: doublePrecision('lat').notNull(),
  lng: doublePrecision('lng').notNull(),
  avgPrepMin: integer('avg_prep_min').notNull().default(15),
  demoSessionId: demoSessionId(),
  createdAt: createdAt(),
});

export const riders = pgTable(
  'riders',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .unique('riders_user_id_unique')
      .references(() => users.id),
    capacity: integer('capacity').notNull().default(2),
    // How many orders the rider carries now. Only the accept, deliver and cancel
    // transactions change it, each by exactly one.
    activeLoad: integer('active_load').notNull().default(0),
    status: riderStatus('status').notNull().default('ACTIVE'),
    demoSessionId: demoSessionId(),
    createdAt: createdAt(),
  },
  (t) => [
    // The accept UPDATE already checks active_load < capacity. If any code path ever
    // forgets, Postgres refuses the row instead of letting a rider carry too much.
    check('riders_load_check', sql`${t.activeLoad} BETWEEN 0 AND ${t.capacity}`),
    check('riders_capacity_check', sql`${t.capacity} >= 1`),
  ],
);

export const orders = pgTable(
  'orders',
  {
    id: id(),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => users.id),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id),
    status: orderStatus('status').notNull().default('PLACED'),
    items: jsonb('items').notNull(),
    // Integer paise, never a float: 0.1 + 0.2 is not 0.3 in floating point.
    totalPaise: integer('total_paise').notNull(),
    paymentStatus: paymentStatus('payment_status').notNull().default('PENDING'),
    // Assignment is this field, not a status (ARCHITECTURE.md, "Order lifecycle").
    riderId: uuid('rider_id').references(() => riders.id),
    batchId: uuid('batch_id'),
    dropLat: doublePrecision('drop_lat').notNull(),
    dropLng: doublePrecision('drop_lng').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    // Hash of the request body, to tell "same request again" from "key reused" (422).
    requestHash: text('request_hash').notNull(),
    acceptedAt: moment('accepted_at'),
    readyAt: moment('ready_at'),
    assignedAt: moment('assigned_at'),
    pickedUpAt: moment('picked_up_at'),
    deliveredAt: moment('delivered_at'),
    cancelledAt: moment('cancelled_at'),
    createdAt: createdAt(),
  },
  (t) => [
    // Parallel retries of one POST /api/orders all try to insert the same pair; this
    // makes exactly one of them succeed (INSERT ... ON CONFLICT DO NOTHING, Prompt 3A).
    unique('orders_customer_idempotency_key').on(t.customerId, t.idempotencyKey),
    check('orders_total_check', sql`${t.totalPaise} >= 0`),
    index('orders_status_idx').on(t.status),
    index('orders_rider_id_idx').on(t.riderId),
  ],
);

export const orderEvents = pgTable(
  'order_events',
  {
    id: id(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    // Null for the creation event, which has no previous status.
    fromStatus: orderStatus('from_status'),
    toStatus: orderStatus('to_status').notNull(),
    // Plain text, not user_role, so it can also say 'system' (worker) or 'payment' (webhook).
    actorRole: text('actor_role').notNull(),
    actorId: uuid('actor_id'),
    meta: jsonb('meta').notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index('order_events_order_id_idx').on(t.orderId)],
);

export const offers = pgTable(
  'offers',
  {
    id: id(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    riderId: uuid('rider_id')
      .notNull()
      .references(() => riders.id),
    status: offerStatus('status').notNull().default('PENDING'),
    // Which search round made this offer. A new round may ask earlier riders again.
    round: integer('round').notNull().default(1),
    expiresAt: moment('expires_at').notNull(),
    respondedAt: moment('responded_at'),
    createdAt: createdAt(),
  },
  (t) => [
    // Partial unique indexes: uniqueness counts only rows that match the WHERE. Old
    // EXPIRED or DECLINED offers don't count, so an order can be offered again later.
    // The predicates are literal SQL so drizzle-kit writes 'PENDING', not a $1 parameter.

    // An order is offered to one rider at a time. Stops two workers offering it at once.
    uniqueIndex('offers_one_pending_per_order').on(t.orderId).where(sql`status = 'PENDING'`),
    // An order has at most one accepted offer, so it can never go to two riders.
    uniqueIndex('offers_one_accepted_per_order').on(t.orderId).where(sql`status = 'ACCEPTED'`),
    // A rider sees one offer at a time. Also makes "this rider's pending offer" a fast lookup.
    uniqueIndex('offers_one_pending_per_rider').on(t.riderId).where(sql`status = 'PENDING'`),
  ],
);

export const paymentEvents = pgTable('payment_events', {
  // The provider's own event id. As the primary key it can be inserted only once, so a
  // replayed webhook is detected by the insert itself, with no race (Prompt 4).
  id: text('id').primaryKey(),
  type: text('type').notNull(),
  // No foreign key on purpose: a webhook for an unknown order is still recorded.
  orderId: uuid('order_id'),
  amountPaise: integer('amount_paise').notNull(),
  raw: jsonb('raw').notNull(),
  createdAt: createdAt(),
});

export const supportQueries = pgTable('support_queries', {
  id: id(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id),
  orderId: uuid('order_id').references(() => orders.id),
  question: text('question').notNull(),
  answer: text('answer').notNull(),
  toolsUsed: jsonb('tools_used').notNull().default([]),
  delayReason: text('delay_reason'),
  model: text('model'),
  latencyMs: integer('latency_ms'),
  createdAt: createdAt(),
});

# RiderFlow architecture

Real-time food delivery dispatch platform.

> **Status: design, written before the code.** Update each section as the code for it lands, and delete this line at the end. Items marked *(default)* are choices that can still change.

One Node.js process runs the HTTP API, the dispatch worker and the live-tracking gateway as separate modules. Postgres holds every fact that matters. Redis holds rider positions and the job queue, and can be lost without losing an order.

## Diagram

```mermaid
flowchart LR
  C[Customer] & R[Restaurant] & D[Rider app] & P[Payment provider] & A[Admin] --> API
  U[Uptime pinger] -->|/health| API
  subgraph Render["Render: one Node.js process"]
    API[Fastify API<br/>JWT, Zod, rate limits] --> BUS[In-process event bus]
    W[Dispatch worker<br/>BullMQ consumer] --> BUS
    BUS --> SSE[Tracking hub, SSE]
    API --> AI[AI support, tool calls]
  end
  API -->|transactions| PG[(Neon Postgres)]
  W -->|offers| PG
  API -->|GEOADD + ZADD per ping| RD[(Upstash Redis)]
  API -->|enqueue| RD
  RD -->|jobs, GEOSEARCH| W
  AI --> G[Gemini API]
  SSE --> C
```

HTTP handlers validate, write to Postgres and enqueue. The worker finds the nearest free rider and writes an offer that lasts 30 seconds. The rider who accepts must win a conditional update in Postgres.

## Auth

`POST /api/auth/login` checks the password with bcrypt and returns a JWT signed with `JWT_SECRET` (HS256 only), valid for `JWT_EXPIRES_IN` (default 7 days). The token carries `sub` (user id), `role`, `rider_id`, `restaurant_id` and `read_only`, so route checks need no database query:

- `requireRole(...)`: no or bad token gives 401 `UNAUTHORIZED`; the wrong role gives 403 `FORBIDDEN`.
- `assertOwnRider` / `assertOwnRestaurant`: an id in the URL that is not in the token gives 403.
- `assertCanWrite`: the public test admin (`users.read_only`) can read everything but every admin write gives 403 `READ_ONLY_ADMIN`.

Unknown email and wrong password get the same 401 `INVALID_CREDENTIALS`, and an unknown email is still compared against a dummy hash, so neither the answer nor its timing reveals which emails exist.

**Trade-off:** tokens are not looked up per request, so a token stays valid until it expires even if its user is removed. Fine at this size; a larger system would add short expiry plus refresh tokens, or a revocation list.

**Test actors.** `POST /api/eval/actors` (only when `EVAL_ENABLED=true`, otherwise the route does not exist and answers 404) creates new password-less users in one transaction with one multi-row INSERT per table, and returns 200 with a token each. It never creates an admin and never touches existing users. Restaurants are placed at random within 2 km of `near`. After the commit, every rider gets a random starting position within 2 km of `near`, in one Redis pipeline, so they can get offers for 60 s before their first ping. If that Redis write fails, the error is logged and the actors are still returned: they exist, and each rider appears with their first ping. `near.lat` must be within ±85.05° (the Redis GEO limit, see "Rider locations"). Returned ids: rider id, restaurant id, and user id for customers.

**`EVAL_KEY`.** Without it anyone could create 500 riders per call and so walk around the demo limits below. When it is set, the endpoint needs the same value in `X-Eval-Key`, otherwise 401. Both values are hashed (SHA-256) and compared with `timingSafeEqual`, so neither the key nor its length can be found by timing. Empty means open, for local use.

## Order lifecycle

| From | To | Who | Condition |
|---|---|---|---|
| PLACED | ACCEPTED | payment webhook *(default)* | payment succeeded, amount equals total |
| ACCEPTED | READY | restaurant | enqueues dispatch |
| READY | PICKED_UP | assigned rider | `rider_id` is set |
| PICKED_UP | DELIVERED | assigned rider | frees one unit of capacity |
| PLACED, ACCEPTED | CANCELLED | customer, restaurant or admin | |
| READY | CANCELLED | admin; or its restaurant while no rider is assigned | releases the rider and cancels a live offer |

This table is `TRANSITIONS` in `src/modules/orders/transitions.ts`, and /docs shows it from there. `POST /api/orders/:id/status` takes `{"status"}`. "Who" always means a party to this order: its customer, its restaurant, its assigned rider, or an admin (`canViewOrder`). The read-only admin can change nothing.

- Rider assignment is a field (`rider_id`), not a status, so the five states stay as the original requirements define them.
- **Check order**, first failure answers: not a party 403 `FORBIDDEN`; read-only admin 403 `READ_ONLY_ADMIN`; same status 200; restaurant asks ACCEPTED on PLACED 409 `PAYMENT_PENDING`; pair not in the table 409 `INVALID_TRANSITION`; wrong role for the move 403 `FORBIDDEN`; restaurant cancelling a READY order a rider already has 409 `RIDER_ALREADY_ASSIGNED`.
- A restaurant that sends ACCEPTED for an unpaid order gets 409 `PAYMENT_PENDING`. Once paid, it gets 200 and nothing changes.
- Asking for the current status again returns 200 with no new event *(default)*. Any other illegal move returns 409 `INVALID_TRANSITION`.
- **One function changes every status:** `transitionOrder(tx, ...)`. Its UPDATE includes `WHERE status = :from`, so two parallel transitions cannot both apply, and it adds an `order_events` row in the same transaction. The webhook uses it too, with `actor_role` `payment`.
- **The loser of a race** reads the order again. If the order now has the status it asked for (two parallel cancels), it gets 200 with no new event; otherwise 409 `INVALID_TRANSITION`.
- **Cancelling a READY order** is one transaction in the lock order *order lock, offers, orders, riders*: take the order lock (`lockOrder`, see "Dispatch"), cancel the PENDING offer, run the guarded UPDATE, then `active_load - 1` for an assigned rider. A delivery frees capacity the same way. `rider_id` stays on a cancelled order as history.
- **A restaurant's READY cancel** adds `AND rider_id IS NULL` to the guarded UPDATE itself (`requireNoRider` in `transitionOrder`), not to an earlier read, so an accept committing a rider a moment before cannot slip in between. Zero rows with a rider on the order: 409 `RIDER_ALREADY_ASSIGNED`; only an admin can cancel it then.
- **Dispatch hook:** after a READY commit, `onOrderReady(orderId)` in `src/modules/dispatch/hooks.ts` queues `find-rider`. It never throws and waits at most 2 s, so the status change succeeds even if Redis is down; the reconciler queues the order later.
- A cancelled order that was paid is marked for refund (mock): `payment_status` becomes `REFUND_PENDING` in the same UPDATE.

**Idempotent creation.** `Idempotency-Key` is required (missing or blank: 400). `UNIQUE (customer_id, idempotency_key)` with `INSERT ... ON CONFLICT DO NOTHING` means parallel repeats create one order: a second insert waits for the first to commit, then inserts nothing, and we read the winner's row. Each order stores `request_hash`, a SHA-256 of the request in normalized form (defaults filled in, alias resolved, unknown fields dropped). A repeat with the same hash returns the original order with the same 201 and the header `Idempotent-Replayed: true`; a different hash gives 422 `IDEMPOTENCY_KEY_REUSED`. Keys are per customer, so two customers may use the same key. The creation writes an `order_events` row (null → PLACED) in the same transaction.

**Order body** *(default; the requirements give none)*. `{"restaurant_id", "items": [{"name", "qty", "price"}], "drop": {"lat", "lng"}}`, prices in rupees.
- Only `restaurant_id` is required; `restaurantId` is accepted too. Missing: 400. Unknown restaurant: 404 `RESTAURANT_NOT_FOUND`.
- Left out, the rest get defaults: items = one "Item" at ₹100, qty = 1, price = ₹100, name = "Item", drop = a random point within 3 km of the restaurant.
- A field that is sent must be valid, or it is a 400: 1 to 30 items, qty an integer from 1 to 20, price from ₹0 to ₹10,000, real coordinates.
- The server computes the total as Σ qty × price in integer paise; a client's `total` is ignored. Responses give `total` in rupees.

`GET /api/orders/:id` is open to the order's customer, its restaurant, its assigned rider and any admin; anyone else gets 403. One function, `canViewOrder`, decides this, so tracking and AI support can reuse it.

## Dispatch

`src/queue/` holds everything BullMQ-specific (one queue, `dispatch`, with jobs `find-rider` and `offer-timeout`), so it can be replaced. `src/modules/dispatch/` holds the decisions. The worker runs in the API process, 5 jobs at a time.

1. The restaurant marks the order READY. After the commit, `onOrderReady` queues `find-rider {orderId, round: 1, attempt: 0}` and records it in memory as the order's current search (`searches.ts`).
2. The worker stops if this process queued the job and has since queued a newer search for the order (`SUPERSEDED`), or if the order is not READY, has a rider, or has a PENDING offer. A job queued by another process counts as current: during a deploy two processes share the queue, and comparing only against "my latest job" would drop the other process's newer job and strand the order (the two-process race test caught this). Replaced job ids are kept 2 minutes; an order's entry goes on accept, on cancel, when a job finds the order closed, and after 5 minutes untouched.
3. `findNearby` lists online riders around the restaurant, nearest first. The radius is 3, 5, then 8 km by attempt in round 1, and always 8 km from round 2 on (`radiusKmFor`), so it never shrinks.
4. One Postgres query keeps riders who are ACTIVE, below capacity, hold no PENDING offer and were not asked about this order in this round. `rankRiders` then sorts them: batch, free, busy, each nearest first (see "Batching").
5. `createOffer` is one transaction: the **order lock** (`pg_advisory_xact_lock` on the order id), INSERT the PENDING offer with `expires_at = now() + 30 s`, then re-read the order (still READY, no rider) or roll back. `23505` on the per-rider index means "try the next rider"; on the per-order index, "already offered". After the commit an `offer-timeout` job is queued for 30 s + 250 ms.
6. `offer-timeout` expires the offer only if `expires_at <= now()` by the database clock; if it ran early it re-queues itself for the time left. After expiry it queues `find-rider` with the same round and attempt, so the rider who let it lapse is skipped and the radius stays as wide.

**Nobody available.** `DISPATCH_RETRY_SECONDS` (default `5,10,20,30`): retry after 5, 10 and 20 s while the radius widens, then log `NO_RIDER_AVAILABLE` for ops and retry every 30 s, each time in a new round in which riders asked before may be asked again. A delivery, or an accept that leaves the rider room, also triggers a search for waiting orders at once (`searchWaitingOrders`, see below). An order is never abandoned.

**Every decision is logged** with the order id, the reason, and the rider, round and attempt when known (`OFFERED`, `RIDER_BUSY`, `NO_RIDER_RETRY`, `PARKED_RIDERS_IDLE`, `OFFER_EXPIRED`, ...).

**Job ids and options.** Ids are `find-rider-<orderId>-<uuid>` and `offer-timeout-<offerId>-<uuid>`: fresh every time (BullMQ ignores a reused id), no `:`. Jobs are deleted when they complete or fail, and get 3 attempts 1 s and 2 s apart. Worker: `drainDelay` 60 s, `stalledInterval` 5 min. BullMQ has its own ioredis clients with `maxRetriesPerRequest: null` and no `commandTimeout`; it shares our ioredis 6 install.

**No Redis lock.** An earlier design had `lock:dispatch:<orderId>`. The in-memory current-search check already stops duplicate work in one process, and the unique indexes stop duplicate offers whatever happens, so the lock would only cost 2 commands per job.

**The cancel race.** A cancel's `UPDATE offers ... WHERE status = 'PENDING'` cannot see an offer another transaction inserted but has not committed. Without a lock, the worker could insert after that UPDATE and commit before the cancel's order UPDATE, leaving a PENDING offer on a cancelled order. The order lock, taken first by exactly these two transactions, makes them take turns: either the worker's re-read sees CANCELLED, or the cancel's offer UPDATE sees the committed offer. Taken first, it keeps a single lock order (order lock, offers, orders, riders), so no deadlock. `GET /api/riders/:id/offers` also shows an offer only while its order is READY with no rider, and the accept checks the order too.

**Reconciler** (`reconcileOnce`), the safety net for jobs Redis loses. It runs at startup, every 30 s while riders are active, and at once when pings return. It expires offers more than 5 s overdue, then queues `find-rider` for every READY order with no rider and no PENDING offer, in round *highest round so far + 1*, so riders asked before (even before a restart) can be asked again. It skips an order whose search was queued in the last 60 s (it is waiting for a retry); a failed or timed-out add clears that mark, so the next run queues the order at once. A run stops at its first failed add, because Redis is down.

**Idle mode.** When no rider has pinged for 75 s (the same in-memory check as the sweeper), every rider is offline: retries stop (`PARKED_RIDERS_IDLE`), the 30 s reconciler skips its run (no Postgres query, so Neon can sleep) and the worker is paused (no blocking polls, so Upstash sees almost nothing). The first ping emits `ridersReturned` (`src/events.ts`): the worker resumes and the reconciler queues every waiting order.

**Redis down.** The server still starts and `/health` answers: nothing at startup waits for Redis, and ioredis keeps reconnecting. A READY change still succeeds (the add gives up after 2 s). When Redis returns, rider pings succeed again, `ridersReturned` fires and the reconciler catches up. On shutdown, `worker.close()` gets 3 s if Redis is unreachable, since no job can run without it.

**Shutdown order:** sweeper, then HTTP (its `preClose` hook first ends every tracking stream, which never ends by itself; in-flight requests may still queue), then the worker (running jobs finish), then the queue and Redis, then Postgres.

### Preventing double assignment

`POST /api/riders/:id/offers/:offerId/accept` is `acceptOffer` in `src/modules/dispatch/accept.ts`: one transaction, three guarded UPDATEs, in this order.

```sql
BEGIN;
-- 1. The offer is mine, still pending, and inside its 30 seconds (database clock)
UPDATE offers SET status = 'ACCEPTED', responded_at = now()
 WHERE id = $offer AND rider_id = $rider
   AND status = 'PENDING' AND expires_at > now()
RETURNING order_id;
-- 2. The order still needs a rider
UPDATE orders SET rider_id = $rider, assigned_at = now()
 WHERE id = $order AND status = 'READY' AND rider_id IS NULL
RETURNING *;
-- 3. The rider has room
UPDATE riders SET active_load = active_load + 1
 WHERE id = $rider AND active_load < capacity
RETURNING active_load, capacity;
COMMIT;
```

Parallel attempts on one row wait for each other. The first commits; the next re-checks its `WHERE` against the new row, matches zero rows and rolls back. So 50 parallel accepts of one offer give one 200 and 49 times 409.

**Zero rows at any step:** roll back, *then* read the rows as they are now to give the real reason. The read only explains; it changes nothing.

| Found | Answer |
|---|---|
| no such offer | 404 `OFFER_NOT_FOUND` |
| the offer was made to another rider | 403 `FORBIDDEN` |
| offer ACCEPTED (a repeated accept) | 409 `OFFER_ALREADY_ACCEPTED` |
| offer DECLINED / CANCELLED | 409 `OFFER_DECLINED` / `OFFER_CANCELLED` |
| offer EXPIRED, or still PENDING past `expires_at` | 409 `OFFER_EXPIRED` |
| step 2: the order has a rider / is CANCELLED / another status | 409 `ORDER_ALREADY_ASSIGNED` / `ORDER_CANCELLED` / `ORDER_NOT_READY` |
| step 3 | 409 `RIDER_AT_CAPACITY`; the offer stays PENDING and its timeout moves the order on |

Constraints back this up if the code ever has a bug, and their refusals are 409s, never 500s: `23505` on `offers_one_accepted_per_order` gives `ORDER_ALREADY_ASSIGNED`, and `23514` on `riders_load_check` gives `RIDER_AT_CAPACITY`.

- `offers`: unique `(order_id) WHERE status = 'PENDING'`, unique `(order_id) WHERE status = 'ACCEPTED'`, unique `(rider_id) WHERE status = 'PENDING'`
- `riders`: `CHECK (active_load BETWEEN 0 AND capacity)`

The answer is 200 `{"offer_id", "order_id", "status": "ACCEPTED", "order"}`, where `order` is the order JSON with `rider_id` and `batch_id` *(default; the requirements give no body)*. After the commit `tryFormBatch` runs (see "Batching"), the order's in-memory search is forgotten, and if the rider still has room, `searchWaitingOrders(riderId, 2)` runs in the background (not awaited, so the accept never waits for Redis): while the rider held a PENDING offer every search skipped them, so waiting orders should not sit until their next retry.

Redis only helps: it finds nearby riders and holds the jobs. If Redis is wrong, slow or empty, no order is assigned twice, and accept never touches Redis at all.

**Decline** (`POST .../decline`, our own endpoint) is one UPDATE with the same guards as step 1, setting `DECLINED`. Zero rows get the same reasons (a repeated decline is 409 `OFFER_DECLINED`). After the commit, `onOfferDeclined` queues `find-rider` at once in the **same round** (so the rider who declined is skipped) with the current search's attempt (so the radius does not shrink back). It answers 200 `{"offer_id", "order_id", "status": "DECLINED"}`. If Redis is down, the reconciler picks the order up: it is READY with no rider and no PENDING offer.

**Capacity back.** DELIVERED and the cancel of an assigned READY order lower `active_load` in the same transaction as their guarded status UPDATE, so a parallel or repeated request, which matches zero rows, changes nothing. The cancel takes `rider_id` from that UPDATE's `RETURNING`, never from an earlier read, so it frees the rider an accept committed a moment before. After the commit, `onCapacityFreed(riderId)` = `searchWaitingOrders(riderId, 5)`.

**`searchWaitingOrders(riderId, limit)`** (`hooks.ts`). It does nothing in idle mode, and if Postgres has no waiting order (READY, no rider, no PENDING offer) it sends no Redis command. Otherwise it reads the rider's position from Redis (2 commands) and takes up to `limit` waiting orders whose restaurant is within the largest `SEARCH_RADIUS_KM` of the rider, oldest first. The distance is the haversine formula in SQL, checked *before* the limit: old orders out of reach used to take every place and keep newer ones nearby waiting for their own retry, up to 65 s (measured in README.md, "Load simulator"). If the position is missing or Redis is down it queues nothing. That loses only the head start: each order keeps its own retry, and the reconciler reads waiting orders everywhere, with no distance condition. Each order is queued at once with its current round and attempt (or the next round), **without** the reconciler's 60 s skip, so the new job replaces a retry that may be up to 30 s away. It stops at the first failed add and never throws. The limit bounds the Redis commands per delivery or accept.

#### Locks, and why nothing deadlocks

Lock ranks: the **order lock** (advisory, 1), then **offers** rows (2), **orders** row (3), **riders** row (4). Lock modes matter: a plain `UPDATE` takes FOR NO KEY UPDATE, and a foreign-key check takes FOR KEY SHARE on the row it points to. FOR KEY SHARE conflicts only with FOR UPDATE (and with deleting the row or changing its key, which the app never does).

| Transaction | Locks, in order |
|---|---|
| Accept | offer → order → rider (key share, FK check on `orders.rider_id`) → rider |
| `formBatch`, after an accept | the rider's open orders, in id order; nothing after |
| Decline, timeout job | offer |
| Reconciler `expireOverdueOffers` | several offers in one statement, nothing after |
| Worker `createOffer` | order lock → new offer + order and rider (key share, FK checks on `offers`) → reads the order without locking |
| Cancel a READY order | order lock → its PENDING offer (at most one) → order → rider |
| Other status changes | order (plus key share on it for the `order_events` insert: same transaction, no wait) |
| DELIVERED | order → rider |
| Payment webhook | `payment_events` row → order (`FOR UPDATE`) |

A deadlock needs a cycle of waits. Every transaction takes locks in rising rank and never waits for a lower rank than one it holds, so a cycle could only form inside one rank:
- No transaction holds two order locks or two rider rows. Only `formBatch` holds two order rows. It takes them in id order, so two of them cannot wait for each other, and it asks for nothing else, so whoever it waits for never waits for it. Two accepts by a rider with capacity 2 meet only at the rider row, their last lock.
- Only `expireOverdueOffers` holds several offer rows. Everyone else holds at most one offer and waits only for higher ranks after it. A worker's insert may wait for the reconciler, but the reconciler cannot see the uncommitted new offer, so it never waits back. One reconciler runs at a time.
- **Foreign-key locks** can only wait for a FOR UPDATE. The only one is the webhook's, on an order row, and nothing takes FOR UPDATE on riders, so the key-share locks on riders never wait. The worker, an accept or a cancel may wait for the webhook at the order row, but the webhook touches neither the order lock nor offers, so it never waits for them. Two webhooks both take `payment_events` before the order.
- Accept does not take the order lock. It does not need it: its guards are row locks, and only cancel and the worker take that lock, always first.

**Accept racing an admin cancel.** If the accept locks the offer first, the cancel waits there. The accept commits; the cancel's offer UPDATE re-checks, finds ACCEPTED and matches nothing; the cancel cancels the order and its `RETURNING rider_id` names the new rider, who gets the unit back. If the cancel locks the offer first, the accept waits, then finds it CANCELLED: 409 `OFFER_CANCELLED`. Either way `active_load` ends where it started. With a restaurant cancel, `requireNoRider` makes exactly one of the two succeed.

### A rider accepts after the timeout

They get 409 `OFFER_EXPIRED` and the order is untouched, even if the timeout job has not run yet, because the accept checks `expires_at > now()` itself. An accept and a timeout at the same moment compete for the same offer row, and one wins. The clock is always the database's. The timeout job that comes after an accept finds the offer ACCEPTED and does nothing.

## Rider locations

`src/modules/riders/location.ts` is the whole store; `POST /api/riders/:id/location` and eval write through it, and dispatch and tracking read through it.

**A ping** (`{"lat", "lng"}`, or the aliases `latitude`/`longitude`, since the requirements give no body) is checked, then sent as one pipeline: `GEOADD riders:geo` and `ZADD riders:seen <time in ms>`. That is **one round trip but two Redis commands**, and Upstash bills commands: 100 riders pinging every 5 s is 40 commands a second, 4,800 for a 2-minute load test. Postgres is not touched: the signed token already proves the rider id. A new position replaces the old one, so memory stays flat at one entry per rider. The answer is 202 `{"received": true}`.

- **Pipeline, not MULTI.** A pipeline only batches the round trip; it is not atomic. If `GEOADD` lands and `ZADD` fails, the rider has a new position with an old time, so searches treat them as offline until the next ping. That is the safe direction, so a transaction is not worth it.
- **Latitude limit.** Redis GEO cannot store latitudes beyond ±85.05112878, so the schema refuses them with 400 instead of letting Redis fail.
- **Redis down or slow.** The client gives up after 2 s (`commandTimeout`, one retry), and the ping gets 503 `LOCATION_UNAVAILABLE`. The rider app simply sends the next ping. `/health` is unaffected.
- **Trade-off:** a rider marked INACTIVE in Postgres can still ping. Dispatch reads the riders row before offering, so it is skipped there.

**Search.** `findNearby` runs `GEOSEARCH ... BYRADIUS ... ASC WITHDIST`, then one `ZMSCORE` for the last-seen times of everyone found: two round trips, nearest first. Nobody in range means no `ZMSCORE` at all.

**Offline.** A rider whose last ping is 60 s old or more (`RIDER_OFFLINE_SECONDS`) is skipped by every search, although their position stays stored for 30 min (see "Sweeper"). Last-seen times use the app clock, not the database clock: they only decide who is *offered* an order, and the Postgres guards still decide who gets it.

- `findNearby` runs GEOSEARCH with **no `COUNT`** and filters by last ping afterwards. Silent riders are still in `riders:geo`, so a `COUNT` before the filter would let ten silent riders at the restaurant hide an online rider 2 km away. Any limit must come after the filter.

**Sweeper.** Every 15 s, `removeStale` reads riders silent for 30 min or more (`RIDER_FORGET_SECONDS`) and removes them from both keys. Riders silent between 60 s and 30 min stay: offline for dispatch, but live tracking can still show where they were last seen, marked stale. It runs only while a ping arrived in the last 75 s, and that check is in memory, so an idle server sends Upstash nothing; riders left behind then are removed the next time riders are active, and memory still holds at most one entry per rider. Idle mode uses the same 75 s check and does not depend on what the store still holds. The read and the delete are not atomic: a rider who pings in between is removed, and invisible until their next ping 5 s later. Harmless, because the sweeper only frees memory. It starts in `server.ts`, not `buildApp()`, so tests never run it in the background.

**Scaling.** 50,000 orders a day needs roughly 2,000 riders at peak *(estimate)*, which is 400 pings a second (800 commands) and well within one Redis. After that: run more API instances, split the GEO key by zone, then buffer pings in a stream if history is needed.

## Live tracking and ETA

`GET /api/orders/:id/track` is Server-Sent Events, open to the order's customer, restaurant, rider and admin (`canViewOrder`). Browsers cannot set headers on `EventSource`, so this route alone also accepts `?token=` (`authenticateWithQueryToken`), and the log serializer redacts it. The token, the order (404) and access (403) are checked **before** the stream starts, so failures keep the normal JSON error. The event format is in README.md and in /docs.

The first event is a full snapshot, so reconnecting always recovers (the stream starts with `retry: 3000`). Then come `status`, `location` and `eta` events, with a `heartbeat` every 15 s (`TRACK_HEARTBEAT_SECONDS`). On DELIVERED or CANCELLED the final `status` is sent and the stream closes; a finished order gets its snapshot and closes.

`src/modules/tracking/`:
- **Announcements.** `changeOrderStatus`, `acceptOffer` and the payment webhook call `announceOrder` (`src/events.ts`, event `orderUpdated`) **after** their commit, so a rolled-back change is never shown. `recordPings` emits `riderMoved` after the Redis write.
- **Hub** (`hub.ts`). In memory: order id → streams, and rider id → streams whose order that rider carries. An announcement goes only to those streams, so a ping reaches its watchers **without a Postgres query**. The rider entry is added when an accept is announced (or the snapshot or a heartbeat names the rider) and removed when the stream closes, which delivery and cancellation always do. The hub listens to the bus and runs its timer only while a stream is open. Its listeners catch their own errors, because they run inside the emit of a request that has already committed.
- **No lost update.** A new stream (1) joins the hub, (2) reads the order from Postgres, (3) watches the rider, (4) reads the position from Redis, (5) sends the snapshot, then replays what arrived since step 1. Merging is forward-only: a status only moves to a later one (CANCELLED and DELIVERED are both final), a rider once set is never replaced, and a position is replaced only by a newer ping. So news already in the snapshot sends nothing, and late or out-of-order news can never undo newer news.
- **Heartbeat re-read.** The bus is per process, and during a Render deploy two servers run for a while, so a change made on the other one is never announced here. Each tick re-reads every watched order (one query) and every watched rider's position (one pipeline, 2 commands), sends what was missed (also a position that has just gone stale), then the heartbeat. A failed read is logged, the heartbeat still goes out, and the next tick retries; overlapping ticks are skipped. With no stream open there are no ticks, so Neon and Upstash can sleep.
- **Location.** `rider` is shown only while assigned (READY with a rider, or PICKED_UP), never after delivery or cancellation, although `rider_id` stays on the order. `location_status` is `LIVE`, `STALE` (last ping 60 s old or more: last known position with its time), `UNKNOWN` (nothing stored) or `UNAVAILABLE` (Redis unreachable; status still flows).
- **Connections.** Headers `text/event-stream`, `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no` stop proxies buffering. `reply.hijack()` makes Fastify skip headers set on the reply, so those (`x-request-id` and the CORS headers) are copied in. The disconnect listener is attached before the snapshot load, so a client who leaves mid-load leaves nothing in the hub. A failed snapshot load closes the stream cleanly; the browser reconnects. A client with more than 64 KB unread is disconnected. On shutdown `preClose` ends every stream.

ETA = haversine distance × 1.3 road factor ÷ 20 km/h *(defaults)*, `estimateEtaMinutes` in `src/lib/eta.ts`, a pure function:
- before pickup (READY with a rider): rider to restaurant, plus restaurant to customer. No preparation time is added: a rider is assigned only once the order is READY, so the food is waiting, and before that there is no rider and the ETA is `null`.
- after pickup: rider to customer
- in a batch, the other order's stops on the way count too (see "Batching")

It is recomputed on every ping of the assigned rider, rounded up, and is at least 1 minute until DELIVERED. From a stale position it is still computed and marked `stale: true`; with no known position it is `null`. `GET /api/orders/:id` returns the same `rider` and `eta`, and `pickup`, the restaurant's position.

## Payments webhook

`src/modules/payments`. No JWT: the signature proves the sender.

1. Keep the raw body, because the signature covers the exact bytes. Only this route's plugin swaps the JSON parser for a raw-bytes one; every other route still gets parsed JSON.
2. Parse `X-Signature: t=...,v1=...` (several `v1` values are allowed; any one may match).
3. Reject a timestamp more than 300 s from the server clock, in either direction.
4. Compare HMAC-SHA256 of `<t>.<raw body>` with `timingSafeEqual`.
   Every failure in steps 2 to 4 is 400 `INVALID_SIGNATURE` with `details.reason`: `missing`, `malformed`, `timestamp_out_of_range` or `mismatch`. Only then is the body parsed (bad JSON 400 `BAD_REQUEST`, wrong shape 400 `VALIDATION_ERROR`).
5. In one transaction, `INSERT ... ON CONFLICT DO NOTHING` the event id into `payment_events`. If it exists, return 200 `{"duplicate": true}` and change nothing. Parallel copies wait for the first insert to commit, then insert nothing.
6. Lock the order row (`SELECT ... FOR UPDATE`), so a cancel cannot slip in between the checks and the update. If the amount (rupees) equals the order total and the order is PLACED, `applySuccessfulPayment` (`policy.ts`, the *(default)* decision) moves it to ACCEPTED through `transitionOrder` and marks it PAID.

Every verified event is recorded and answered 200 `{"received", "duplicate", "result", "order_status"}`, because a provider retries anything that is not 2xx. `result` says what happened: `ORDER_ACCEPTED`, `AMOUNT_MISMATCH` (order not accepted), `ORDER_NOT_FOUND`, `ORDER_NOT_PLACED` (already past PLACED, nothing changes), `ORDER_CANCELLED_REFUND_PENDING` (correct payment for a cancelled order: `payment_status` becomes `REFUND_PENDING`, the order stays CANCELLED) or `IGNORED_TYPE` (not `payment.succeeded`).

`scripts/pay.ts` is the mock provider: `npm run pay -- <order_id> <amount_rupees>` signs and sends an event with `PAYMENT_WEBHOOK_SECRET`.

## AI support

`POST /api/support/ask` in `src/modules/support`. **The AI words the reply; our code supplies every fact.**

1. Check the caller with `canViewOrder`, using the verified token. A stranger gets 403 before any AI call.
2. Load the facts once (`facts.ts`): one Postgres query for the order, one for its history, one Redis read. Turn them into five ready-made sentences.
3. Give Gemini the question and five tools. Each tool returns its sentence and a blank:

| Tool | Blank |
|---|---|
| `get_order` | `{{STATUS}}` |
| `get_order_timeline` | `{{HISTORY}}` |
| `get_rider_location` | `{{RIDER}}` |
| `get_eta` | `{{ETA}}` |
| `classify_delay` | `{{DELAY}}` |

4. Gemini replies with blanks, such as `Sorry about the wait! {{STATUS}} {{DELAY}}`.
5. **The guard** (`guardProblem` in `answer.ts`) refuses the text if the AI wrote a fact itself: a digit, a status word, a time word, a reason or a person. It also refuses links, symbols, non-English letters and a text without `{{STATUS}}`.
6. If it passes, our code puts the sentences into the blanks. Otherwise the template answers from the same sentences.

- **Always an answer.** No key, a used-up daily limit, a failed or slow AI (10 s for the whole conversation) or a refused text all give the template. `answered_by` is `ai` or `template`, `template_reason` says why, and `facts` holds the raw values.
- **Tools take no arguments.** The server has already chosen the order, so the AI cannot ask for another one. The conversation stops after 4 tool calls.
- **What Google receives:** the question, our instructions and the tool sentences. No name, id or coordinates. `redact.ts` replaces emails, phone numbers, tokens and ids typed into the question before it is sent and before it is saved in `support_queries` (`model` is null when the template answered). `store: false` asks Google not to keep the conversation. On the free tier Google may still use inputs to improve its products.
- **Quota.** 10 questions a minute per user (`RATE_LIMIT_SUPPORT`) and `GEMINI_DAILY_REQUESTS` for the whole server. It counts requests to Gemini, 2 to 5 per question, in one Redis counter per day, which starts at midnight Pacific like Google's. The SDK's own retries and hidden follow-up requests are off, because the counter would not see them. If Redis is down we cannot count, so the template answers.
- **Model.** `gemini-3.5-flash-lite` *(default)*. On 29 Dec 2026 `gemini-3.8-flash` answered 503 `UNAVAILABLE` ("high demand") to every free-tier request, six out of six, with `interactions` and with a plain `generateContent`. The lite model answered all of ours, with both.
- **When Google fails** we log the HTTP status, Google's error code (such as `service_unavailable`) and the model, never the message, the key or the question.
- **Known limit.** The guard uses word lists, and no list holds every wording. That is why each AI answer must contain the real status sentence. The guard refuses too much rather than too little.
- **Users can use up the day's AI answers.** The others then get the template, which is still correct. Website demos have a counter of their own as well (`support:ai:demo:<day>`): all demos together get at most `DEMO_AI_DAILY_REQUESTS` (80) of the 100. A refused demo request does not touch the main counter.

### Delay reasons

`classifyDelay` (`delay.ts`) is a pure function without AI. Support and `GET /api/admin/delays` both use it. The limits are constants in that file *(defaults)*.

| Order | Late when | Reason |
|---|---|---|
| PLACED | unpaid for 5 min | `PAYMENT_PENDING` |
| ACCEPTED | longer than the restaurant's `avg_prep_min` | `RESTAURANT_PREP_SLOW` |
| READY, no rider | 2 min, and 2 or more offers expired or were declined in the last 5 min | `OFFERS_TIMING_OUT` |
| READY, no rider | 2 min, otherwise | `NO_RIDER_AVAILABLE` |
| Has a rider | no ping for 60 s, or 10 min over the expected trip | `RIDER_STALLED` |
| Has a rider, not picked up | over 3 km from the restaurant, 5 min or more after taking the order | `RIDER_FAR_AWAY` |
| Any other open order | | `NOT_LATE` |

- Riders up to 8 km away get offers, so being far is normal at first. That is why `RIDER_FAR_AWAY` waits 5 minutes.
- We do not store where a rider started. The expected trip before pickup is therefore the longest normal one, 8 km (about 31 min); after pickup it is restaurant to customer, through the stop in between for a batch.
- A finished order has no reason (`null`). With Redis down only the time rule applies: a missing position is then our fault, not the rider's.
- `GET /api/admin/delays` looks at open orders from the last 24 hours, the newest 1,000 at most. Older open orders were abandoned.

## Bonus features

- **Batching.** Built: see the next section.
- **Surge.** Ratio = waiting READY orders ÷ free riders within 3 km. Above 1.5, start at 5 km, allow a 50% detour and serve the oldest orders first. The 30 s offer window never changes.
- **Rate limiting.** Built: see the next section.

## Batching

Two orders on one route. The rules are pure functions in `src/modules/dispatch/scoring.ts`.

**When two orders fit** (`canBatch`). The rider carries exactly one order, it is not picked up yet, the restaurants are the same or at most 500 m apart, and nobody's food travels more than 30 % further than going straight there. All distances are **straight lines** (haversine), like the ETA: free, instant and checkable by hand, but blind to rivers and one-way streets.

**The route** is always restaurant 1, restaurant 2, drop 1, drop 2. Order 1 is the one the rider accepted first, so the first customer never waits for the second drop. They lose nothing at the same restaurant. With two restaurants they lose at most 1 km (about 4 minutes), and never more than 30 %.

**The 30 %, by example.** Asha lives 3 km north of the restaurant, Bala 1 km east of Asha. Asha's food travels 3 km either way: 0 %. Bala's travels 3 + 1 = 4 km instead of 3.16 km straight: 26.5 %, so they are batched. If Bala lived 1.4 km east it would be 4.4 km instead of 3.31 km: 32.9 %, so not. The limit is per customer, not for the rider's whole trip. Otherwise somebody 500 m from the restaurant could wait for a 3 km drop first.

**Who is asked first** (`rankRiders`): riders for whom the order fits, then riders with no order, then riders who must finish something else first. In each group the nearest comes first. It only sorts. Nobody is removed and nothing waits for a possible batch, so an order that fits nobody gets its offer in the same search.

**Final choice: free riders before busy ones, kept.** Before, a busy rider who was slightly nearer beat a free one, and the customer then waited for somebody else's delivery first. The rule was to keep the change only if it did not make READY to assigned or READY to delivered clearly worse. It made delivery much faster and left assignment the same. Medians of three simulator runs each (300 orders, 100 riders, README.md, "Batching: before and after"):

| | Before | Free riders first, no batching | Free riders first and batching |
|---|---|---|---|
| READY to assigned, median | 1.2 s | 1.2 s | 1.2 s |
| READY to delivered, median | 43.9 s | 26.7 s | 26.9 s |
| km driven per order | 3.63 | 3.12 | 2.70 |

So the faster delivery comes from the free riders, and batching itself saves distance (about 13 %), not time.

**`batch_id`** is written by `formBatch` (`batch.ts`) just after the accept has committed, in a transaction of its own. The accept transaction did not change.
- It locks the rider's open orders and checks the rules again, because the first order may have been picked up or cancelled during the 30 s of the offer. If the orders no longer fit, the new one is an ordinary second order.
- A failure is logged and never fails the accept. A crash in between leaves two ordinary orders: assigned once, delivered, only without a `batch_id`.
- Not inside the accept: that would add a second order row to the locks of the most critical transaction. Not when the offer is made: the rider may decline.

**One of the two is cancelled.** The other stays with the rider and goes on alone. The cancelled stop leaves the route, so the ETA is at once that of a single order. `batch_id` stays on both as history. If the rider can take another order that fits, both get a new `batch_id`, so a batch is always exactly two orders.

**ETA.** The rider's way through every stop still ahead, up to and including this customer. So the second ETA counts the first drop. Picked-up, delivered and cancelled stops drop out. An open stream hears about the batch from the accept and about the other order from its normal announcements, so a ping still costs no Postgres query. The 15 s heartbeat re-reads both.

**Limits.**
- Two orders on one rider that are *not* a batch: the second one's ETA still ignores the first.
- The server does not force the route. A rider app that delivers in another order is not refused.

## Rate limiting

`src/lib/rate-limit.ts`. One hook runs before every route and before the login check. It counts requests per caller in windows of one minute. Over the limit the answer is 429 `RATE_LIMITED` with `details.retry_after` and a `Retry-After` header, until the caller's minute ends.

| Bucket | Limit per minute (env) | Counted per | What normal use needs |
|---|---|---|---|
| Location pings | 60 (`RATE_LIMIT_LOCATION`) | user | a rider pings every 5 s: 12 |
| Creating orders | 300 (`RATE_LIMIT_ORDERS`) | user | a person places a few; the room is for a shared or company account |
| Questions to AI support | 10 (`RATE_LIMIT_SUPPORT`) | user | a person asks one or two |
| Everything else | 600 (`RATE_LIMIT_USER`) | user | a rider checks offers every 2 s: 30, plus a few accepts and status changes |
| No valid token | 6,000 (`RATE_LIMIT_IP`) | IP address | high, because many people can share one address (an office, a mobile network) |

- **Who is counted.** The user id comes from a token whose signature was checked. A forged token counts against the sender's IP, so nobody can use up another user's limit. Each request counts in one bucket, so pings never use up a rider's other calls.
- **Never limited.** `/health` (the uptime ping) and the payment webhook, because a refused payment event would leave a paid order waiting. The webhook is protected by its signature. An open tracking stream counts as one request, when it opens.
- **Riders are safe by design.** The server refuses to start with a ping limit below 24 or a user limit below 60, twice what a normal rider sends.
- **The real IP.** On Render a request passes Cloudflare and then Render's proxy, so the connection's address is the proxy's. We read `CF-Connecting-IP`, and only when `RENDER=true`, which Render sets itself. Cloudflare writes this header and answers 403 (error 1000) to a caller who sends one; checked on the live site on 29 Dec 2026. `X-Forwarded-For` is never read (`trustProxy: false`): Cloudflare adds to what the caller sent, so its first address can be made up. This relies on Render taking public traffic only through Cloudflare, which is what we see but found in no Render document. IPv6 is counted per /64 block, because one connection owns the whole block.
- **Memory.** The counts are in a `Map`, so they cost no Redis commands. A timer deletes finished entries every minute.
- **One server only.** Two servers would each count on their own, so a caller could send up to twice the limit; this happens for a moment during a deploy. A restart starts every count again. More servers would need shared counters in Redis.
- **Known limit of fixed windows.** A caller can send a full minute's requests just before a window ends and again just after. That is fine for stopping floods.

## The website's needs

**CORS** (`@fastify/cors` in `app.ts`). A page on another address may read our answers only if the server allows that address. `CORS_ORIGINS` lists them; `*`, a path or a final `/` stops the server at startup. No cookies are used. It runs before the rate limiter, so a page can read a 429, and the browser's `OPTIONS` questions use up nobody's limit. CORS protects nothing by itself (curl ignores it): tokens do. The tracking stream needs no extra code, because `startSse` copies the headers.

**Reads.** `GET /api/orders` is one endpoint for all roles; `visibleTo()` is `canViewOrder()` as a WHERE condition. Pages use `limit` and `offset`: simple, but an order created while somebody pages can move one entry to the next page. `GET /api/riders/:id/offers` keeps the exact shape the requirements set; `?details=true` adds the time left (by the database clock), the restaurant and both stops.

## Demo

`src/modules/demo`, only when `DEMO_ENABLED=true`; otherwise its routes answer 404.

**Who plays the restaurant and the rider?** The visitor's own browser. `POST /api/demo/session` creates a customer, a restaurant and a rider for one visitor and returns their tokens. The page then calls the normal endpoints for all three. So a demo runs the real code, stops when the tab closes, and needs no robot on the server.

**Demo payment.** `POST /api/demo/pay` takes only an order id, and the order must be the customer's own. The server writes the payment event with the total from the database, signs it, and hands it to `receiveWebhook()`, the same function the webhook route calls. The secret never leaves the server. The event id is `demo_<order id>`, so a second click is a repeated event and changes nothing.

**Demos stay apart.** `demo_session_id` is set on the demo's restaurant and rider and is null for everybody else. The search for riders (`pickCandidates`, and `ordersNeedingSearch` for a freed rider) only pairs equal values, null with null (`IS NOT DISTINCT FROM`). This happens before an offer exists; the accept transaction and the unique indexes did not change. Distance alone would not be enough: all demos are in the middle of the same city. The public admin login does not list demo orders, nor count them as delays.

**Limits.** Over a session limit the answer is 429 `DEMO_LIMIT_REACHED`, and the website shows a recorded demo.

| Limit | Default (env) | Counted in |
|---|---|---|
| Demos per 24 h, whole server | 40 (`DEMO_SESSIONS_PER_DAY`) | Postgres, under an advisory lock, so it is exact and survives a restart |
| Demos per hour and IP address | 5 (`DEMO_SESSIONS_PER_IP_HOUR`) | memory |
| Life of the tokens | 30 min (`DEMO_SESSION_MINUTES`) | the token |
| AI requests per day, all demos | 80 of 100 (`DEMO_AI_DAILY_REQUESTS`) | Redis |

**Redis cost, measured** on a local Redis on 29 Dec 2026: one demo of about a minute, from start until dispatch was idle again, sent 84 commands, or 230 counting those that BullMQ's scripts run inside Redis. The AI question was answered by the template; with the AI each request to Gemini adds 2. Forty demos on every day of a month are therefore about 101,000 to 276,000 of Upstash's 500,000.

**Clean-up.** A READY order without a rider is searched for every 30 s. When a demo has ended nobody can take it, so it is cancelled through `changeOrderStatus`: once shortly after the demo ends, and when the next demo starts (a restart loses the first timer). There is no repeating timer, so Neon can sleep. Demo rows are not deleted.

**Known limit.** The limits stop normal visitors from using up the free plans. They do not stop somebody who writes a script with the public test logins or with a demo's tokens; only the rate limits do that.

## Data model

Every table has a UUID `id` (except `payment_events`) and `created_at`. Money is integer paise. The schema is `src/db/schema.ts`; the SQL is in `drizzle/`.

| Table | Main columns | Protection |
|---|---|---|
| users | role, name, email, password_hash, read_only | unique email |
| restaurants | owner_user_id, name, lat, lng, avg_prep_min, demo_session_id | |
| riders | user_id, capacity, active_load, status, demo_session_id | `CHECK (active_load BETWEEN 0 AND capacity)`, `CHECK (capacity >= 1)`, one rider row per user |
| orders | customer_id, restaurant_id, status, items, total_paise, payment_status, rider_id, batch_id, drop_lat, drop_lng, idempotency_key, request_hash, time of each status | UNIQUE (customer_id, idempotency_key), `CHECK (total_paise >= 0)`; indexes on status and rider_id |
| order_events | order_id, from_status, to_status, actor_role, actor_id, meta | append only; index on order_id |
| offers | order_id, rider_id, status, round, expires_at, responded_at | three partial unique indexes |
| payment_events | id (the provider's event id), type, order_id, amount_paise, raw | primary key removes duplicates; no foreign key on order_id, so a webhook for an unknown order is still recorded |
| support_queries | user_id, order_id, question, answer, tools_used, delay_reason, model, latency_ms | |

Enums, which Postgres enforces: `user_role` customer, restaurant, rider, admin. `order_status` PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED, CANCELLED. `offer_status` PENDING, ACCEPTED, DECLINED, EXPIRED, CANCELLED. `payment_status` PENDING, PAID, REFUND_PENDING. `rider_status` ACTIVE, INACTIVE. `order_events.actor_role` is plain text, so it can also be `system` or `payment`.

Redis keys: `riders:geo`, `riders:seen`, `bull:dispatch:*`, `support:ai:<day>`, `support:ai:demo:<day>`.

## API

| Route | Who |
|---|---|
| `POST /api/orders` | customer |
| `GET /api/orders` (extra) | any login: a customer's, restaurant's or rider's own; an admin all except demos |
| `GET /api/restaurants` (extra) | any login |
| `GET /api/orders/:id` | its customer, restaurant, rider; admin |
| `POST /api/orders/:id/status` | depends on the transition |
| `GET /api/orders/:id/track` | its customer, restaurant, rider; admin |
| `POST /api/riders/:id/location` | that rider |
| `GET /api/riders/:id/offers`, more with `?details=true` | that rider |
| `POST /api/riders/:id/offers/:offerId/accept` | that rider |
| `POST /api/riders/:id/offers/:offerId/decline` (extra) | that rider |
| `POST /api/payments/webhook` | signed provider |
| `POST /api/support/ask` | customer, admin |
| `GET /api/admin/delays` (extra) | admin |
| `POST /api/eval/actors` | automated tests, only when `EVAL_ENABLED=true`; needs `X-Eval-Key` if `EVAL_KEY` is set |
| `POST /api/demo/session` (extra) | anyone, only when `DEMO_ENABLED=true` |
| `POST /api/demo/pay` (extra) | customer, own order, only when `DEMO_ENABLED=true` |
| `POST /api/auth/login` (extra) | anyone |
| `GET /api/auth/me` (extra) | any valid token |
| `GET /health`, `GET /docs` | public |

## Deployment

One Render free web service, built from [`render.yaml`](render.yaml); setup steps in [DEPLOY.md](DEPLOY.md).

- **Build:** `npm ci --include=dev`, `npm run build`, `npm run db:migrate`, `npm run db:seed`. Migrations run in the build because the free plan has no pre-deploy step: a failed migration fails the build and the old version keeps serving. The seed is an upsert, so it is safe on every deploy.
- **Start:** `node dist/server.js`, with no npm or shell in between, so Render's SIGTERM reaches the graceful shutdown in `server.ts`. The app listens on `0.0.0.0:$PORT`.
- **Health check:** `/health`, which touches neither Postgres nor Redis.
- **Postgres:** Neon's *direct* connection string (not the `-pooler` one) with `sslmode=verify-full`. One process with a pool of at most 10 is far below the direct limit (about 105), and Neon requires direct for migrations. Switch to the pooled string only if connections grow.
- **Redis:** Upstash over TLS (`rediss://`).
- **Secrets:** `DATABASE_URL`, `REDIS_URL` and `PAYMENT_WEBHOOK_SECRET` exist only in Render's settings. Render generates `JWT_SECRET`.

## Load simulator

`npm run simulate` (`scripts/simulator/`) is an outside check of dispatch: it knows only the public API. Results are in README.md, "Load simulator".

- **Double assignment:** `ledger.ts` records every accept that got 200. Two for one order fail the run, and at the end every order's `rider_id` must be the recorded rider. An order that cannot be read back fails the run too.
- **Capacity without false alarms:** the server changes a rider's load at some moment between a request and its reply. An order is counted from the accept's reply until just before DELIVERED is sent, so the count is never above the true load, and going over capacity is always real.
- **Late accepts:** `GET /api/riders/:id/offers` lists an offer only while `expires_at > now()` by the database clock. An unanswered offer that leaves the list has therefore expired by the server's own word, and an accept sent then must get 409. No client clock and no `OFFER_TTL_SECONDS` is involved.
- **Connection resets:** a ping, an offer check and the final read of an order are sent once more after an `ECONNRESET`, because repeating them changes nothing. Creates, accepts, payments and status changes are never repeated. The report always shows every reset and when it happened. One answered on the retry does not fail the run; any other does.
- **Real pickup points:** before the clock starts it places one test order per restaurant, reads `pickup` and cancels it. Two orders with one `batch_id` are collected together, then delivered in the order they were accepted.
- **True ending:** an order whose create, payment or status change failed is "stuck". The run ends when every order is delivered or stuck, and the report names the request that failed.
- **Older runs:** each run is a new city at a random place, out of the 8 km range of older orders and riders. Orders left without a rider are cancelled after the check.
- **It found a weakness, now fixed:** `searchWaitingOrders` took the oldest waiting orders wherever they were, so 5 old orders with no rider in range stopped freed riders from waking newer ones. In a burst with 30 such orders, the p95 from READY to the first offer was 66 s before the fix (three runs) and 36 to 47 s after it (three runs).

## Trade-offs

| Choice | Gain | Cost | At larger scale |
|---|---|---|---|
| One process for API, worker and SSE | free, simple to deploy | they share CPU and restart together | split the worker out |
| Postgres guards, not a Redis lock, for correctness | safe if Redis fails | a short row lock per accept | same design |
| Current search per order kept in memory | no Redis commands | with two instances (a deploy) two retry chains can run for one order for a while: wasted work, never a double offer, never a stranded order | keep it in Redis |
| One offer at a time | simple and fair | up to 30 s lost per silent rider | offer to several riders; the guards already allow it |
| SSE hub and rate limits in memory | no Redis commands spent | announcements stay in one instance; a second one (a deploy) is caught up by the 15 s heartbeat re-read; rate limits are right for one server only | Redis pub/sub and shared counters |
| BullMQ *(default)* | delayed jobs survive restarts | some idle Redis traffic | paid Redis |
| Straight-line ETA and detour | free, instant, checkable by hand | ignores roads and traffic | routing API |
| Free tiers | no cost | Render sleeps without a ping, Neon wakes slowly | paid plans |

**Free-tier limits** (checked again 23 Dec 2026):
- **Upstash:** 500K commands a month, 256 MB, 1 database.
- **Neon:** 100 compute-hours a month (about 400 h at the smallest size), 1 GB storage, sleeps after 5 idle minutes and cannot be kept awake on free.
- **Render:** 750 hours a month, enough for one always-on service. It sleeps after 15 minutes without requests, hence the 10-minute `/health` ping, and has no pre-deploy step.

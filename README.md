# Tomato:Live dispatch backend

Backend for a food-delivery app: orders, payments, rider locations, dispatch of each ready order to the nearest free rider, and live tracking.
Node.js 24, TypeScript, Fastify, Postgres and Redis. The design is in [ARCHITECTURE.md](ARCHITECTURE.md).

> Work in progress: so far there is the server skeleton (health check, API docs, error format), the database schema, login with roles (JWT), the graders' `POST /api/eval/actors`, idempotent order creation and reading (`POST /api/orders`, `GET /api/orders/:id`), the order state machine (`POST /api/orders/:id/status`), the signed payment webhook (`POST /api/payments/webhook`) and rider location pings (`POST /api/riders/:id/location`).

## Orders

`POST /api/orders` needs a customer token and an `Idempotency-Key` header (any unique string, such as a UUID). Sending the same key and body again returns the same order; the same key with a different body returns 422. Only `restaurant_id` is required. Example body:

```json
{"restaurant_id": "<restaurant id>", "items": [{"name": "Masala Dosa", "qty": 2, "price": 120.5}], "drop": {"lat": 12.975, "lng": 77.6}}
```

Prices and `total` are in rupees; the server computes `total`. The defaults for left-out fields are in [ARCHITECTURE.md](ARCHITECTURE.md), "Order body".

## Payments

A new order is PLACED. It becomes ACCEPTED when the payment provider calls `POST /api/payments/webhook` with a signed `payment.succeeded` event whose `amount` (rupees) equals the order's `total`. The signature is an HMAC of the exact body bytes with `PAYMENT_WEBHOOK_SECRET`; a bad or older-than-300-s signature gets 400 `INVALID_SIGNATURE`, and a repeated event id gets 200 `{"duplicate": true}` with no change. Details are in [ARCHITECTURE.md](ARCHITECTURE.md), "Payments webhook".

`scripts/pay.ts` plays the provider. With `npm run dev` running in another window:

```powershell
npm run pay -- <order_id> <amount_rupees>                      # pay an order
npm run pay -- <order_id> <amount_rupees> --event-id evt_abc   # send the same event again
npm run pay -- <order_id> <amount_rupees> --url https://example.onrender.com   # another server
```

It reads the secret from `.env`, so to pay on another server `.env` must hold that server's secret.

## Rider locations

A rider sends `POST /api/riders/:id/location` about every 5 seconds with their own rider token and the body `{"lat": 12.9716, "lng": 77.5946}` (`latitude`/`longitude` also work). The answer is 202 `{"received": true}`. Positions live only in Redis, one entry per rider; a rider with no ping for 60 seconds is offline and gets no offers. Another rider's id gives 403, bad coordinates 400, and 503 `LOCATION_UNAVAILABLE` means Redis is unreachable. Details are in [ARCHITECTURE.md](ARCHITECTURE.md), "Rider locations".

To see what Redis holds locally: `docker compose exec redis redis-cli ZRANGE riders:seen 0 -1 WITHSCORES` (rider ids with the time of their last ping, in milliseconds).

## Prerequisites

- Node.js 24 (`node -v` should print `v24.x`)
- Docker Desktop, running (it provides Postgres and Redis locally)

## Local setup

Run these in PowerShell from the repo folder:

```powershell
Copy-Item .env.example .env    # once; then edit .env if needed
docker compose up -d           # starts Postgres and Redis
npm install                    # downloads the libraries in package.json
npm run db:migrate             # creates or updates the tables in your local database
npm run db:seed                # creates the test logins below (safe to repeat)
npm run dev                    # starts the server, restarts on every save; Ctrl+C stops it
```

Then open:
- http://localhost:3000/health: `{"status":"ok","uptime_s":...}`
- http://localhost:3000/docs: every endpoint, with a "Try it out" button

Run the tests (they use made-up settings, not your `.env`). Docker must be running: the tests use a separate local database, `tomato_test`, which they create and migrate by themselves and empty before each test.

```powershell
npm test
```

The race tests attack dispatch with parallel requests: `test/accept.test.ts` (parallel accepts, accept vs the offer timeout, accept vs cancel), `test/accept-without-indexes.test.ts` (runs on a temporary database of its own, created and dropped by the test, because it drops unique indexes) and `test/dispatch-workers.test.ts` (several workers, then two real server processes started with `node --import tsx src/server.ts` and sharing one queue). They print how often each side of a race won; Vitest hides that output for passing tests unless you add `--silent=false`:

```powershell
npx vitest run test/accept.test.ts test/dispatch-workers.test.ts --silent=false
```

If a setting in `.env` is missing or wrong, the server stops at startup and names it.

## Test logins

`npm run db:seed` creates one login per role. The password is public on purpose and protects nothing, so the admin login is **read-only**: it can see everything and change nothing.

| Role | Email | Password |
|---|---|---|
| customer | `customer@tomato.test` | `tomato-demo-123` |
| restaurant | `restaurant@tomato.test` | `tomato-demo-123` |
| rider | `rider@tomato.test` | `tomato-demo-123` |
| admin (read-only) | `admin@tomato.test` | `tomato-demo-123` |

In http://localhost:3000/docs:
1. Run `POST /api/auth/login` with one of these and copy `token`.
2. Click **Authorize** and paste the token.
3. Run `GET /api/auth/me` to see what your token says.

Tokens last `JWT_EXPIRES_IN` (default 7 days).

**Test actors for graders.** `POST /api/eval/actors` creates riders, restaurants and customers in bulk and returns a token for each. It needs no token, and it exists only when `EVAL_ENABLED=true`; otherwise it answers 404. Example body: `{"riders": 100, "restaurants": 5, "customers": 20, "near": {"lat": 12.97, "lng": 77.59}, "rider_capacity": 2}`. At most 500 riders, 200 restaurants and 500 customers per call.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Run from source with auto-restart |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm start` | Run the compiled `dist/` (used in production) |
| `npm run typecheck` | Check types without compiling |
| `npm test` | Run all tests once |
| `npm run db:generate` | After editing `src/db/schema.ts`: write a new migration SQL file into `drizzle/` |
| `npm run db:migrate` | Apply any migration the database (`DATABASE_URL`) has not had yet. Safe to repeat |
| `npm run db:seed` | Create or reset the test logins above. Safe to repeat |
| `npm run pay -- <order_id> <amount>` | Mock payment provider: sign and send a payment webhook (see "Payments") |
| `npm run smoke -- <base_url>` | Short end-to-end check of a running server: health, docs, login, forged webhook, eval actors, an idempotent order (see "Deployment") |

## Deployment

Live: https://tomato-backend-ews6.onrender.com.

It runs on Render (app), Neon (Postgres) and Upstash (Redis), all free tiers. [`render.yaml`](render.yaml) describes the service, and [DEPLOY.md](DEPLOY.md) gives the setup step by step. Each deploy runs the migrations and the test-login seed before it starts the server.

Check any running server end to end:

```powershell
npm run smoke                                        # local server on port 3000
npm run smoke -- https://example.onrender.com        # another server
```

## Error format

Every error has the same shape, whatever went wrong:

```json
{"error": {"code": "VALIDATION_ERROR", "message": "Request validation failed", "details": [{"path": "body.qty", "message": "..."}], "request_id": "4f1c..."}}
```

`request_id` is also sent in the `x-request-id` response header and appears in every server log line for that request.

| Status | Meaning |
|---|---|
| 400 | Bad input (`VALIDATION_ERROR`, `BAD_REQUEST`); a webhook with a bad signature (`INVALID_SIGNATURE`) |
| 401 | No token or a bad one (`UNAUTHORIZED`), wrong email or password (`INVALID_CREDENTIALS`) |
| 403 | Wrong role, or not your resource (`FORBIDDEN`); a change tried with the read-only admin (`READ_ONLY_ADMIN`) |
| 404 | Not found (`NOT_FOUND`, `ORDER_NOT_FOUND`, `RESTAURANT_NOT_FOUND`) |
| 409 | Conflict with the current state (`INVALID_TRANSITION`, `PAYMENT_PENDING`) |
| 422 | Idempotency key reused with a different body (`IDEMPOTENCY_KEY_REUSED`) |
| 429 | Rate limited |
| 500 | Unexpected error (`INTERNAL_ERROR`): no internal details are returned |

## AI usage log

| Step | What AI did | What I decided, changed or checked |
|---|---|---|
| Design and planning | Suggested the tech stack and hosting, and drafted the architecture and build plan | Chose Node.js and TypeScript, approved the stack and free hosting |
| Backend skeleton | Wrote the server, settings check, error format, `/health`, `/docs` and the tests | Read and approved the plan, checked `/health` and `/docs` in the browser, ran all 15 tests |
| Database schema | Wrote the Drizzle schema, the first migration, the test-database setup and tests proving Postgres refuses double offers, double acceptance and overload | Read and approved the plan, read the migration SQL and the constraint explanations, ran the migration and the tests |
| Auth and test actors | Wrote JWT login, the role and ownership guards, the seeded test logins, `POST /api/eval/actors` and their tests | Chose a read-only public admin and status 200 for eval; read and approved the plan, logged in through /docs and ran the tests |
| Creating and reading orders | Wrote `POST /api/orders` (idempotent with `ON CONFLICT DO NOTHING` and a request hash), `GET /api/orders/:id` with its visibility rule, and their tests (20 parallel creates give one order) | Chose the body rules: `restaurant_id` required with a `restaurantId` alias, defaults for the rest, 400 for a field that is sent but invalid; read and approved the plan |
| Order state machine | Wrote the transition table, the one `transitionOrder` function (guarded UPDATE + event in one transaction), `POST /api/orders/:id/status`, the cancellation rules with lock order offers, orders, riders, the dispatch hook, and 70 tests (every legal move, all 23 illegal pairs, wrong roles, parallel cancels) | Reviewed the table before the code; decided admins may also cancel PLACED and ACCEPTED orders, and that the loser of a race gets 200 when the order already has the status it asked for |
| Payment webhook | Wrote `POST /api/payments/webhook` (raw body for that route only, HMAC check with `timingSafeEqual`, 300 s window, event id recorded once with `ON CONFLICT DO NOTHING`), the `applySuccessfulPayment` policy function, the `scripts/pay.ts` mock provider and 24 tests (forged, stale and replayed events, 10 parallel copies, wrong amount, unknown order) | Chose 400 for every signature failure and 200 with a `result` field for verified events that cannot accept the order; added the rule that a correct payment for a cancelled order is marked `REFUND_PENDING`; read and approved the plan |
| First deploy | Checked the current Render, Neon and Upstash docs; wrote `render.yaml` (migrate and seed in the build, plain `node` start), `DEPLOY.md`, the `scripts/smoke.ts` check with its test, and a Postgres pool error handler | Approved the plan; added the seed to the build, the README-login smoke check and the 0.0.0.0/PORT check |
| Rider locations | Wrote the Redis client, `POST /api/riders/:id/location` (one pipeline: `GEOADD` + `ZADD`, no Postgres), the location store (`recordPings`, `findNearby`, `getPosition`, `removeStale`), the 15 s sweeper that sleeps when no rider is active, starting positions for eval riders, a smoke check, and 26 tests with an injected clock; checked by hand that a stopped or paused Redis gives 503 within about 2 s | Approved the plan after adding: 503 (not 500) with a 2 s command timeout when Redis is down or slow, eval still returning actors if Redis fails, no Redis commands for empty lists, `latitude`/`longitude` as aliases, and the note that one ping costs 2 Redis commands |
| Dispatch offers | Wrote the BullMQ queue and worker (own Redis connections, unique job ids), the find-rider and offer-timeout jobs, nearest-first offers with retries that widen to 8 km and never shrink, the reconciler (startup, every 30 s, on returning pings), idle mode that pauses the worker and parks orders when no rider has pinged for 75 s, the order lock that closes the cancel-vs-offer race, `GET /api/riders/:id/offers`, a Redis command counter script and 29 new tests; checked that BullMQ 6 runs on our ioredis 6 | Chose the order lock (advisory lock) over allowing a harmless leftover offer; decided a restaurant may cancel a READY order only while no rider is assigned, checked inside the guarded UPDATE; asked for reconciler rounds to continue after the highest round, a radius that never shrinks, a failed add to clear its mark, and a server that starts with Redis down |
| Accepting and declining offers | Wrote `acceptOffer` (one transaction, three guarded UPDATEs in the order offers, orders, riders, then a read after the rollback to give the real 409 reason), the decline endpoint that searches again at once, `searchWaitingOrders` after a delivery, a freeing cancel or an accept that leaves room, the lock table with the no-deadlock argument in ARCHITECTURE.md, and 27 new tests (50 parallel accepts, accept vs admin and restaurant cancel 50 rounds each, parallel DELIVERED and cancels, Redis down); found that equal head starts let the accept win every race round and widened them so both outcomes are tested | Set the requirements before the plan: exact codes per refusal, 404 for an unknown offer, 409 for a repeated accept, `rider_id` from `RETURNING`, a limited search after delivery, Redis down never failing accept or decline. After reading the plan, added the search after an accept that leaves room (limit 2), asked for foreign-key locks and the webhook's `FOR UPDATE` in the deadlock argument, and corrected the race test to check `active_load` against open orders |
| Race tests | Wrote races on the local Postgres and Redis: 50 parallel accepts, 50 riders racing for one order and one rider accepting 10 offers on a temporary database without the PENDING indexes (with and without the backstops), accept vs the offer timeout and vs cancel (100 rounds each, both outcomes counted), and 50 orders dispatched by 3 workers and by two real server processes; a shared SQL invariant helper. The two-process test found that orders could be stranded for 60 s or more when two instances share the queue; fixed in `searches.ts` (only a job this process replaced is superseded, with bounded memory) and corrected ARCHITECTURE.md. Proved each guard matters by removing it and watching a test fail | Asked for a temporary database for the dropped-index test, the two-process run (as during a Render deploy), counts for both outcomes, the guard-removal proof, one invariant helper and three full runs; required the search memory to stay bounded and 30 riders instead of 25 so the scenario cannot fail by chance |

# RiderFlow

**Real-time food delivery dispatch platform**

RiderFlow is the backend for a food-delivery app: orders, payments, rider locations, dispatch of each ready order to the nearest free rider, and live tracking.
Node.js 24, TypeScript, Fastify, Postgres and Redis. The design is in [ARCHITECTURE.md](ARCHITECTURE.md).

> Work in progress: so far there is the server skeleton (health check, API docs, error format), the database schema, login with roles (JWT), `POST /api/eval/actors` for automated tests, idempotent order creation and reading (`POST /api/orders`, `GET /api/orders/:id`), the order state machine (`POST /api/orders/:id/status`), the signed payment webhook (`POST /api/payments/webhook`), rider location pings (`POST /api/riders/:id/location`), dispatch with race-safe offer acceptance, live tracking with ETA (`GET /api/orders/:id/track`), [AI support](#ai-support) with delay reasons, [rate limits](#rate-limits), and a load simulator with [measured results](#load-simulator), [batching](#batching-before-and-after) of two orders on one route, and the endpoints a [website](#for-the-website) needs.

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

<!-- It reads the secret from `.env`, so to pay on another server `.env` must hold that server's secret. -->

## Rider locations

A rider sends `POST /api/riders/:id/location` about every 5 seconds with their own rider token and the body `{"lat": 12.9716, "lng": 77.5946}` (`latitude`/`longitude` also work). The answer is 202 `{"received": true}`. Positions live only in Redis, one entry per rider; a rider with no ping for 60 seconds is offline and gets no offers. Another rider's id gives 403, bad coordinates 400, and 503 `LOCATION_UNAVAILABLE` means Redis is unreachable. Details are in [ARCHITECTURE.md](ARCHITECTURE.md), "Rider locations".

To see what Redis holds locally: `docker compose exec redis redis-cli ZRANGE riders:seen 0 -1 WITHSCORES` (rider ids with the time of their last ping, in milliseconds).

## Live tracking

`GET /api/orders/:id/track` is a live stream (Server-Sent Events): the response stays open and the server writes an event into it whenever something changes. It is open to the order's customer, its restaurant, its assigned rider and admins. Send the token as `Authorization: Bearer <token>`, or as `?token=<token>` for a browser's `EventSource`, which cannot set headers. The token is hidden from the logs. A missing or bad token gives 401, a stranger 403, an unknown order 404, all as the normal JSON error, before the stream starts.

To watch one in PowerShell (`-N` prints events as they arrive):

```powershell
curl.exe -N "http://localhost:3000/api/orders/ORDER_ID/track?token=TOKEN"
```

Each event is `event: <name>` plus `data: <JSON>`. The stream starts with `retry: 3000`, so a browser reconnects 3 s after a drop and gets a fresh snapshot.

| event | data |
|---|---|
| `snapshot` | `{order_id, status, rider, eta, at}`: always first |
| `status` | `{order_id, status, at}` |
| `location` | `{order_id, rider}`: the rider appeared, moved, went stale, or their position became unavailable |
| `eta` | `{order_id, eta}`: only when the minutes or the stale flag change |
| `heartbeat` | `{at}`: every 15 s |

- `rider` is `null` before a rider is assigned and after DELIVERED or CANCELLED. Otherwise it is `{id, location: {lat, lng, updated_at, stale} | null, location_status}`, where `location_status` is `LIVE`, `STALE` (last ping over 60 s old; the last known position is shown with its time), `UNKNOWN` (no position stored) or `UNAVAILABLE` (Redis is down; status updates still arrive).
- `eta` is `{minutes, stale}` or `null` (no rider, or no known position). It is straight-line distance × 1.3 ÷ 20 km/h: rider → restaurant → customer before pickup, rider → customer after, at least 1 minute.
- On DELIVERED or CANCELLED the stream sends the final `status` and closes. Opening a finished order sends the snapshot and closes.

Example:

```text
event: snapshot
data: {"order_id":"5d6e7f80-...","status":"PICKED_UP","rider":{"id":"9c8b7a6d-...","location":{"lat":12.9806,"lng":77.5946,"updated_at":"2026-12-24T10:41:05.000Z","stale":false},"location_status":"LIVE"},"eta":{"minutes":16,"stale":false},"at":"2026-12-24T10:41:07.000Z"}

event: location
data: {"order_id":"5d6e7f80-...","rider":{"id":"9c8b7a6d-...","location":{"lat":12.9761,"lng":77.5946,"updated_at":"2026-12-24T10:41:10.000Z","stale":false},"location_status":"LIVE"}}

event: eta
data: {"order_id":"5d6e7f80-...","eta":{"minutes":13,"stale":false}}
```

`GET /api/orders/:id` also returns `rider` and `eta` in the same shape. Details are in [ARCHITECTURE.md](ARCHITECTURE.md), "Live tracking and ETA".

## AI support

`POST /api/support/ask` answers questions such as "where is my order?" and "why is it late?". Customers ask about their own orders (without `order_id`: their newest one), admins about any order.

```json
{"question": "Why is my order late?", "order_id": "<order id>"}
```

The AI (Google Gemini) only words the reply. Our code fills in the status, arrival time and delay reason from the order's data, and refuses an AI text that states such a fact itself. The response contains:

- `answer`: the reply
- `answered_by`: `ai` or `template` (a fixed text from the same facts)
- `template_reason`: why the template answered: `NO_API_KEY`, `DAILY_LIMIT`, `AI_ERROR` or `GUARD_REJECTED`
- `facts`: the status, ETA, delay reason and rider distance

It works without an API key. The model is `GEMINI_MODEL` (default `gemini-3.5-flash-lite`). Restart `npm run dev` after changing `.env`: it is read only at the start. To turn the AI on, put `GEMINI_API_KEY` in `.env` ([Google AI Studio](https://aistudio.google.com/apikey)) and set `GEMINI_DAILY_REQUESTS` below [your daily limit](https://aistudio.google.com/rate-limit). On the free tier Google may use the questions to improve its products, so ask with test data only.

`GET /api/admin/delays` (admin) lists the open orders that are late, with a reason for each and a count per reason. The rules are in [ARCHITECTURE.md](ARCHITECTURE.md), "Delay reasons".

## Load simulator

`npm run simulate` ([scripts/simulator.ts](scripts/simulator.ts)) behaves like a small city, using only the public HTTP API and the signed payment webhook. Customers place and pay for orders at a steady rate and restaurants mark them READY. Riders ping every 5 s, ask for offers every 2 s, ignore 10 % of them and deliver the rest, two on one route when they share a `batch_id`. At the end it reads every order back and compares it with what each request was told. It exits with code 1 if two accepts for one order succeeded, a rider went over capacity, an order's final `rider_id` is not the rider who got the 200, a live stream missed something, or any unexpected error came back. It also names the request that failed when orders could not be delivered, and always shows the number of 429 answers and connection resets. After a reset it repeats only a ping, an offer check or the final read of an order, once; never a create, accept, payment or status change.

With the local server running (`npm run dev`) in another window:

```powershell
npm run simulate                                  # 200 orders, 100 riders, 2 minutes
npm run simulate -- --orders 300                  # 300 orders in 2 minutes
npm run simulate -- --orders 300 --duration 5     # a burst
npm run simulate -- --orders 300 --count-redis    # also count Redis commands (local Redis only)
```

Other flags: `--url`, `--riders`, `--customers`, `--limit` (stop after this many seconds; default duration + 120) and `--speed`. Ctrl+C stops the run but still checks and reports; a second Ctrl+C skips the check. A server that is not on this PC needs `--live`; without it, only an estimate of the Upstash commands is printed and nothing is sent. The run signs payments with `PAYMENT_WEBHOOK_SECRET`, so it must be the same as the server's.

### Results

Measured on 28 Dec 2026. **The simulator, the server, Postgres and Redis all ran on one laptop** (Intel i5-1135G7, 8 GB RAM, Windows 11, databases in Docker), so there was almost no network delay and everything shared one CPU. These are not the live site's numbers.

- Server: `npm run build`, then `node dist/server.js` with `OFFER_TTL_SECONDS=30`, `RIDER_OFFLINE_SECONDS=60`, `SEARCH_RADIUS_KM=3,5,8`, `DISPATCH_RETRY_SECONDS=5,10,20,30`, `TRACK_HEARTBEAT_SECONDS=15`, `LOG_LEVEL=warn`, and a database that was empty before run 1.
- Simulator: `--orders 300 --riders 100 --customers 20 --duration 120 --speed 30`, rider capacity 2, three runs in a row. All three are shown.

| | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| Orders placed / delivered | 300 / 300 | 300 / 300 | 300 / 300 |
| Delivered within the 2 minutes | 171 | 170 | 161 |
| All delivered after | 206 s | 222 s | 232 s |
| **Double assignments** | **0** | **0** | **0** |
| **Capacity breaches** | **0** | **0** | **0** |
| `rider_id` mismatches at the end | 0 of 300 | 0 of 300 | 0 of 300 |
| READY to first offer seen, median / p95 / max | 1.1 / 2.0 / 2.0 s | 1.0 / 2.0 / 2.2 s | 1.1 / 2.0 / 3.1 s |
| READY to assigned, median / p95 / max | 1.3 / 31.8 / 61.7 s | 1.1 / 31.0 / 61.7 s | 1.3 / 31.3 / 62.1 s |
| Accepts after the offer had expired | 38, all refused | 27, all refused | 31, all refused |
| 5xx, network or other unexpected errors | 0 | 0 | 0 |
| Live streams with every event | 5 of 5 | 5 of 5 | 5 of 5 |

A separate SQL check of the database afterwards agreed: 900 delivered orders, none accepted twice, every rider's `active_load` equal to their open orders, and no offer accepted after its end.

How to read them:

- **All 300 orders arrived in 2 minutes, but not all were delivered in 2 minutes.** The rest were on the road or waiting behind a rider's first order, and were delivered within the next 2 minutes.
- **The times start when READY is sent and include the wait until a rider's next 2 s poll**, about 1 s on average, so the server's own share is smaller.
- **The 31 s p95 comes from the ignored offers.** An offer nobody answers blocks its order for the full 30 s before the next rider is asked; two in a row give about 62 s.
- **Riders move at 30 × 20 km/h.** One order is about 3 km, or 3.9 km by road. At real speed 100 riders could not deliver 300 orders in minutes: even with nobody ever idle, 2 minutes would need 17.5 × real speed. The flag changes only the pretend riders. The server's ETA still assumes 20 km/h, so this does not test ETA accuracy.
- **What this does not prove.** The server offers an order to one rider at a time, so riders rarely fight for one order here. The [race tests](#local-setup) attack that directly with parallel accepts; this shows that the rules hold under a realistic load.
- In these runs the pretend riders drove to a made-up pickup point in the same area. Since batching was added they drive to the real restaurant (`pickup` on `GET /api/orders/:id`).

**Burst (stress test).** 300 orders in 5 s for 100 riders who can carry 200 at a time, so about 100 orders must wait for a delivery (`--orders 300 --duration 5 --limit 300 --count-redis`, same server settings). On a database with no old orders, two runs gave a READY to first offer p95 of 42.0 s and 37.3 s.

**One customer, with the rate limits on.** On 29 Dec 2026, on the same laptop, one customer placed all 300 orders in 2 minutes (`--orders 300 --customers 1`) with the default limits (60 / 300 / 600 / 6,000 a minute). Of 18,576 requests, **none got a 429**. All 300 orders were delivered after 231 s, with no double assignment, capacity breach or unexpected error. Most limits are far away here: the customer creates about 150 orders a minute, and each rider sends 12 pings and about 30 offer checks.

### A weakness it found, and the fix

After a delivery the server searches again at once for up to 5 waiting orders. It used to take the 5 *oldest* anywhere. Old orders with no rider in range took all 5 places every time, so newer orders waited for their own retries (5 + 10 + 20 + 30 = 65 s). Now it takes the oldest orders whose restaurant is within the largest `SEARCH_RADIUS_KM` of the rider who has room again ([hooks.ts](src/modules/dispatch/hooks.ts)).

The same burst with 30 old READY orders that no rider can reach, three runs before and three after. Each run started with an empty database, on the same laptop with the same settings:

| | Before 1 | Before 2 | Before 3 | After 1 | After 2 | After 3 |
|---|---|---|---|---|---|---|
| READY to first offer, median | 2.0 s | 2.0 s | 2.0 s | 2.0 s | 2.0 s | 2.0 s |
| READY to first offer, **p95** | **66.1 s** | **65.9 s** | **66.3 s** | **41.9 s** | **35.6 s** | **47.1 s** |
| READY to first offer, max | 67.2 s | 67.1 s | 67.1 s | 48.1 s | 44.6 s | 52.9 s |
| READY to assigned, p95 | 66.8 s | 66.4 s | 66.4 s | 48.1 s | 43.6 s | 51.4 s |
| READY to assigned, max | 97.2 s | 127.6 s | 97.3 s | 77.5 s | 89.9 s | 92.1 s |
| All 300 delivered after | 180.5 s | 172.5 s | 171.2 s | 149.9 s | 144.0 s | 151.6 s |
| Redis commands per order, without pings | 71 | 70 | 69 | 47 | 47 | 48 |
| Double assignments, breaches, errors | 0 | 0 | 0 | 0 | 0 | 0 |

- The slowest orders now wait about as long as with no old orders at all. What remains is real waiting: there are more orders than places on the riders.
- The median did not change: half the orders get a rider at once, with or without the fix.
- "READY to assigned" also depends on how many offers the riders happen to ignore, which is random in each run.
- Old orders still cost something: they keep their own retry every 30 s, and while any exist, each delivery or accept reads the rider's position (2 Redis commands).
- A steady run (300 orders in 2 minutes) after the fix, with the 30 old orders still there: median 1.1 s and p95 2.0 s to the first offer, the same as the runs above, with no errors.

### Batching: before and after

A rider on the way to a restaurant gets a second order from there, or from within 500 m, if nobody's food travels more than 30 % further. The rules are in [ARCHITECTURE.md](ARCHITECTURE.md), "Batching". The same change also asks riders with no order before riders who are busy with an order that does not fit, so that step was measured on its own too.

Nine runs on 29 Dec 2026, on the same laptop, with the versions taking turns. Every run: 300 orders, 100 riders, 20 customers, 120 s, speed 30, the server settings above, an empty database and an empty Redis.

| | Run | Before | Free riders first, no batching | Free riders first and batching |
|---|---|---|---|---|
| Orders batched, of 300 | 1 / 2 / 3 | 0 / 0 / 0 | 0 / 0 / 0 | **100 / 102 / 100** |
| Km driven per delivered order | 1 / 2 / 3 | 3.63 / 3.72 / 3.61 | 3.20 / 3.12 / 3.08 | **2.70 / 2.82 / 2.62** |
| READY to assigned, median | 1 / 2 / 3 | 1.2 / 1.2 / 1.1 s | 1.2 / 1.1 / 1.3 s | 1.2 / 1.2 / 1.1 s |
| READY to assigned, p95 | 1 / 2 / 3 | 31.2 / 31.2 / 31.2 s | 31.3 / 31.8 / 31.6 s | 31.4 / 31.3 / 31.7 s |
| READY to delivered, median | 1 / 2 / 3 | 43.2 / 48.5 / 43.9 s | **26.7 / 26.4 / 26.9 s** | 27.3 / 26.9 / 26.0 s |
| READY to delivered, p95 | 1 / 2 / 3 | 83.9 / 81.2 / 85.8 s | **59.7 / 60.0 / 59.2 s** | 56.7 / 57.1 / 59.5 s |
| Delivered in the end | 1 / 2 / 3 | 300 / 300 / 300 | 300 / 300 / 299 | 300 / 300 / 300 |
| Double assignments, breaches, 429s, errors | all | 0 | 0 | 0 |

- **Batching saves distance, not time.** Riders drive about 13 % less than with free riders first alone. The delivery times are the same within the normal spread between runs.
- **The faster delivery comes from asking free riders first.** Before, a busy rider who was slightly nearer got the order and finished another delivery first.
- **Time to assign did not change.** An order never waits for a possible batch. The 31 s p95 is still the ignored offers.
- The 299: an order still on its way when the 240 s limit ended the run.
- Km are straight lines and include the way to the restaurant. The simulator collects two orders together only when the server marks them as a batch. "Before" therefore has none, although a clever rider might sometimes have done so.
- There were enough free riders in these runs. With far fewer, asking them first can help less. That was not measured.

**Redis use.** A steady run with `--count-redis` before this fix, with no old orders, sent 15,452 commands: 9,618 for location pings and about 19 per order for dispatch. That is 3.1 % of Upstash's free 500,000 a month, so about 32 such runs a month and nothing else. Counting also the commands that BullMQ's scripts run inside Redis, it is 51,143 (10.2 %, about 9 runs).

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

**Test actors.** `POST /api/eval/actors` creates riders, restaurants and customers in bulk and returns a token for each. It needs no token, and it exists only when `EVAL_ENABLED=true`; otherwise it answers 404. If the server sets `EVAL_KEY`, send the same value in an `X-Eval-Key` header, or the answer is 401. `npm run smoke` and `npm run simulate` read `EVAL_KEY` from `.env` and send it. Example body: `{"riders": 100, "restaurants": 5, "customers": 20, "near": {"lat": 12.97, "lng": 77.59}, "rider_capacity": 2}`. At most 500 riders, 200 restaurants and 500 customers per call.

## For the website

- **CORS.** Pages on the addresses in `CORS_ORIGINS` may call the API from a browser. Default: `http://localhost:5173` and `http://localhost:4173`.
- **Lists.** `GET /api/orders?status=READY,PICKED_UP&limit=50&offset=0` shows your own orders (an admin sees all except demos). `GET /api/restaurants` shows where to order.
- **Offer details.** `GET /api/riders/:id/offers?details=true` adds `expires_in_ms` for a countdown, the restaurant and both stops.
- **Demo** (only with `DEMO_ENABLED=true`). `POST /api/demo/session` needs no login and returns the tokens of a new customer, restaurant and rider, for 30 minutes. `POST /api/demo/pay` with `{"order_id"}` pays the customer's own order with a pretend payment. At most 5 demos per hour from one address and 40 a day for the whole server; then the answer is 429 `DEMO_LIMIT_REACHED`.

How it works and why: [ARCHITECTURE.md](ARCHITECTURE.md), "The website's needs" and "Demo".

## Website

The website is in [web/](web/), a React app of its own: a first page with a 3D city that tells the story of one order, login, and "Try the demo". How to run and change it: [web/README.md](web/README.md).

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
| `npm run simulate -- --orders 300` | Load test: a pretend city of customers, restaurants and moving riders (see "Load simulator") |
| `npm run smoke -- <base_url>` | Short end-to-end check of a running server: health, docs, login, forged webhook, eval actors, an idempotent order (see "Deployment") |

## Deployment

Live: https://tomato-backend-ews6.onrender.com (the address, the test logins and the database names keep the project's earlier name).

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
| 429 | Too many requests in one minute (`RATE_LIMITED`): wait `details.retry_after` seconds, also in the `Retry-After` header. See [Rate limits](#rate-limits). No new demo for now (`DEMO_LIMIT_REACHED`) |
| 500 | Unexpected error (`INTERNAL_ERROR`): no internal details are returned |

## Rate limits

Each caller has a limit per minute, far above normal use, so that one broken or hostile client cannot slow the server for everyone.

| Requests | Limit per minute | Normal use |
|---|---|---|
| Location pings, per user | 60 | a rider sends 12 (every 5 s) |
| Creating orders, per user | 300 | a customer places a few |
| Questions to AI support, per user | 10 | a person asks one or two |
| All other requests, per user | 600 | a rider sends about 30 offer checks (every 2 s) and a few more |
| Requests without a valid login, per IP address | 6,000 | many people can share one address |

The payment webhook and `/health` have no limit. An open live stream counts as one request. Change the limits with the `RATE_LIMIT_*` settings in `.env`. The counts are kept in memory, which is right for one server only ([ARCHITECTURE.md](ARCHITECTURE.md), "Rate limiting").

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
| Live tracking and ETA | Wrote `GET /api/orders/:id/track` (SSE): a hub in memory that routes order announcements (sent only after each commit) and rider pings to the right streams with no Postgres query, subscribe-before-snapshot with forward-only merging so no update is lost, a 15 s heartbeat that re-reads orders and positions only while streams are open, stale and unavailable locations, closing on DELIVERED/CANCELLED and on shutdown, dropping slow clients, `?token=` for this route only; the pure `estimateEtaMinutes`; `rider` and `eta` on `GET /api/orders/:id`; 30 min position retention with guards; 43 new tests, including real HTTP streams; broke subscribe-before-snapshot on purpose to see the gap test fail | Set 10 requirements before the plan (no lost update in the snapshot gap, no Postgres on pings, heartbeat re-read for two servers during a deploy, null rider and ETA before assignment, stale marking, no rider after delivery, auth before the stream, proxy headers, slow clients, shutdown, Redis down). Chose to keep positions 30 min and a stale-marked ETA; then asked for guards so silent riders cannot crowd `findNearby`, idle mode still starts after 75 s, an idle sweeper sends nothing, and a silent rider gets no offers. After reading the plan, added: listen for disconnect before loading, clean close on a failed snapshot, retry on a failed heartbeat, and keeping plugin headers through `hijack()` |
| Load simulator | Wrote `npm run simulate` (`scripts/simulator/`) and 23 tests: pretend customers and riders on the public API, a ledger that checks double assignment and capacity from the replies and again from the final state, live-stream checks, a Redis counter and the `--live` guard. Ran it 300 orders at a time and checked the result with separate SQL. Tested a suspected weakness on purpose and confirmed it: old unreachable orders delay new ones in a burst. Reported it, changed nothing in dispatch | Set 11 requirements before the plan (public API only, honest and repeatable numbers, no false capacity alarms, separate expected 409s, a report even after Ctrl+C, no loosened checks). After reading the plan, replaced the fixed 30.5 s late accept with the offer's real expiry without trusting the PC's clock, and asked for explicit server settings and the one-laptop note in the results |
| Freed riders wake orders near them | Wrote the failing tests first (5 far old orders and 1 near new one: all 5 searches went to the far ones), then the fix: `searchWaitingOrders` takes the rider, reads their position and filters by distance in Postgres before the limit, for deliveries, cancels and accepts; 10 new tests, including a missing position and Redis down. The typecheck caught a wrong log call in the first version. Measured 3 bursts before and 3 after | Approved the fix after seeing the simulator's numbers; required a failing test first, the radius from the existing setting, the same change in every caller, no change to the accept transaction, tables or offer rules, and all six results shown |
| Rate limiting and simulator fixes | Wrote the in-memory limiter, the client IP rule and their tests; found that `trustProxy: true` let a caller fake their IP, and checked on the live site that Cloudflare refuses a faked `CF-Connecting-IP`. Fixed the simulator's false "all orders delivered" and added the counted retry after a connection reset. Broke the per-user key and the webhook exemption on purpose to see a test fail | Set the requirements (per user, in memory, webhook and `/health` exempt, normal riders never limited, resets never hidden). Chose an own counter over a library so old entries are really deleted, and kept the existing limits. Allowed one retry only for pings, offer checks and final reads |
| AI support and delay reasons | Wrote `POST /api/support/ask` (Gemini words the reply around blanks, our code fills in the facts, a guard refuses any fact the AI wrote itself, a template answers when the AI cannot), `classifyDelay`, `GET /api/admin/delays` and 71 tests with a fake AI; compared models and Google APIs with 12 real requests and found that only `gemini-3.8-flash` gave the 503s; checked Google's current docs and found that the SDK's default retries and follow-up requests would have used quota uncounted | Asked for the guard to cover ETA and delay reason too, a daily limit for the whole server, minimal data to Gemini and at most 5 real requests; read and approved the plan; corrected `RIDER_FAR_AWAY`, which would have called every rider 4 km away late the moment they accepted; doubted that the 503s were just a busy Google, tried `gemini-3.5-flash-lite` and asked for the comparison |
| Batching | Wrote the scoring functions, `formBatch` after the accept, the batch ETA for tracking and support, `pickup` and `batch_id` on the order, the simulator changes and 30 tests. A failing test showed that one of its own examples was a 31.6 % detour and that another test passed for the wrong reason; fixed both. Removed the row lock on purpose to see a test fail. Measured three versions, three runs each | Set the rules before the plan: accept transaction unchanged, 30 % limit with an example, no waiting for a batch, first customer protected, cancel behaviour, honest before and after numbers. Approved writing `batch_id` after the accept and asking free riders first, on condition that the runs show no clear loss |
| Backend for the website | Listed the calls each page needs, then wrote CORS, `GET /api/orders`, `GET /api/restaurants`, offer details, the demo session and payment, `EVAL_KEY` and their tests. Found that the public admin login would have shown visitors each other's demos, and that the open eval endpoint got around the demo limits. Played a whole demo in a real browser from another address, checked that a third address is blocked, ran the simulator twice (300 orders, also with 1 customer) and counted the Redis commands of one demo (84) | Set the rules: no secret in the browser, the same payment code as the webhook, demos kept apart, accept code and rate limits unchanged. Approved the plan and the `@fastify/cors` package. Asked for `EVAL_KEY`, 80 of 100 AI requests for demos and the `DEMO_LIMIT_REACHED` code |
| Rename to RiderFlow | Changed the name in the docs, `/docs`, `package.json` and script titles, reworded the mentions of the original brief, and listed the internal names it left alone | Chose the name and subtitle, and set the rule that nothing the running system depends on may change |
| Website, part 1 | Wrote `web/`: the first page with a 3D city built in code, the scroll story, login, the demo button, simple role pages, still pictures for visitors without 3D, and 17 tests. Looked at its own screenshots and corrected them in several rounds (houses in front of the camera, unreadable text, an invisible road, still pictures that did not change). Tried login, demo and the demo limit in Edge against a local backend, and measured the frame rate | Set the name, slogan, look, storyboard steps and 3D rules (own models, text before 3D, still pictures, no drawing off screen); only true numbers from this README, marked as a simulation; no secret in `web/`. Approved the plan |

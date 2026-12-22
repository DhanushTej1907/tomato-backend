# Tomato:Live dispatch backend

Food-delivery dispatch backend for a hiring contest. The API is graded by automated tests, then the owner explains the code in a live walkthrough. So the code must be correct under concurrency **and** simple enough to explain line by line.

Read before coding:
- `docs/BRIEF.md`: the requirements. Endpoint names, field names and headers there are fixed. (Local file, gitignored.)
- `ARCHITECTURE.md`: the design. If code has to differ from it, say so and update it in the same commit.
- `docs/BUILD_PLAN.md`: the build order, as numbered prompts. Do one at a time and do not start the next one unasked.

## Git: the owner makes every commit

**Never run `git commit` or `git push`**, or anything else that creates or changes commits (merge, rebase, tag, amend). `.claude/settings.json` also blocks both. `git status`, `git diff` and `git log` are fine. When a prompt's work is done, stop and give:

1. a short summary of the changes, file by file
2. how to check that it works
3. a suggested commit message, or two or three commits if the work splits naturally
4. the exact commands to run in PowerShell (`git add ...`, `git commit -m "..."`, `git push`)

Never suggest backdating a commit.

## Stack

Node.js 24 LTS, TypeScript (strict, ESM), Fastify 5, Zod 4 with `fastify-type-provider-zod`, Drizzle ORM with `pg`, Redis with `ioredis`, BullMQ, `@fastify/jwt`, `@fastify/swagger` + `swagger-ui` at `/docs`, `@fastify/rate-limit`, Vitest, `tsx`. AI support: `@google/genai`.

- Install `openapi-types@12`: version 13 conflicts with `fastify-type-provider-zod`.
- Use the stable `drizzle-orm` 0.45 line, not the 1.0 release candidate.
- Ask before adding any other dependency.

Hosting is free tier: Render (one web service runs API + worker + SSE), Neon Postgres, Upstash Redis, and an uptime pinger on `/health` every 10 minutes.

**Changeable defaults** (proposed, not final; keep each behind one small module):
1. The payment webhook moves PLACED to ACCEPTED (`src/modules/payments`).
2. BullMQ is the queue (`src/queue`). Fallback if it uses too many Upstash commands: a small Redis sorted-set queue.
3. Gemini free tier is the LLM (`src/modules/support/llm.ts`), model from `GEMINI_MODEL`.

## Layout

```
src/
  server.ts            start and graceful shutdown
  app.ts               buildApp(): plugins and routes, used by tests
  config.ts            env parsed with Zod, the only place that reads process.env
  db/                  schema.ts, client.ts, seed.ts
  redis.ts
  events.ts            typed in-process event bus
  queue/               queue, worker, job names
  lib/                 errors.ts, geo.ts
  modules/<name>/      routes.ts (HTTP only), service.ts (logic), schemas.ts (Zod)
    auth, eval, orders, riders, dispatch, payments, tracking, support, admin
drizzle/               generated migrations, committed
scripts/simulator.ts
test/
```

## Rules that must never break

1. **Postgres decides assignment, Redis only helps.** Accepting an offer is one transaction with three guarded UPDATEs in this order: offers (PENDING and `expires_at > now()`), orders (READY and `rider_id IS NULL`), riders (`active_load < capacity`). Zero rows at any step means roll back and return 409.
2. **Every transaction locks in the order offers, orders, riders.** Cancel, deliver and accept can then never deadlock.
3. **Unique indexes are the backstop.** One PENDING offer per order, one ACCEPTED per order, one PENDING per rider. Map Postgres error `23505` on the ACCEPTED index to 409 `ORDER_ALREADY_ASSIGNED`, never a 500. In the worker, `23505` on a PENDING index means "try the next rider" or "already offered".
4. **Dispatch never runs in an HTTP request.** Handlers write to Postgres, enqueue and return.
5. **Location pings never touch Postgres.**
6. **Use the database clock** (`now()`) for offer expiry, not `Date.now()`.
7. **Status changes go through one transition function** that does `UPDATE ... WHERE status = :from` and writes an `order_events` row in the same transaction.
8. **Enqueue after commit**, never inside the transaction. The startup reconciler covers a crash in between.
9. **Verify the webhook on the raw bytes**, with `crypto.timingSafeEqual`, before parsing.
10. **The LLM never supplies facts.** Status, ETA and delay reason come from tool results.
11. **`/health` touches neither Postgres nor Redis**, so Neon can sleep.

## BullMQ traps (each was tested)

- Reusing a `jobId` after the job has completed silently does nothing. Use a unique id per attempt, such as `find-rider-<orderId>-<n>`, and set `removeOnComplete` and `removeOnFail`. The database guards against duplicates, not the job id.
- A `jobId` may not contain `:`.
- Worker connections need `maxRetriesPerRequest: null`.
- `drainDelay` is in seconds, `stalledInterval` in milliseconds. Use 60 and 300000 to keep idle Redis use low.

## API conventions

- JSON fields are `snake_case`; TypeScript is `camelCase`. Ids are UUIDs.
- One error shape: `{"error": {"code", "message", "details", "request_id"}}`. Throw `AppError(status, code, message)`; one error handler formats it, Zod errors, 404s and 429s included.
- 400 bad input, 401 no or bad token, 403 wrong role or not yours, 404 missing, 409 conflict, 422 idempotency key reused with another body, 429 rate limited.
- Money is stored in integer paise and returned in rupees as `total`.
- `:id` in `/api/riders/:id` is the rider id that `/api/eval/actors` returns, and must match the token.
- Ignore unknown body fields. Give each route a Zod schema, an OpenAPI summary and an example.

## Rate limits

The graders run 100 riders and 300 orders in 2 minutes, probably from one IP and maybe with few customers. A tight limit would fail their test. Key by user id when there is a token, use the IP only without one, exempt `/health` and the webhook, and take every limit from env. Set `trustProxy` because Render sits in front.

## Security

This repo is public. Real values go only in `.env` (gitignored) and Render's settings. Never write a real key, connection string or the deployment's webhook secret into code, tests, docs or a commit message. Tests use made-up secrets. Never log tokens; redact `Authorization` and `?token=`.

## Working style

- Prefer plain functions and obvious names. No DI containers, base classes or clever generics.
- Comment the *why* of concurrency and security code, not the *what*.
- Write tests with each feature. Tests use the local Docker Postgres and Redis, never Neon or Upstash.
- Before calling a prompt done, run `npm run typecheck` and the tests, and report the real result.
- The owner is new to Node.js and Docker. Explain a new tool or term in one plain sentence the first time it appears, and give the exact command to run.
- End each prompt with a short explanation for the owner: what was built, how a request flows, and two questions a reviewer might ask. If the owner cannot explain a part, simplify it.
- Add a line to the "AI usage log" in README.md for each prompt: what AI did, and what the owner decided, changed or checked. Keep it truthful.
- The owner is on Windows: npm scripts must run in PowerShell (no `rm -rf`, no inline `VAR=x cmd`).

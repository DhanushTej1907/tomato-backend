# Tomato:Live dispatch backend

Backend for a food-delivery app: orders, payments, rider locations, dispatch of each ready order to the nearest free rider, and live tracking.
Node.js 24, TypeScript, Fastify, Postgres and Redis. The design is in [ARCHITECTURE.md](ARCHITECTURE.md).

> Work in progress: the server skeleton (health check, API docs, error format) and the database schema exist so far.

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
npm run dev                    # starts the server, restarts on every save; Ctrl+C stops it
```

Then open:
- http://localhost:3000/health: `{"status":"ok","uptime_s":...}`
- http://localhost:3000/docs: every endpoint, with a "Try it out" button

Run the tests (they use made-up settings, not your `.env`). Docker must be running: the tests use a separate local database, `tomato_test`, which they create and migrate by themselves and empty before each test.

```powershell
npm test
```

If a setting in `.env` is missing or wrong, the server stops at startup and names it.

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
| `npm run db:seed` | Seed test logins. Not working yet: arrives with auth |

## Error format

Every error has the same shape, whatever went wrong:

```json
{"error": {"code": "VALIDATION_ERROR", "message": "Request validation failed", "details": [{"path": "body.qty", "message": "..."}], "request_id": "4f1c..."}}
```

`request_id` is also sent in the `x-request-id` response header and appears in every server log line for that request.

| Status | Meaning |
|---|---|
| 400 | Bad input (`VALIDATION_ERROR`, `BAD_REQUEST`) |
| 401 | No token or a bad one |
| 403 | Wrong role, or not your resource |
| 404 | Not found (`NOT_FOUND`) |
| 409 | Conflict with the current state |
| 422 | Idempotency key reused with a different body |
| 429 | Rate limited |
| 500 | Unexpected error (`INTERNAL_ERROR`): no internal details are returned |

## AI usage log

| Step | What AI did | What I decided, changed or checked |
|---|---|---|
| Design and planning | Suggested the tech stack and hosting, and drafted the architecture and build plan | Chose Node.js and TypeScript, approved the stack and free hosting |
| Backend skeleton | Wrote the server, settings check, error format, `/health`, `/docs` and the tests | Read and approved the plan, checked `/health` and `/docs` in the browser, ran all 15 tests |
| Database schema | Wrote the Drizzle schema, the first migration, the test-database setup and tests proving Postgres refuses double offers, double acceptance and overload | Read and approved the plan, read the migration SQL and the constraint explanations, ran the migration and the tests |

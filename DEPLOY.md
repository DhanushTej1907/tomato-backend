# Deploying RiderFlow

The live service runs on three free services:

- **Render** runs the Node.js app (API, and later the dispatch worker and SSE).
- **Neon** hosts Postgres.
- **Upstash** hosts Redis.

All three are in Singapore, the region closest to India that all three offer.
`render.yaml` describes the Render service. No secret is in the repo: you paste three values into Render's dashboard.

Free limits checked 23 Dec 2026:

| Service | Free limits that matter here |
|---|---|
| Render | Sleeps after 15 min with no requests, and waking takes about 1 min. 750 instance hours a month, enough for one service always on. 0.1 CPU, 512 MB. No pre-deploy step, no shell. |
| Neon | 100 compute-hours a month per project (about 400 h at the smallest size). 1 GB storage. Pauses after 5 idle minutes, which cannot be turned off on free. 5 GB data out a month. |
| Upstash | 1 database, 500K commands a month, 256 MB, 10 GB bandwidth. TLS always on. |

## 1. Neon (Postgres)

1. Sign in at https://console.neon.tech.
2. Click **New Project**.
3. Fill in:
   - **Name**: `tomato`
   - **Postgres version**: **17**, the same as local Docker
   - **Region**: **AWS Asia Pacific (Singapore)**
4. Click **Create**.
5. On the project page, click **Connect**.
6. Turn the **Connection pooling** toggle **off**. The host in the string must **not** contain `-pooler`. This is the *direct* connection, which Neon requires for migrations.
7. Copy the connection string into a text editor on your PC, not into any file in this repo.
8. Edit two things in it:
   - change `sslmode=require` to `sslmode=verify-full`
   - delete `&channel_binding=require`

   The result looks like `postgresql://<user>:<password>@ep-xxxx.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full`.

   **Why the changes:** `verify-full` encrypts the connection and checks Neon's certificate. It is what node-postgres already does, and spelling it out removes a security warning from the logs. node-postgres ignores `channel_binding`.

**Why direct, not pooled:** we run one long-lived server with at most 10 connections, and the direct connection allows about 105. The pooler is for many short-lived (serverless) clients. It also cannot do some things a normal connection can, such as session `SET` and advisory locks.

## 2. Upstash (Redis)

1. Sign in at https://console.upstash.com.
2. Open **Redis** and click **Create Database**.
3. Fill in:
   - **Name**: `tomato`
   - **Primary region**: AWS **ap-southeast-1 (Singapore)**. If the free plan does not offer it, pick the nearest one, such as Mumbai.
   - **Read regions**: none
   - **Eviction**: leave it **off**, if the form shows it. BullMQ needs Redis to keep every key.
4. Pick the **Free** plan and create the database.
5. On the database page, open **Connect** and choose **TCP** (or ioredis).
6. Copy the URL. It starts with `rediss://` (two s: TLS) and looks like `rediss://default:<token>@<name>.upstash.io:6379`.

Use the port the page shows.

## 3. Push the code

Render builds from GitHub, so `render.yaml` must be on GitHub first. Commit and push as usual (see the commands at the end of the current prompt).

## 4. Render (the app)

1. Sign in at https://dashboard.render.com with GitHub.
2. Click **New**, then **Blueprint**.
3. Connect the GitHub account if asked, and pick this repository and the `main` branch.
4. Render reads `render.yaml` and shows one web service, `tomato-backend`, on the **Free** plan. That is RiderFlow under its earlier name: keep it, because a new name in `render.yaml` could create a second service.
5. It asks for the five values marked `sync: false`. Paste them here and nowhere else:

   | Key | Value |
   |---|---|
   | `DATABASE_URL` | the edited Neon direct string from step 1 |
   | `REDIS_URL` | the Upstash `rediss://` URL from step 2 |
   | `PAYMENT_WEBHOOK_SECRET` | the secret shared with the payment provider, which signs its webhooks with it |
   | `GEMINI_API_KEY` | your key from https://aistudio.google.com/apikey |
   | `EVAL_KEY` | a long random text that only you know, see below |

   If the service already exists, Render does not ask again: open it, click **Environment**, add `GEMINI_API_KEY` and `EVAL_KEY` and save. Without the first the site works, and support answers come from the template.

   **`EVAL_KEY`** closes `POST /api/eval/actors` to strangers. **Without it anyone can create test riders and use up the free limits.** Make one (16 characters or more) in PowerShell, and put the same value in your own `.env`, so that `npm run smoke` and `npm run simulate` can send it:

   ```powershell
   node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
   ```

6. Click **Apply** (or **Deploy Blueprint**). The first build takes a few minutes.

Render sets the rest from `render.yaml`:

| Key | Value | Why |
|---|---|---|
| `NODE_ENV` | `production` | |
| `LOG_LEVEL` | `info` | |
| `EVAL_ENABLED` | `true` | the smoke test and the simulator call `POST /api/eval/actors` |
| `DEMO_ENABLED` | `true` | the website's demo and demo payment |
| `CORS_ORIGINS` | the two local addresses | websites that may call the API from a browser; add the website's address here once it exists |
| `JWT_EXPIRES_IN` | `7d` | |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | see ARCHITECTURE.md, "AI support" |
| `GEMINI_DAILY_REQUESTS` | `100` | keeps public users inside the free Gemini quota; set it below the limit at https://aistudio.google.com/rate-limit |
| `JWT_SECRET` | generated by Render | random, nobody sees it |

**Do not set** `HOST` or `PORT`. The app listens on `0.0.0.0` by default, and Render sets `PORT` (10000).

The Node version comes from `engines` in `package.json` (`>=24 <25`). Without it, Render would pick Node 26.

### What the build does

```
npm ci --include=dev    install exactly what package-lock.json says, including TypeScript
npm run build           compile src/ to dist/
npm run db:migrate      apply any new migration to Neon
npm run db:seed         create or reset the README test logins
```

Then Render runs `node dist/server.js` and waits until `/health` answers.

If a migration fails, the build fails and the previous version keeps running. In the build log you should see `Migrations applied.` and `Test logins ready`.

## 5. Check it

1. Open `https://<service>.onrender.com/docs` in an incognito window.
2. Run the smoke test from your PC:

   ```powershell
   npm run smoke -- https://<service>.onrender.com
   ```

   Every line should say PASS. If the README login fails, the message says the seed has not run: look for `db:seed` in the Render build log.
3. Put the live URL in README.md, "Deployment".

## 6. Uptime ping (do not skip)

Render's free plan puts the app to sleep after 15 minutes without requests. The first request would then wait about a minute.

Set up a free monitor that calls `/health` every 10 minutes. `/health` touches neither Postgres nor Redis, so Neon can still pause and save compute-hours.

1. Sign up at https://uptimerobot.com or https://cron-job.org.
2. Create a monitor:
   - type **HTTP(s)**
   - URL `https://<service>.onrender.com/health`
   - interval **10 minutes**
3. Check that it shows "up" after the first run.

## Later deploys

Every push to `main` redeploys by itself. Watch it in Render: **tomato-backend**, then **Events** or **Logs**.

- **To change a secret:** **Environment** in the service, edit, and save. Render redeploys.
- **Changing `JWT_SECRET`** logs everyone out: old tokens stop working.

## If something fails

| Symptom | Likely cause |
|---|---|
| Build log: `Invalid environment: - DATABASE_URL: missing` | A value from step 4.5 was not saved. Add it under **Environment**. |
| Build log: `Migration failed: ... password authentication failed` | `DATABASE_URL` was copied wrong. Copy it again from Neon. |
| Build log: `tsc: not found` | The build command lost `--include=dev`. |
| Smoke: eval check says 401 | `EVAL_KEY` in your `.env` is missing or not the one in Render. |
| Website: the browser console says "blocked by CORS policy" | The site's address is not in `CORS_ORIGINS`, or it has a `/` at the end. |
| Smoke: eval check says 404 | `EVAL_ENABLED` is not exactly `true`. |
| Smoke: first check times out | The service is still building or asleep. Wait a minute and run it again. |

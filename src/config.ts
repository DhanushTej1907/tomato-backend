// The only file that reads process.env. Everything else imports `config` from here,
// so a missing or wrong setting stops the server at startup instead of failing mid-request.
import { z } from 'zod';

// Env values are always strings. z.coerce.number() turns "3000" into 3000.
const positiveInt = z.coerce.number().int().positive();

// Only the exact text "true" turns a switch on. z.coerce.boolean() would be wrong here: it
// treats any non-empty string as true, so EVAL_ENABLED=false would enable the endpoint.
const offByDefault = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

// An origin is scheme + host + port, exactly as a browser sends it in the Origin header. A
// path or a final "/" would never match, so it is refused at startup instead of failing
// silently in the browser. "*" (every website) is refused too.
const isWebOrigin = (text: string) =>
  /^https?:\/\//.test(text) && URL.canParse(text) && new URL(text).origin === text;

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: positiveInt.default(3000),
  // 0.0.0.0 listens on every network interface; Render needs this to reach the app.
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  TEST_DATABASE_URL: z.url().optional(),
  TEST_REDIS_URL: z.url().optional(),

  JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
  // How long a token stays valid, e.g. "7d" or "12h". Long enough for a week of testing.
  JWT_EXPIRES_IN: z
    .string()
    .regex(/^\d+[smhd]$/, 'must look like 7d, 12h, 30m or 90s')
    .default('7d'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1),

  // Turns on POST /api/eval/actors, which creates test actors and gives out their tokens.
  EVAL_ENABLED: offByDefault,
  // When set, that endpoint needs the same value in the X-Eval-Key header. Empty: open to
  // anyone, for local use. Only characters that may stand in a header, and long enough not to
  // be guessed.
  EVAL_KEY: z
    .string()
    .regex(/^[\x21-\x7e]{16,200}$/, 'must be 16 to 200 characters, without spaces')
    .optional(),

  // The website's demo (src/modules/demo): POST /api/demo/session and /pay. Off: both are 404.
  DEMO_ENABLED: offByDefault,
  // How long a demo's tokens work.
  DEMO_SESSION_MINUTES: positiveInt.max(24 * 60).default(30),
  // New demos per 24 hours for the whole server, and per hour from one IP address.
  DEMO_SESSIONS_PER_DAY: positiveInt.default(40),
  DEMO_SESSIONS_PER_IP_HOUR: positiveInt.default(5),
  // The part of GEMINI_DAILY_REQUESTS that all demos together may use.
  DEMO_AI_DAILY_REQUESTS: z.coerce.number().int().min(0).default(80),

  // The websites whose pages may read our answers in a browser (CORS), separated by commas.
  // The default is Vite's two local addresses: `npm run dev` and `npm run preview`.
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173,http://localhost:4173')
    .transform((text) => text.split(',').map((part) => part.trim()))
    .refine((origins) => origins.every(isWebOrigin), {
      message: 'must be addresses like https://my-site.example, separated by commas, with no path and no / at the end',
    }),

  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
  // Requests to Gemini per day for the whole server; one question uses 2 to 5. 0 turns the AI off.
  GEMINI_DAILY_REQUESTS: z.coerce.number().int().min(0).default(100),

  OFFER_TTL_SECONDS: positiveInt.default(30),
  RIDER_OFFLINE_SECONDS: positiveInt.default(60),
  // How long the location store keeps a silent rider's last position. Offline still means
  // RIDER_OFFLINE_SECONDS; this only lets tracking show a stale position instead of none.
  RIDER_FORGET_SECONDS: positiveInt.default(1800),
  // How often each open tracking stream gets a heartbeat and a re-read of its order.
  // Decimals are allowed so tests can run several heartbeats in a second.
  TRACK_HEARTBEAT_SECONDS: z.coerce.number().positive().default(15),
  // "3,5,8" becomes [3, 5, 8]: the search radius in km for each retry.
  SEARCH_RADIUS_KM: z
    .string()
    .default('3,5,8')
    .transform((text) => text.split(',').map((part) => Number(part.trim())))
    .pipe(z.array(z.number().positive()).min(1)),
  // Seconds to wait before searching again when nobody is free: "5,10,20,30" means retry
  // after 5, 10 and 20 s (widening the radius each time), then every 30 s in a new round.
  // Decimals are allowed so tests can run the whole schedule in about a second.
  DISPATCH_RETRY_SECONDS: z
    .string()
    .default('5,10,20,30')
    .transform((text) => text.split(',').map((part) => Number(part.trim())))
    .pipe(z.array(z.number().positive()).min(1)),

  // Render sets RENDER=true by itself. It tells us which IP header to believe (lib/client-ip.ts).
  RENDER: z
    .string()
    .optional()
    .transform((value) => value === 'true'),

  // Requests per minute. A normal rider sends 12 pings and 30 offer checks a minute, so a limit
  // below twice that is refused at startup: it would block riders who do nothing wrong.
  RATE_LIMIT_LOCATION: positiveInt.min(24).default(60),
  RATE_LIMIT_ORDERS: positiveInt.default(300),
  RATE_LIMIT_SUPPORT: positiveInt.default(10),
  RATE_LIMIT_USER: positiveInt.min(60).default(600),
  RATE_LIMIT_IP: positiveInt.default(6000),
});

export type Config = z.infer<typeof envSchema>;

/** Parses an env object. Throws an Error listing every problem, one per line. */
export function parseEnv(env: Record<string, string | undefined>): Config {
  // `GEMINI_API_KEY=` in .env arrives as "". Treat empty as unset so defaults apply.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));

  const result = envSchema.safeParse(cleaned);
  if (!result.success) {
    const lines = result.error.issues.map((issue) => {
      const name = issue.path.join('.');
      // Zod says "expected string, received undefined" for a missing value; say it plainly.
      const message = cleaned[name] === undefined ? 'missing' : issue.message;
      return `  - ${name}: ${message}`;
    });
    throw new Error(`Invalid environment:\n${lines.join('\n')}`);
  }
  return result.data;
}

function loadConfig(): Config {
  try {
    return parseEnv(process.env);
  } catch (error) {
    // The logger does not exist yet, so print straight to stderr. Only names and
    // reasons are printed, never the values, which may be secrets.
    console.error((error as Error).message);
    console.error('Copy .env.example to .env and fill it in (see README.md, "Local setup").');
    process.exit(1);
  }
}

export const config = loadConfig();

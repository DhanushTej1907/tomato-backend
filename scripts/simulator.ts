// `npm run simulate`: a load test that behaves like a small city, using only the public API
// and the signed payment webhook. Customers place and pay for orders, restaurants mark them
// READY, and riders ping, take offers and deliver. Then it checks from the outside that no
// order went to two riders and no rider carried too much.
//
//   npm run simulate                                        200 orders, 100 riders
//   npm run simulate -- --orders 300                        300 orders in 2 minutes
//   npm run simulate -- --orders 300 --count-redis          also count Redis commands (local only)
//
// The parts are in scripts/simulator/. PAYMENT_WEBHOOK_SECRET and EVAL_KEY come from
// .env (read through config.ts) and are never printed.
import { parseArgs } from 'node:util';
import { config } from '../src/config.js';
import { sleep } from './simulator/api.js';
import { countRedisCommands, formatRedisCount, formatUpstashEstimate } from './simulator/redis-count.js';
import { findFailures, formatReport } from './simulator/report.js';
import { PING_EVERY_MS, POLL_EVERY_MS } from './simulator/riders.js';
import { runSimulation } from './simulator/run.js';

const USAGE = `Usage: npm run simulate -- [flags]
  --url <url>        server to test (default http://localhost:3000)
  --orders <n>       1 to 5000 (default 200)
  --riders <n>       1 to 500 (default 100)
  --customers <n>    1 to 500 (default 20)
  --duration <s>     the orders arrive evenly over this time (default 120)
  --limit <s>        stop after this time, delivered or not (default: duration + 120)
  --speed <n>        riders are this many times faster than 20 km/h (default 30)
  --count-redis      count Redis commands; needs a local server and a local Redis
  --live             required for a server that is not on this PC`;

function quit(message: string): never {
  console.error(message);
  process.exit(1);
}

function readFlags() {
  try {
    return parseArgs({
      options: {
        url: { type: 'string', default: 'http://localhost:3000' },
        orders: { type: 'string', default: '200' },
        riders: { type: 'string', default: '100' },
        customers: { type: 'string', default: '20' },
        duration: { type: 'string', default: '120' },
        limit: { type: 'string' },
        // One order is about 3 km, so 3.9 km by road (x 1.3). 300 orders are 1,170 km: shared
        // by 100 riders in 120 s that is 350 km/h each, 17.5 times a real 20 km/h rider, with
        // nobody ever idle. 30 leaves room for waiting and ignored offers.
        speed: { type: 'string', default: '30' },
        'count-redis': { type: 'boolean', default: false },
        live: { type: 'boolean', default: false },
      },
    }).values;
  } catch (error) {
    return quit(`${(error as Error).message}\n\n${USAGE}`);
  }
}

const flags = readFlags();

function wholeNumber(name: string, text: string, max: number): number {
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > max) quit(`--${name} must be a whole number from 1 to ${max}\n\n${USAGE}`);
  return value;
}

const isLocal = (url: string) => ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);

if (!URL.canParse(flags.url)) quit(`Not a URL: ${flags.url}\n\n${USAGE}`);
const durationS = wholeNumber('duration', flags.duration, 3_600);
const options = {
  // Only the origin, so a path or a trailing slash cannot break the request URLs.
  baseUrl: new URL(flags.url).origin,
  orders: wholeNumber('orders', flags.orders, 5_000),
  riders: wholeNumber('riders', flags.riders, 500),
  customers: wholeNumber('customers', flags.customers, 500),
  durationS,
  limitS: wholeNumber('limit', flags.limit ?? String(durationS + 120), 7_200),
  speed: wholeNumber('speed', flags.speed, 1_000),
  ignoreRate: 0.1,
  pingEveryMs: PING_EVERY_MS,
  pollEveryMs: POLL_EVERY_MS,
  webhookSecret: config.PAYMENT_WEBHOOK_SECRET,
  evalKey: config.EVAL_KEY,
};

if (flags['count-redis'] && !(isLocal(options.baseUrl) && isLocal(config.REDIS_URL))) {
  quit('--count-redis works only when both the server and REDIS_URL are on this PC.');
}
if (!isLocal(options.baseUrl)) {
  console.log(formatUpstashEstimate(options).join('\n'));
  if (!flags.live) quit(`\n${options.baseUrl} is not on this PC. Nothing was sent. Add --live to really run against it.`);
  console.log('\nStarting in 5 s. Press Ctrl+C to cancel.');
  await sleep(5_000);
}

// First Ctrl+C: stop, check every order, print the report. Second: print what we have now.
const stop = new AbortController();
const hurry = new AbortController();
process.on('SIGINT', () => {
  if (stop.signal.aborted) {
    hurry.abort();
    return;
  }
  console.log('\nStopping: checking every order, then the report. Press Ctrl+C again to skip the check.');
  stop.abort();
});

const counter = flags['count-redis'] ? await countRedisCommands(config.REDIS_URL) : null;
try {
  const result = await runSimulation(options, { stop: stop.signal, hurry: hurry.signal }, console.log);
  console.log(formatReport(result).join('\n'));
  if (counter) console.log(formatRedisCount(await counter.stop(), options.orders).join('\n'));
  const failed = findFailures(result).length > 0;
  // 130 is the usual exit code for "stopped by Ctrl+C".
  process.exit(failed ? 1 : result.endedBecause === 'interrupted' ? 130 : 0);
} catch (error) {
  quit(`Simulation could not run: ${(error as Error).message}`);
}

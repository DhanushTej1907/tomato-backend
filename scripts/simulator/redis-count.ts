// How many Redis commands a run costs. Upstash's free tier allows 500,000 a month.
//
// countRedisCommands() measures it, on a local Redis only. estimateRedisCommands() guesses it
// for a server whose Redis we cannot see, from numbers measured that way.
import { Redis } from 'ioredis';
import { PING_EVERY_MS } from './riders.js';

export const UPSTASH_MONTHLY_LIMIT = 500_000;

// Measured locally with --count-redis, pings not included. These are the numbers of a burst
// (300 orders in 5 s: 32 and 315), rounded up, because orders that wait for a rider are
// searched again and again. At a steady rate an order costs about 19 and 138.
const COMMANDS_PER_ORDER = 35;
const COMMANDS_PER_ORDER_WITH_LUA = 320;

export interface RedisCount {
  /** Commands the server sent. */
  sent: number;
  /** Commands that BullMQ's Lua scripts ran inside Redis. */
  insideLua: number;
  byCommand: [string, number][];
}

/** Counts every command on this Redis until stop() is called. MONITOR slows Redis a little. */
export async function countRedisCommands(redisUrl: string): Promise<{ stop(): Promise<RedisCount> }> {
  const base = new Redis(redisUrl);
  const monitor = await base.monitor();
  const database = String(base.options.db ?? 0);
  const byCommand = new Map<string, number>();
  let sent = 0;
  let insideLua = 0;
  monitor.on('monitor', (_time: string, args: string[], source: string, db: string) => {
    if (db !== database) return;
    if (source === 'lua') {
      insideLua++;
      return;
    }
    sent++;
    const name = (args[0] ?? '?').toUpperCase();
    byCommand.set(name, (byCommand.get(name) ?? 0) + 1);
  });
  return {
    async stop() {
      // Copied before disconnecting, once the last lines have arrived.
      await new Promise((resolve) => setTimeout(resolve, 200));
      monitor.disconnect();
      base.disconnect();
      return { sent, insideLua, byCommand: [...byCommand].sort((a, b) => b[1] - a[1]) };
    },
  };
}

const share = (commands: number) => `${((commands / UPSTASH_MONTHLY_LIMIT) * 100).toFixed(1)} %`;

export function formatRedisCount(count: RedisCount, orders: number): string[] {
  const total = count.sent + count.insideLua;
  const pings = count.byCommand
    .filter(([name]) => name === 'GEOADD' || name === 'ZADD')
    .reduce((sum, [, n]) => sum + n, 0);
  return [
    '',
    'Redis commands (local Redis, everything the server sent during the run)',
    `  sent: ${count.sent} (${share(count.sent)} of Upstash's 500,000 a month)`,
    `  with those inside Lua scripts: ${total} (${share(total)})`,
    `  location pings: ${pings}; everything else per order: ${((count.sent - pings) / orders).toFixed(1)} sent, ${((total - pings) / orders).toFixed(1)} with Lua`,
    `  by command: ${count.byCommand.map(([name, n]) => `${name} ${n}`).join(', ')}`,
  ];
}

/** What a run would cost at most: pings for the whole time limit, plus dispatch per order. */
export function formatUpstashEstimate(options: { orders: number; riders: number; limitS: number }): string[] {
  // Each ping is 2 commands, GEOADD and ZADD.
  const pings = Math.ceil((options.riders * options.limitS * 1_000) / PING_EVERY_MS) * 2;
  const low = pings + options.orders * COMMANDS_PER_ORDER;
  const high = pings + options.orders * COMMANDS_PER_ORDER_WITH_LUA;
  return [
    `Estimated Upstash commands if the run lasts its full ${options.limitS} s:`,
    `  about ${low} (${share(low)} of the free 500,000 a month), or ${high} (${share(high)}) if commands inside Lua scripts are counted too.`,
    `  ${pings} of them are location pings.`,
  ];
}

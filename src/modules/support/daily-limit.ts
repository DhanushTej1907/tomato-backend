// Counts requests to Gemini for the whole server, so public demo users cannot use up the free
// quota. One Redis counter per day: a restart does not reset it, and it is shared if two
// servers run. Redis is used only when somebody asks a question.
import { redis } from '../../redis.js';

const KEEP_SECONDS = 2 * 24 * 60 * 60;

/** Google's quota day starts at midnight Pacific time, so ours does too. en-CA gives 2026-12-29. */
export function quotaDay(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(now);
}

/** One counter for all requests, and one more for those of website demos. */
export type AiBudget = 'all' | 'demo';

const budgetKey = (budget: AiBudget) => `support:ai:${budget === 'demo' ? 'demo:' : ''}${quotaDay()}`;

/**
 * Takes one request from today's budget, or returns false if none is left. INCR is atomic, so
 * two questions at once can never both take the last one. Throws if Redis is down; the caller
 * then uses the template, because without a count we must not spend quota.
 */
export async function takeAiRequest(maxPerDay: number, budget: AiBudget = 'all'): Promise<boolean> {
  const key = budgetKey(budget);
  const used = await redis.incr(key);
  if (used === 1) await redis.expire(key, KEEP_SECONDS);
  return used <= maxPerDay;
}

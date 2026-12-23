// Reads the Postgres error code and constraint name from an error thrown by a query.
// Later code uses it to turn a constraint refusal into a clear 409 instead of a 500,
// for example 23505 on offers_one_accepted_per_order -> ORDER_ALREADY_ASSIGNED.

/** The Postgres error codes we act on. */
export const PG_UNIQUE_VIOLATION = '23505';
export const PG_CHECK_VIOLATION = '23514';

export interface PgErrorInfo {
  code: string;
  constraint: string | undefined;
}

/**
 * Returns the Postgres code and constraint, or undefined if this is not a Postgres error.
 * Drizzle wraps the driver's error in a DrizzleQueryError and keeps the original in
 * `.cause`, so we look through the cause chain (a few levels at most).
 */
export function getPgError(error: unknown): PgErrorInfo | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    const candidate = current as Error & { code?: unknown; constraint?: unknown };
    // Postgres codes are always five characters, like 23505.
    if (typeof candidate.code === 'string' && /^[0-9A-Z]{5}$/.test(candidate.code)) {
      return {
        code: candidate.code,
        constraint: typeof candidate.constraint === 'string' ? candidate.constraint : undefined,
      };
    }
    current = candidate.cause;
  }
  return undefined;
}

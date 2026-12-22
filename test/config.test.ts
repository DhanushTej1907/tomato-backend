import { describe, expect, it } from 'vitest';
import { parseEnv } from '../src/config.js';

// A minimal valid environment, with made-up values.
const base = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'x'.repeat(32),
  PAYMENT_WEBHOOK_SECRET: 'whsec_fake',
};

describe('parseEnv', () => {
  it('applies defaults', () => {
    const config = parseEnv(base);

    expect(config.PORT).toBe(3000);
    expect(config.OFFER_TTL_SECONDS).toBe(30);
    expect(config.SEARCH_RADIUS_KM).toEqual([3, 5, 8]);
    expect(config.EVAL_ENABLED).toBe(false);
    expect(config.GEMINI_API_KEY).toBeUndefined();
  });

  it('names every missing or invalid variable', () => {
    const { JWT_SECRET: _omit, ...withoutSecret } = base;

    expect(() => parseEnv({ ...withoutSecret, PORT: 'abc' })).toThrow(/JWT_SECRET: missing/);
    expect(() => parseEnv({ ...withoutSecret, PORT: 'abc' })).toThrow(/PORT/);
  });

  it('rejects a short JWT secret', () => {
    expect(() => parseEnv({ ...base, JWT_SECRET: 'short' })).toThrow(/JWT_SECRET: must be at least 32/);
  });

  it('reads EVAL_ENABLED=false as false, not as a truthy string', () => {
    expect(parseEnv({ ...base, EVAL_ENABLED: 'false' }).EVAL_ENABLED).toBe(false);
    expect(parseEnv({ ...base, EVAL_ENABLED: 'true' }).EVAL_ENABLED).toBe(true);
  });

  it('treats an empty value as unset', () => {
    expect(parseEnv({ ...base, GEMINI_API_KEY: '' }).GEMINI_API_KEY).toBeUndefined();
  });

  it('never puts a secret value in the error message', () => {
    expect(() => parseEnv({ ...base, JWT_SECRET: 'tooShortSecret' })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('tooShortSecret') }),
    );
  });
});

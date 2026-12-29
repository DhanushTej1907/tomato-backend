// Runs the smoke checks against a real local server on a free port, so scripts/smoke.ts
// keeps matching the API as it changes.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { closeDb } from '../src/db/client.js';
import { closeRedis } from '../src/redis.js';
import { seedTestLogins } from '../src/modules/auth/test-logins.js';
import { runSmokeChecks } from '../scripts/smoke-checks.js';
import { resetDb } from './support/db.js';

let app: App;
let baseUrl: string;

beforeAll(async () => {
  await resetDb();
  // The deployment seeds in its build command; here we seed by hand.
  await seedTestLogins();
  app = await buildApp({ evalEnabled: true });
  // Port 0 asks the operating system for any free port.
  baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
});

afterAll(async () => {
  await app.close();
  await closeDb();
  await closeRedis();
});

it('passes every smoke check against a running server', async () => {
  const results = await runSmokeChecks(baseUrl);

  const failed = results.filter((result) => !result.ok);
  expect(failed).toEqual([]);
  expect(results.map((result) => result.name)).toHaveLength(9);
});

it('says the seed has not run when the README login is missing', async () => {
  await resetDb();

  const results = await runSmokeChecks(baseUrl);

  const login = results.find((result) => result.name === 'README customer login works');
  expect(login).toMatchObject({ ok: false });
  expect(login?.detail).toContain('the seed has not run');
});

it('sends the eval key to a server that asks for one, and never shows it', async () => {
  const evalKey = 'made-up-eval-key-for-tests';
  const locked = await buildApp({ evalEnabled: true, evalKey });
  try {
    const url = await locked.listen({ host: '127.0.0.1', port: 0 });
    const actors = async (key?: string) => {
      const results = await runSmokeChecks(url, key);
      expect(JSON.stringify(results)).not.toContain(evalKey);
      return results.find((result) => result.name === 'POST /api/eval/actors')!;
    };
    expect((await actors(evalKey)).ok).toBe(true);
    expect(await actors()).toMatchObject({ ok: false, detail: expect.stringContaining('EVAL_KEY') });
  } finally {
    await locked.close();
  }
});

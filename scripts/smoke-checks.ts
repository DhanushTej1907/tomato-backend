// A short end-to-end check of a running server, local or live. Used by scripts/smoke.ts
// (the command line) and by test/smoke.test.ts (so the checks keep matching the API).
//
// It does not import config.ts: it only knows the base URL and, if the server asks for one, the
// eval key, so it can check any deployment from any PC. It does write a few rows (one actor of each kind
// and one order), like any other test run.
import { randomUUID } from 'node:crypto';

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

// The public README login. Not a secret: the README prints it.
const TEST_CUSTOMER = { email: 'customer@tomato.test', password: 'tomato-demo-123' };

// A Render free service that has spun down takes about a minute to wake up, so the first
// request may wait that long. After it answers, the server is awake.
const FIRST_TIMEOUT_MS = 90_000;
const TIMEOUT_MS = 15_000;

interface Reply {
  status: number;
  // Parsed JSON, or null when the body is not JSON (for example the /docs HTML page).
  body: any;
  text: string;
}

async function call(
  baseUrl: string,
  method: string,
  path: string,
  { headers = {}, body, timeoutMs = TIMEOUT_MS }: { headers?: Record<string, string>; body?: string | object; timeoutMs?: number } = {},
): Promise<Reply> {
  const finalHeaders = { ...headers };
  let payload: string | undefined;
  if (typeof body === 'string') {
    payload = body;
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    finalHeaders['content-type'] = 'application/json';
  }
  const response = await fetch(new URL(path, baseUrl), {
    method,
    headers: finalHeaders,
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not JSON; the check decides whether that matters.
  }
  return { status: response.status, body: parsed, text };
}

/** Short description of an unexpected reply, for the FAIL line. */
function unexpected(reply: Reply): string {
  return `got ${reply.status}: ${reply.text.slice(0, 200)}`;
}

/**
 * Runs every check in order and returns one result per check. A check whose input is
 * missing because an earlier check failed is reported as failed with "skipped".
 * `evalKey` is the server's EVAL_KEY, if it has one. It is sent and never printed.
 */
export async function runSmokeChecks(baseUrl: string, evalKey?: string): Promise<CheckResult[]> {
  const results: CheckResult[] = [];

  // Runs one check. `fn` returns a detail string on success, throws an Error on failure.
  async function check(name: string, fn: () => Promise<string>): Promise<boolean> {
    try {
      results.push({ name, ok: true, detail: await fn() });
      return true;
    } catch (error) {
      results.push({ name, ok: false, detail: (error as Error).message });
      return false;
    }
  }
  const skip = (name: string, reason: string) => results.push({ name, ok: false, detail: `skipped: ${reason}` });

  const healthy = await check('GET /health', async () => {
    const reply = await call(baseUrl, 'GET', '/health', { timeoutMs: FIRST_TIMEOUT_MS });
    if (reply.status !== 200 || reply.body?.status !== 'ok') throw new Error(unexpected(reply));
    return `ok, up ${reply.body.uptime_s} s`;
  });
  if (!healthy) {
    // Nothing else can work, and every later check would wait for its own timeout.
    skip('everything else', 'the server did not answer /health');
    return results;
  }

  await check('GET /docs and /docs/json', async () => {
    const page = await call(baseUrl, 'GET', '/docs');
    if (page.status !== 200 || !page.text.toLowerCase().includes('<html')) throw new Error(`/docs ${unexpected(page)}`);
    const spec = await call(baseUrl, 'GET', '/docs/json');
    if (spec.status !== 200 || !spec.body?.openapi) throw new Error(`/docs/json ${unexpected(spec)}`);
    if (!spec.body.paths?.['/api/orders']) throw new Error('/docs/json does not list /api/orders');
    return `OpenAPI ${spec.body.openapi}, ${Object.keys(spec.body.paths).length} paths`;
  });

  await check('No token gives 401 in the error format', async () => {
    const reply = await call(baseUrl, 'GET', '/api/auth/me');
    const error = reply.body?.error;
    if (reply.status !== 401 || error?.code !== 'UNAUTHORIZED' || !error.request_id) throw new Error(unexpected(reply));
    return `401 UNAUTHORIZED, request_id ${error.request_id}`;
  });

  await check('README customer login works', async () => {
    const reply = await call(baseUrl, 'POST', '/api/auth/login', { body: TEST_CUSTOMER });
    if (reply.status === 401) {
      throw new Error('test logins missing: the seed has not run (npm run db:seed, or check the Render build log)');
    }
    if (reply.status !== 200 || typeof reply.body?.token !== 'string') throw new Error(unexpected(reply));
    return `token for ${reply.body.user?.email ?? TEST_CUSTOMER.email}`;
  });

  await check('Forged payment webhook is rejected', async () => {
    const body = JSON.stringify({
      id: `evt_smoke_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: randomUUID(), amount: 100 },
    });
    // A well-formed header with a current time and a made-up HMAC: only the secret is wrong.
    const t = Math.floor(Date.now() / 1000);
    const reply = await call(baseUrl, 'POST', '/api/payments/webhook', {
      headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${'0'.repeat(64)}` },
      body,
    });
    if (reply.status !== 400 || reply.body?.error?.code !== 'INVALID_SIGNATURE') throw new Error(unexpected(reply));
    return '400 INVALID_SIGNATURE';
  });

  let customerToken: string | undefined;
  let restaurantId: string | undefined;
  let rider: { id: string; token: string } | undefined;
  await check('POST /api/eval/actors', async () => {
    const reply = await call(baseUrl, 'POST', '/api/eval/actors', {
      headers: evalKey ? { 'x-eval-key': evalKey } : {},
      body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 },
    });
    if (reply.status === 404) throw new Error('404: the eval endpoint is off. Set EVAL_ENABLED=true on the server');
    if (reply.status === 401) throw new Error('401: EVAL_KEY in your .env is not the one the server has');
    const { riders, restaurants, customers } = reply.body ?? {};
    if (reply.status !== 200 || !riders?.[0]?.token || !restaurants?.[0]?.id || !customers?.[0]?.token) {
      throw new Error(unexpected(reply));
    }
    customerToken = customers[0].token;
    restaurantId = restaurants[0].id;
    rider = riders[0];
    return `rider ${riders[0].id} (capacity ${riders[0].capacity}), restaurant ${restaurantId}`;
  });

  // Proves Redis works on the server: a ping is a Redis write and nothing else.
  const locationCheck = 'POST /api/riders/:id/location';
  if (!rider) {
    skip(locationCheck, 'no rider token from /api/eval/actors');
  } else {
    const { id, token } = rider;
    await check(locationCheck, async () => {
      const reply = await call(baseUrl, 'POST', `/api/riders/${id}/location`, {
        headers: { authorization: `Bearer ${token}` },
        body: { lat: 12.97, lng: 77.59 },
      });
      if (reply.status === 503) throw new Error('503: the server cannot reach Redis. Check REDIS_URL');
      if (reply.status !== 202) throw new Error(unexpected(reply));
      return '202, stored in Redis';
    });
  }

  let orderId: string | undefined;
  const orderCheck = 'POST /api/orders twice with one Idempotency-Key';
  if (!customerToken || !restaurantId) {
    skip(orderCheck, 'no customer token from /api/eval/actors');
  } else {
    await check(orderCheck, async () => {
      const request = {
        headers: { authorization: `Bearer ${customerToken}`, 'idempotency-key': randomUUID() },
        body: { restaurant_id: restaurantId, items: [{ name: 'Smoke Dosa', qty: 2, price: 120.5 }] },
      };
      const first = await call(baseUrl, 'POST', '/api/orders', request);
      if (first.status !== 201 || first.body?.status !== 'PLACED' || typeof first.body?.total !== 'number') {
        throw new Error(`first ${unexpected(first)}`);
      }
      const second = await call(baseUrl, 'POST', '/api/orders', request);
      if (second.status !== 201 || second.body?.id !== first.body.id) {
        throw new Error(`retry did not return the same order: ${unexpected(second)}`);
      }
      orderId = first.body.id;
      return `order ${orderId}, total ${first.body.total}, retry gave the same id`;
    });
  }

  const readCheck = 'GET /api/orders/:id';
  if (!orderId) {
    skip(readCheck, 'no order was created');
  } else {
    await check(readCheck, async () => {
      const reply = await call(baseUrl, 'GET', `/api/orders/${orderId}`, {
        headers: { authorization: `Bearer ${customerToken}` },
      });
      if (reply.status !== 200 || reply.body?.id !== orderId || reply.body?.status !== 'PLACED') {
        throw new Error(unexpected(reply));
      }
      return `status ${reply.body.status}`;
    });
  }

  return results;
}

// A mock payment provider: signs a webhook event for an order and sends it, the way the
// real provider (and the graders) would.
//
//   npm run pay -- <order_id> <amount_rupees> [--event-id evt_x] [--url http://localhost:3000] [--type payment.succeeded]
//
// The secret is PAYMENT_WEBHOOK_SECRET from .env (read through config.ts). To pay on the
// live site, .env must hold the deployment's secret. Send the same --event-id again to
// replay an event: the server answers duplicate: true and changes nothing.
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { config } from '../src/config.js';
import { signPayload } from '../src/modules/payments/signature.js';

const usage =
  'Usage: npm run pay -- <order_id> <amount_rupees> [--event-id evt_x] [--url http://localhost:3000] [--type payment.succeeded]';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'event-id': { type: 'string' },
    url: { type: 'string', default: 'http://localhost:3000' },
    type: { type: 'string', default: 'payment.succeeded' },
  },
});

const [orderId, amountText] = positionals;
const amount = Number(amountText);
if (!orderId || amountText === undefined || !Number.isFinite(amount)) {
  console.error(usage);
  process.exit(1);
}

const event = {
  id: values['event-id'] ?? `evt_${randomUUID().replaceAll('-', '')}`,
  type: values.type,
  data: { order_id: orderId, amount },
};

// Sign the exact string we send: the server checks these bytes, not the parsed JSON.
const body = JSON.stringify(event);
const t = Math.floor(Date.now() / 1000);
const url = new URL('/api/payments/webhook', values.url);

console.log(`POST ${url}`);
console.log(`event id: ${event.id}  (add --event-id ${event.id} to send it again)`);

const response = await fetch(url, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-signature': signPayload(config.PAYMENT_WEBHOOK_SECRET, body, t),
  },
  body,
});

console.log(`status: ${response.status}`);
console.log(await response.text());
process.exit(response.ok ? 0 : 1);

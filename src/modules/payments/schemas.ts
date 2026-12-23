// Shapes for POST /api/payments/webhook. The body schema is checked by the handler itself,
// after the signature check; the route's schemas below are only used by /docs.
import { z } from 'zod';
import { orderStatus } from '../../db/schema.js';

// The brief's body: {"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}.
// Unknown fields are ignored. `amount` is in rupees, like the `total` we return (BRIEF.md, U3).
export const webhookBodySchema = z
  .object({
    id: z.string().min(1).max(200).meta({ description: "The provider's event id. Each id is processed once." }),
    type: z.string().min(1).max(100),
    data: z.object({
      order_id: z.uuid(),
      amount: z.number().min(0).meta({ description: 'Rupees. Must equal the order total.' }),
    }),
  })
  .meta({
    examples: [
      {
        id: 'evt_7f3a9c1e2b4d',
        type: 'payment.succeeded',
        data: { order_id: '5d6e7f80-1a2b-4c3d-8e9f-0a1b2c3d4e5f', amount: 281 },
      },
    ],
  });

export type WebhookBody = z.infer<typeof webhookBodySchema>;

export const signatureHeadersSchema = z
  .object({
    'x-signature': z.string().meta({
      description:
        'Required. t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>. ' +
        'The timestamp must be within 300 s of the server clock.',
      examples: ['t=1766484900,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd'],
    }),
  })
  .loose();

export const WEBHOOK_RESULTS = [
  'ORDER_ACCEPTED', // paid in full: the order moved PLACED -> ACCEPTED
  'AMOUNT_MISMATCH', // recorded; the order is not accepted
  'ORDER_NOT_FOUND', // recorded; no order with that id
  'ORDER_NOT_PLACED', // recorded; the order was already past PLACED, nothing changed
  'ORDER_CANCELLED_REFUND_PENDING', // paid for a cancelled order: marked for refund
  'IGNORED_TYPE', // recorded; not a payment.succeeded event
] as const;

export type WebhookResult = (typeof WEBHOOK_RESULTS)[number];

export const webhookResponseSchema = z
  .object({
    received: z.literal(true),
    // true: this event id was processed before; nothing was changed this time.
    duplicate: z.boolean(),
    result: z.enum(WEBHOOK_RESULTS).nullable(),
    order_status: z.enum(orderStatus.enumValues).nullable(),
  })
  .meta({
    examples: [
      { received: true, duplicate: false, result: 'ORDER_ACCEPTED', order_status: 'ACCEPTED' },
      { received: true, duplicate: true, result: null, order_status: null },
    ],
  });

export type WebhookResponse = z.infer<typeof webhookResponseSchema>;

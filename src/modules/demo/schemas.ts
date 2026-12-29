// Request and response shapes for /api/demo.
import { z } from 'zod';
import { webhookResponseSchema } from '../payments/schemas.js';
import { pointSchema } from '../orders/schemas.js';

export const demoPayBodySchema = z
  .object({ order_id: z.uuid() })
  .meta({ examples: [{ order_id: '5d6e7f80-1a2b-4c3d-8e9f-0a1b2c3d4e5f' }] });

export const demoPayResponseSchema = webhookResponseSchema
  // Always true: no money moved.
  .extend({ demo: z.literal(true) })
  .meta({
    examples: [
      { demo: true, received: true, duplicate: false, result: 'ORDER_ACCEPTED', order_status: 'ACCEPTED' },
      { demo: true, received: true, duplicate: true, result: null, order_status: null },
    ],
  });

const actor = z.object({ id: z.uuid(), token: z.string() });

export const demoSessionResponseSchema = z
  .object({
    session_id: z.uuid(),
    expires_at: z.string().meta({ description: 'The three tokens stop working then' }),
    customer: actor,
    restaurant: actor.extend({ name: z.string(), location: pointSchema }),
    rider: actor.extend({ location: pointSchema }),
    drop: pointSchema.meta({ description: 'Where to deliver: send it as `drop` when placing the order' }),
  })
  .meta({
    examples: [
      {
        session_id: 'c1d2e3f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
        expires_at: '2026-12-29T10:45:00.000Z',
        customer: { id: '3b4c2e9a-1f2d-4c5b-9a7e-2d1f0c3b4a5e', token: 'eyJhbGciOi...' },
        restaurant: {
          id: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
          token: 'eyJhbGciOi...',
          name: 'Demo Kitchen',
          location: { lat: 12.9756, lng: 77.6066 },
        },
        rider: { id: '8e7d6c5b-4a3f-4e2d-9c1b-0a9f8e7d6c5b', token: 'eyJhbGciOi...', location: { lat: 12.981, lng: 77.602 } },
        drop: { lat: 12.965, lng: 77.615 },
      },
    ],
  });

/** The 429 of POST /api/demo/session: a demo limit, or the normal limit per minute (RATE_LIMITED). */
export const demoLimitResponseSchema = z
  .object({
    error: z.object({
      code: z.enum(['DEMO_LIMIT_REACHED', 'RATE_LIMITED']),
      message: z.string(),
      details: z.object({
        limit: z.enum(['ip_hour', 'server_day']).optional(),
        retry_after: z.number().int().meta({ description: 'Seconds to wait' }),
      }),
      request_id: z.string(),
    }),
  })
  .meta({
    description: 'DEMO_LIMIT_REACHED: no new demo for now, so show the recorded one. `details.limit` says which limit.',
    examples: [
      {
        error: {
          code: 'DEMO_LIMIT_REACHED',
          message: 'All demos for today are used, please try again later',
          details: { limit: 'server_day', retry_after: 5400 },
          request_id: '4f1c2a9e-6d0b-4c1e-9a57-0c8f5b3e7d21',
        },
      },
    ],
  });

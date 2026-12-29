// Response shapes for a rider's offers. GET /api/riders/:id/offers is exactly as the brief gives it,
// unless the caller asks for more with ?details=true.
import { z } from 'zod';
import { orderResponseSchema, pointSchema } from '../orders/schemas.js';

// Only the exact text "true": z.coerce.boolean() would read "false" as true.
export const offersQuerySchema = z.object({
  details: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true')
    .meta({ description: 'true adds the time left, the restaurant and both stops to each offer' }),
});

export const offersResponseSchema = z
  .object({
    offers: z.array(
      z.object({
        offer_id: z.uuid(),
        order_id: z.uuid(),
        // The rest only with ?details=true.
        expires_at: z.string().optional(),
        expires_in_ms: z
          .number()
          .int()
          .optional()
          .meta({ description: "Time left by the database's clock. Count down from this, not from expires_at: the device's clock may be wrong." }),
        restaurant_name: z.string().optional(),
        pickup: pointSchema.optional(),
        drop: pointSchema.optional(),
      }),
    ),
  })
  .meta({
    examples: [
      {
        offers: [
          { offer_id: '6f1c2a5e-8d3b-4f7a-9c2e-1b4d5e6f7a8b', order_id: '0b9d8c7e-6f5a-4b3c-8d2e-1f0a9b8c7d6e' },
        ],
      },
    ],
  });

// Accept and decline answers. The brief gives no body for these, so this is our default
// (ARCHITECTURE.md, "Preventing double assignment").
export const acceptResponseSchema = z
  .object({
    offer_id: z.uuid(),
    order_id: z.uuid(),
    status: z.literal('ACCEPTED'),
    order: orderResponseSchema,
  })
  .meta({
    examples: [
      {
        offer_id: '6f1c2a5e-8d3b-4f7a-9c2e-1b4d5e6f7a8b',
        order_id: '0b9d8c7e-6f5a-4b3c-8d2e-1f0a9b8c7d6e',
        status: 'ACCEPTED',
        order: {
          id: '0b9d8c7e-6f5a-4b3c-8d2e-1f0a9b8c7d6e',
          status: 'READY',
          total: 120,
          items: [{ name: 'Masala Dosa', qty: 1, price: 120 }],
          customer_id: '3b4c2e9a-1f2d-4c5b-9a7e-2d1f0c3b4a5e',
          restaurant_id: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
          rider_id: '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b',
          batch_id: null,
          payment_status: 'PAID',
          drop: { lat: 12.975, lng: 77.6 },
          created_at: '2026-12-24T10:15:00.000Z',
        },
      },
    ],
  });

export const declineResponseSchema = z
  .object({
    offer_id: z.uuid(),
    order_id: z.uuid(),
    status: z.literal('DECLINED'),
  })
  .meta({
    examples: [
      {
        offer_id: '6f1c2a5e-8d3b-4f7a-9c2e-1b4d5e6f7a8b',
        order_id: '0b9d8c7e-6f5a-4b3c-8d2e-1f0a9b8c7d6e',
        status: 'DECLINED',
      },
    ],
  });

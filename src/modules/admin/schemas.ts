// Shapes for GET /api/admin/delays.
import { z } from 'zod';
import { orderStatus } from '../../db/schema.js';
import { DELAY_REASONS } from '../support/delay.js';

const LATE_REASONS = DELAY_REASONS.filter((reason) => reason !== 'NOT_LATE');

export const delaysQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50).meta({ description: 'How many orders to list' }),
});

export const delaysResponseSchema = z
  .object({
    checked: z.number().int().meta({ description: 'Open orders looked at: created in the last 24 hours, the newest 1,000 at most' }),
    late: z.number().int().meta({ description: 'How many of them are late, also when the list below is shorter' }),
    by_reason: z.record(z.enum(LATE_REASONS), z.number().int()),
    orders: z.array(
      z.object({
        order_id: z.uuid(),
        status: z.enum(orderStatus.enumValues),
        delay_reason: z.enum(LATE_REASONS),
        waiting_minutes: z.number().int().meta({ description: 'Minutes in the current stage' }),
        restaurant_id: z.uuid(),
        rider_id: z.uuid().nullable(),
      }),
    ),
  })
  .meta({
    examples: [
      {
        checked: 42,
        late: 1,
        by_reason: { PAYMENT_PENDING: 0, RESTAURANT_PREP_SLOW: 1, NO_RIDER_AVAILABLE: 0, OFFERS_TIMING_OUT: 0, RIDER_FAR_AWAY: 0, RIDER_STALLED: 0 },
        orders: [
          {
            order_id: '5d6e7f80-1a2b-4c3d-8e9f-0a1b2c3d4e5f',
            status: 'ACCEPTED',
            delay_reason: 'RESTAURANT_PREP_SLOW',
            waiting_minutes: 27,
            restaurant_id: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
            rider_id: null,
          },
        ],
      },
    ],
  });
export type DelaysResponse = z.infer<typeof delaysResponseSchema>;

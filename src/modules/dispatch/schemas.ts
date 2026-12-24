// Response shape for GET /api/riders/:id/offers, exactly as the brief gives it.
import { z } from 'zod';

export const offersResponseSchema = z
  .object({
    offers: z.array(z.object({ offer_id: z.uuid(), order_id: z.uuid() })),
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

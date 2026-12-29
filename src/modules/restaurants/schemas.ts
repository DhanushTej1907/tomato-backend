// Shapes for GET /api/restaurants.
import { z } from 'zod';

export const restaurantsResponseSchema = z
  .object({
    restaurants: z.array(
      z.object({
        id: z.uuid(),
        name: z.string(),
        lat: z.number(),
        lng: z.number(),
        avg_prep_min: z.number().int().meta({ description: 'Minutes this restaurant normally needs to cook' }),
      }),
    ),
  })
  .meta({
    examples: [
      {
        restaurants: [
          { id: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', name: 'Test Kitchen', lat: 12.9756, lng: 77.6066, avg_prep_min: 15 },
        ],
      },
    ],
  });
export type RestaurantsResponse = z.infer<typeof restaurantsResponseSchema>;

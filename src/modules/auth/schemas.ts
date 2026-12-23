import { z } from 'zod';

export const roleSchema = z.enum(['customer', 'restaurant', 'rider', 'admin']);

export const loginBodySchema = z
  .object({
    email: z.string().trim().min(1).max(254),
    password: z.string().min(1).max(200),
  })
  .meta({ examples: [{ email: 'rider@tomato.test', password: 'tomato-demo-123' }] });

/** Who the token belongs to. Same fields in the login answer and in GET /api/auth/me. */
export const identitySchema = z.object({
  id: z.uuid(),
  role: roleSchema,
  rider_id: z.uuid().nullable(),
  restaurant_id: z.uuid().nullable(),
  read_only: z.boolean(),
});

export const loginResponseSchema = z
  .object({
    token: z.string(),
    token_type: z.literal('Bearer'),
    user: identitySchema.extend({ name: z.string() }),
  })
  .meta({
    examples: [
      {
        token: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
        token_type: 'Bearer',
        user: {
          id: '3b4c2e9a-1f2d-4c5b-9a7e-2d1f0c3b4a5e',
          role: 'rider',
          name: 'Test Rider',
          rider_id: '8e7d6c5b-4a3f-4e2d-9c1b-0a9f8e7d6c5b',
          restaurant_id: null,
          read_only: false,
        },
      },
    ],
  });

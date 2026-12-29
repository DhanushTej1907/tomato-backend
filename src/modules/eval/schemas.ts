// POST /api/eval/actors, with exactly the field names the brief gives (docs/BRIEF.md,
// "Test hooks"). Automated tests depend on these names, so do not rename them.
import { z } from 'zod';
import { latitudeSchema, longitudeSchema } from '../riders/schemas.js';

// Caps per call, so one request cannot fill the database. A full load test needs about
// 100 riders and a few restaurants and customers.
export const EVAL_MAX = { riders: 500, restaurants: 200, customers: 500 } as const;

// Central Bengaluru, used when the caller sends no "near".
export const DEFAULT_NEAR = { lat: 12.9716, lng: 77.5946 };

const count = (max: number) => z.number().int().min(0).max(max).default(0);

export const createActorsBodySchema = z
  .object({
    riders: count(EVAL_MAX.riders),
    restaurants: count(EVAL_MAX.restaurants),
    customers: count(EVAL_MAX.customers),
    // Riders are stored in Redis GEO, so near uses its latitude limit (±85.05°).
    near: z.object({ lat: latitudeSchema, lng: longitudeSchema }).default(DEFAULT_NEAR),
    rider_capacity: z.number().int().min(1).max(10).default(2),
  })
  .meta({
    examples: [
      { riders: 3, restaurants: 1, customers: 2, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
    ],
  });

export const createActorsHeadersSchema = z
  .object({ 'x-eval-key': z.string().optional().meta({ description: "The server's EVAL_KEY, if it has one" }) })
  .loose();

export type CreateActorsInput = z.infer<typeof createActorsBodySchema>;

const actor = z.object({ id: z.uuid(), token: z.string() });

export const createActorsResponseSchema = z
  .object({
    riders: z.array(actor.extend({ capacity: z.number().int() })),
    restaurants: z.array(actor),
    customers: z.array(actor),
  })
  .meta({
    examples: [
      {
        riders: [{ id: '8e7d6c5b-4a3f-4e2d-9c1b-0a9f8e7d6c5b', token: 'eyJhbGciOi...', capacity: 2 }],
        restaurants: [{ id: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', token: 'eyJhbGciOi...' }],
        customers: [{ id: '3b4c2e9a-1f2d-4c5b-9a7e-2d1f0c3b4a5e', token: 'eyJhbGciOi...' }],
      },
    ],
  });

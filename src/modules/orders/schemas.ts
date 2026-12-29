// Request and response shapes for /api/orders.
//
// The brief gives no request body (docs/BRIEF.md, note U1), so the body is lenient:
// only the restaurant is required, and every other field has a default. But a field that
// IS sent must be valid: an empty items list or qty 0 is a 400, not silently replaced.
import { z } from 'zod';
import { orderStatus } from '../../db/schema.js';
import { etaSchema, riderLiveSchema } from '../tracking/schemas.js';

// Defaults used when the client leaves a field out. Prices are in rupees, like `total`.
export const DEFAULT_ITEM = { name: 'Item', qty: 1, price: 100 } as const;
// With no drop point, the order goes to a random point this close to the restaurant.
export const DEFAULT_DROP_KM = 3;

// Limits keep the largest possible total (30 items x 20 x Rs 10,000 = 600,000,000 paise)
// far below the integer column's limit of about 2,147,000,000.
const itemSchema = z.object({
  name: z.string().trim().min(1).max(100).default(DEFAULT_ITEM.name),
  qty: z.number().int().min(1).max(20).default(DEFAULT_ITEM.qty),
  // Rupees, may have paise (120.5). Converted to integer paise in the service.
  price: z.number().min(0).max(10_000).default(DEFAULT_ITEM.price),
});

export const pointSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export const createOrderBodySchema = z
  .object({
    restaurant_id: z.uuid().optional(),
    // Same field in camelCase, in case a client sends that. restaurant_id wins if both are sent.
    restaurantId: z.uuid().optional(),
    items: z
      .array(itemSchema)
      .min(1)
      .max(30)
      .default(() => [{ ...DEFAULT_ITEM }]),
    drop: pointSchema.optional(),
  })
  .refine((body) => body.restaurant_id !== undefined || body.restaurantId !== undefined, {
    message: 'restaurant_id is required',
    path: ['restaurant_id'],
  })
  .meta({
    description:
      'Only restaurant_id (or restaurantId) is required. Defaults: items = one "Item" at Rs 100; ' +
      'qty = 1; price = 100 (rupees); drop = a random point within 3 km of the restaurant. ' +
      'Unknown fields, including any "total", are ignored: the server computes the total.',
    examples: [
      {
        restaurant_id: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
        items: [
          { name: 'Masala Dosa', qty: 2, price: 120.5 },
          { name: 'Filter Coffee', qty: 1, price: 40 },
        ],
        drop: { lat: 12.975, lng: 77.6 },
      },
    ],
  });

export type CreateOrderBody = z.infer<typeof createOrderBodySchema>;

// Fastify gives header names in lower case. loose() keeps the other headers on
// request.headers instead of stripping them.
export const createOrderHeadersSchema = z
  .object({
    'idempotency-key': z
      .string()
      .trim()
      .min(1)
      .max(200)
      .meta({
        description:
          'Required. Any unique string per order, e.g. a UUID. Sending the same key and body again returns the same order.',
        examples: ['7f3a9c1e-2b4d-4e8f-9a6b-1c2d3e4f5a6b'],
      }),
  })
  .loose();

export const orderIdParamsSchema = z.object({ id: z.uuid() });

// The body the brief implies (docs/BRIEF.md, note U1). Unknown fields are ignored.
export const changeStatusBodySchema = z
  .object({
    status: z.enum(orderStatus.enumValues).meta({ description: 'The status to move the order to.' }),
  })
  .meta({ examples: [{ status: 'READY' }] });

export const orderResponseSchema = z
  .object({
    id: z.uuid(),
    status: z.enum(orderStatus.enumValues),
    // Rupees. Stored as integer paise; 340.5 here is 34050 in the database.
    total: z.number(),
    items: z.array(z.object({ name: z.string(), qty: z.number().int(), price: z.number() })),
    customer_id: z.uuid(),
    restaurant_id: z.uuid(),
    rider_id: z.uuid().nullable(),
    // The same on both orders of a batch (one rider, one route); null for a single order.
    batch_id: z.uuid().nullable(),
    payment_status: z.enum(['PENDING', 'PAID', 'REFUND_PENDING']),
    drop: pointSchema,
    created_at: z.string(),
  })
  .meta({
    examples: [
      {
        id: '5d6e7f80-1a2b-4c3d-8e9f-0a1b2c3d4e5f',
        status: 'PLACED',
        total: 281,
        items: [
          { name: 'Masala Dosa', qty: 2, price: 120.5 },
          { name: 'Filter Coffee', qty: 1, price: 40 },
        ],
        customer_id: '3b4c2e9a-1f2d-4c5b-9a7e-2d1f0c3b4a5e',
        restaurant_id: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
        rider_id: null,
        batch_id: null,
        payment_status: 'PENDING',
        drop: { lat: 12.975, lng: 77.6 },
        created_at: '2026-12-23T10:15:00.000Z',
      },
    ],
  });

export type OrderResponse = z.infer<typeof orderResponseSchema>;

// GET /api/orders. The query is all text: "READY,PICKED_UP" and "50".
export const listOrdersQuerySchema = z.object({
  status: z
    .string()
    .transform((text) => text.split(',').map((part) => part.trim()))
    .pipe(z.array(z.enum(orderStatus.enumValues)))
    .optional()
    .meta({ description: 'Only these statuses, separated by commas, e.g. READY,PICKED_UP. Left out: all.' }),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0).meta({ description: 'How many orders to skip: 50 gives the second page of 50' }),
});
export type ListOrdersQuery = z.infer<typeof listOrdersQuerySchema>;

const listedOrderSchema = orderResponseSchema.extend({
  restaurant_name: z.string(),
  // Where the rider collects the order.
  pickup: pointSchema,
});

export const listOrdersResponseSchema = z.object({ orders: z.array(listedOrderSchema) }).meta({
  examples: [
    {
      orders: [
        {
          id: '5d6e7f80-1a2b-4c3d-8e9f-0a1b2c3d4e5f',
          status: 'ACCEPTED',
          total: 281,
          items: [{ name: 'Masala Dosa', qty: 2, price: 120.5 }, { name: 'Filter Coffee', qty: 1, price: 40 }],
          customer_id: '3b4c2e9a-1f2d-4c5b-9a7e-2d1f0c3b4a5e',
          restaurant_id: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
          rider_id: null,
          batch_id: null,
          payment_status: 'PAID',
          drop: { lat: 12.975, lng: 77.6 },
          created_at: '2026-12-29T10:15:00.000Z',
          restaurant_name: 'Test Kitchen',
          pickup: { lat: 12.9756, lng: 77.6066 },
        },
      ],
    },
  ],
});
export type ListOrdersResponse = z.infer<typeof listOrdersResponseSchema>;

// GET /api/orders/:id only: the order plus its live part. rider_id stays on a delivered
// order as history; `rider` is the live view and is null once the rider no longer carries it.
export const orderDetailsResponseSchema = orderResponseSchema
  .extend({
    // The restaurant's position: where the rider collects the order.
    pickup: pointSchema,
    rider: riderLiveSchema.nullable(),
    eta: etaSchema.nullable(),
  })
  .meta({
    examples: [
      {
        id: '5d6e7f80-1a2b-4c3d-8e9f-0a1b2c3d4e5f',
        status: 'PICKED_UP',
        total: 281,
        items: [{ name: 'Masala Dosa', qty: 2, price: 120.5 }, { name: 'Filter Coffee', qty: 1, price: 40 }],
        customer_id: '3b4c2e9a-1f2d-4c5b-9a7e-2d1f0c3b4a5e',
        restaurant_id: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
        rider_id: '9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
        batch_id: null,
        payment_status: 'PAID',
        drop: { lat: 12.975, lng: 77.6 },
        created_at: '2026-12-23T10:15:00.000Z',
        pickup: { lat: 12.9716, lng: 77.5946 },
        rider: {
          id: '9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
          location: { lat: 12.9731, lng: 77.5969, updated_at: '2026-12-23T10:41:05.000Z', stale: false },
          location_status: 'LIVE',
        },
        eta: { minutes: 2, stale: false },
      },
    ],
  });

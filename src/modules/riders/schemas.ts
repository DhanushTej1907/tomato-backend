// Request and response shapes for /api/riders. The brief gives no body for the location
// ping (docs/BRIEF.md, U1), so lat/lng are our names, with latitude/longitude accepted too.
import { z } from 'zod';
import type { Point } from '../../lib/geo.js';

// Redis GEO stores points on a Web Mercator grid, which cannot hold latitudes beyond
// ±85.05112878 (GEOADD answers with an error). Checking the same limit here turns such a
// point into a 400 instead of an error from Redis. No city is that far north or south.
export const MAX_GEO_LATITUDE = 85.05112878;

export const latitudeSchema = z.number().min(-MAX_GEO_LATITUDE).max(MAX_GEO_LATITUDE);
export const longitudeSchema = z.number().min(-180).max(180);

export const riderIdParamsSchema = z.object({ id: z.uuid() });

// /api/riders/:id/offers/:offerId/accept and /decline
export const offerParamsSchema = z.object({ id: z.uuid(), offerId: z.uuid() });

export const locationBodySchema = z
  .object({
    lat: latitudeSchema.optional(),
    lng: longitudeSchema.optional(),
    // The same fields under longer names, in case a client sends those. lat and lng win if
    // both are sent.
    latitude: latitudeSchema.optional(),
    longitude: longitudeSchema.optional(),
  })
  .refine((body) => body.lat !== undefined || body.latitude !== undefined, {
    message: 'lat is required',
    path: ['lat'],
  })
  .refine((body) => body.lng !== undefined || body.longitude !== undefined, {
    message: 'lng is required',
    path: ['lng'],
  })
  .meta({
    description:
      'The rider\'s current position in degrees. latitude/longitude are accepted as aliases of lat/lng. ' +
      `lat must be within ±${MAX_GEO_LATITUDE} (the Redis GEO limit). Unknown fields are ignored.`,
    examples: [{ lat: 12.9716, lng: 77.5946 }],
  });

export type LocationBody = z.infer<typeof locationBodySchema>;

/** The position a body describes: lat/lng, or the aliases. The refines above guarantee one name of each pair is present. */
export function pointFromBody(body: LocationBody): Point {
  return { lat: body.lat ?? body.latitude!, lng: body.lng ?? body.longitude! };
}

export const locationAcceptedSchema = z
  .object({ received: z.literal(true) })
  .meta({ examples: [{ received: true }] });

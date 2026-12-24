// Shapes of the live part of an order: the assigned rider's position and the ETA. Used by
// the tracking stream's events and by GET /api/orders/:id.
import { z } from 'zod';

export const LOCATION_STATUSES = ['LIVE', 'STALE', 'UNKNOWN', 'UNAVAILABLE'] as const;
export type LocationStatus = (typeof LOCATION_STATUSES)[number];

export const riderLiveSchema = z
  .object({
    id: z.uuid(),
    location: z
      .object({
        lat: z.number(),
        lng: z.number(),
        // When the rider sent this position; null only for a half-written ping.
        updated_at: z.string().nullable(),
        // true when the last ping is 60 s old or more: the rider may have moved since.
        stale: z.boolean(),
      })
      .nullable(),
    location_status: z.enum(LOCATION_STATUSES).meta({
      description:
        'LIVE: pinged in the last 60 s. STALE: last known position, over 60 s old. ' +
        'UNKNOWN: no position stored. UNAVAILABLE: the location store cannot be reached right now.',
    }),
  })
  .meta({ description: 'The assigned rider, only while they carry this order (null before assignment and after delivery or cancellation).' });

export const etaSchema = z
  .object({
    minutes: z.number().int().min(1),
    stale: z.boolean().meta({ description: "true when computed from the rider's stale last known position" }),
  })
  .meta({ description: 'Minutes until delivery. null without an assigned rider or a known position.' });

export type RiderLive = z.infer<typeof riderLiveSchema>;
export type EtaView = z.infer<typeof etaSchema>;

export const trackQuerySchema = z.object({
  token: z
    .string()
    .optional()
    .meta({ description: 'The JWT, for browsers: EventSource cannot set an Authorization header. Only this route accepts it.' }),
});

/** The event format, shown in /docs (the route's description) and in README.md. */
export const TRACK_EVENTS_MARKDOWN = [
  'Server-Sent Events (`text/event-stream`). Each event is `event: <name>` plus `data: <JSON>`. ' +
    'The stream starts with `retry: 3000`, so a browser reconnects after 3 s and gets a fresh snapshot.',
  '',
  '| event | data |',
  '|---|---|',
  '| `snapshot` | `{order_id, status, rider, eta, at}`: always first |',
  '| `status` | `{order_id, status, at}` |',
  '| `location` | `{order_id, rider}`: the rider appeared, moved, went stale or became unavailable |',
  '| `eta` | `{order_id, eta}`: only when the minutes or the stale flag change |',
  '| `heartbeat` | `{at}`: every 15 s |',
  '',
  '`rider` is null before a rider is assigned and after DELIVERED or CANCELLED; otherwise ' +
    '`{id, location: {lat, lng, updated_at, stale} | null, location_status}` with location_status ' +
    'LIVE, STALE (last ping over 60 s old), UNKNOWN (no position) or UNAVAILABLE (location store down). ' +
    '`eta` is `{minutes, stale}` or null. On DELIVERED or CANCELLED a final `status` event is sent and the ' +
    'stream closes; opening a finished order sends the snapshot and closes.',
].join('\n');

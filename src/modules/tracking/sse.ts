// Writing Server-Sent Events onto Node's HTTP response. SSE is plain text: each event is
// "event: <name>\ndata: <json>\n\n", written into one response that stays open.
import type { ServerResponse } from 'node:http';
import type { FastifyBaseLogger } from 'fastify';

/** What a tracking stream writes to. The real one is below; tests pass a recorder. */
export interface SseOut {
  send(event: string, data: unknown): void;
  close(): void;
}

// A client that has this much unread data waiting is too slow (a stalled phone, a dead
// network that the OS has not noticed yet). A location event is about 250 bytes, so 64 KB
// is a few hundred unread events. Without a cap, the server would keep buffering for it.
export const MAX_UNSENT_BYTES = 64 * 1024;

// Tells a browser's EventSource to reconnect 3 s after the stream ends or breaks.
const RECONNECT_MS = 3_000;

/**
 * Sends the status line and headers, then the reconnect hint. `existing` are the headers
 * already set on the Fastify reply: after reply.hijack() Fastify sends none of them itself,
 * so they are copied here (x-request-id from app.ts, and CORS headers if a CORS plugin is
 * ever added; such plugins set them in onRequest, before the handler runs).
 */
export function startSse(res: ServerResponse, existing: Record<string, string | number | string[] | undefined>): void {
  for (const [name, value] of Object.entries(existing)) {
    if (value !== undefined) res.setHeader(name, value);
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    // no-transform stops proxies compressing the stream, which would hold events back.
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    // Render's proxy and nginx buffer responses unless told not to; buffered events arrive late.
    'x-accel-buffering': 'no',
  });
  res.write(`retry: ${RECONNECT_MS}\n\n`);
}

/** The real SseOut on a Node response. */
export function sseOut(res: ServerResponse, log: FastifyBaseLogger): SseOut {
  return {
    send(event, data) {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      // writableLength is what has been written but not yet taken by the network.
      if (res.writableLength > MAX_UNSENT_BYTES) {
        log.warn({ unsentBytes: res.writableLength }, 'tracking: client too slow, dropping the stream');
        // destroy() fires 'close', which removes the stream from the hub (routes.ts).
        res.destroy();
      }
    },
    close() {
      if (!res.writableEnded && !res.destroyed) res.end();
    },
  };
}

// Watches a few orders the way a customer's app would, over GET /api/orders/:id/track, and
// checks at the end that each stream told the whole story.
import { openSse, type SseClient, type SseEvent } from '../../test/support/sse.js';
import type { Point } from '../../src/lib/geo.js';
import { sleep } from './api.js';

const OPEN_TIMEOUT_MS = 10_000;
const LIFECYCLE = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];

export interface WatchedOrder {
  orderId: string;
  /** null: the stream could not be opened. */
  client: SseClient | null;
  problem: string | null;
  /** Different positions the server accepted (202) while the rider carried this order. */
  positionsSent: Set<string>;
}

export interface StreamResult {
  orderId: string;
  ok: boolean;
  detail: string;
}

/** Rounded to about a metre, so the same position always gives the same text. */
export const positionKey = (point: Point) => `${point.lat.toFixed(5)},${point.lng.toFixed(5)}`;

export async function watchOrder(baseUrl: string, orderId: string, token: string): Promise<WatchedOrder> {
  const watched: WatchedOrder = { orderId, client: null, problem: null, positionsSent: new Set() };
  try {
    const client = await Promise.race([
      // The token goes in the header, not in ?token=, so it is in no URL.
      openSse(`${baseUrl}/api/orders/${orderId}/track`, { authorization: `Bearer ${token}` }),
      sleep(OPEN_TIMEOUT_MS).then(() => null),
    ]);
    if (client?.response.status === 200) watched.client = client;
    else watched.problem = client ? `could not open: status ${client.response.status}` : 'could not open: timeout';
  } catch (error) {
    const { cause } = error as Error & { cause?: { code?: string } };
    watched.problem = `could not open: ${cause?.code ?? 'network error'}`;
  }
  return watched;
}

/** Pure: judges one stream from its events. `ended`: the server closed it. */
export function checkStream(
  orderId: string,
  events: SseEvent[],
  { ended, delivered, positionsSent }: { ended: boolean; delivered: boolean; positionsSent: number },
): StreamResult {
  const problems: string[] = [];
  const news = events.filter((event) => event.event !== 'heartbeat');
  if (news[0]?.event !== 'snapshot') problems.push('the first event was not a snapshot');

  const statuses = news
    .filter((event) => event.event === 'snapshot' || event.event === 'status')
    .map((event) => event.data.status as string);
  for (let i = 1; i < statuses.length; i++) {
    if (LIFECYCLE.indexOf(statuses[i]!) <= LIFECYCLE.indexOf(statuses[i - 1]!)) {
      problems.push(`the status went from ${statuses[i - 1]} to ${statuses[i]}`);
    }
  }

  const seen = new Set<string>();
  for (const event of news) {
    const location = event.data.rider?.location;
    if (location) seen.add(positionKey(location));
  }
  // At least 2 different positions means the rider was seen moving. A very short trip may
  // hold fewer pings, so we never ask for more than were really sent.
  const needed = Math.min(2, positionsSent);
  if (seen.size < needed) problems.push(`only ${seen.size} different locations, ${positionsSent} were sent`);

  if (delivered) {
    if (statuses.at(-1) !== 'DELIVERED') problems.push(`the last status was ${statuses.at(-1)}, not DELIVERED`);
    if (!ended) problems.push('the server did not close the stream after DELIVERED');
  } else if (ended) {
    problems.push('the stream closed before the order was finished');
  }

  const facts = `${statuses.join(' > ')}; ${seen.size} locations`;
  const unfinished = delivered ? '' : ' (order not delivered in time, so the final status was not checked)';
  return {
    orderId,
    ok: problems.length === 0,
    detail: problems.length === 0 ? facts + unfinished : `${problems.join('; ')} [${facts}]`,
  };
}

/** Checks every stream, then hangs up. Waits up to 3 s for the last events of delivered orders. */
export async function finishStreams(
  watchedOrders: WatchedOrder[],
  isDelivered: (orderId: string) => boolean,
): Promise<StreamResult[]> {
  return Promise.all(
    watchedOrders.map(async ({ orderId, client, problem, positionsSent }) => {
      if (!client) return { orderId, ok: false, detail: problem ?? 'could not open' };
      const delivered = isDelivered(orderId);
      if (delivered) await client.waitForEnd(3_000).catch(() => {});
      const result = checkStream(orderId, client.events, {
        ended: client.ended(),
        delivered,
        positionsSent: positionsSent.size,
      });
      client.close();
      return result;
    }),
  );
}

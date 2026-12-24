// A small Server-Sent Events client for tests: opens a real HTTP connection with fetch and
// collects the events as they arrive.

export interface SseEvent {
  event: string;
  // The parsed JSON of the event's data line.
  data: any;
}

export interface SseClient {
  response: Response;
  /** Every event received so far, heartbeats included, in order. */
  events: SseEvent[];
  /** True once the server has ended the stream. */
  ended: () => boolean;
  /**
   * Waits for the next event not read before whose name is in `names` (any event other
   * than heartbeat if none are given). Events skipped on the way still count as read.
   */
  next: (names?: string | string[], timeoutMs?: number) => Promise<SseEvent>;
  /** Waits until the server ends the stream. */
  waitForEnd: (timeoutMs?: number) => Promise<void>;
  /** Hangs up, like a browser tab being closed. */
  close: () => void;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Opens the URL. If the answer is not an event stream (an error), nothing is read: use response.json(). */
export async function openSse(url: string, headers: Record<string, string> = {}): Promise<SseClient> {
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  const events: SseEvent[] = [];
  let ended = false;
  let cursor = 0;

  if (response.headers.get('content-type')?.startsWith('text/event-stream') && response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          // Events are separated by a blank line.
          let end: number;
          while ((end = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            let event = '';
            let data = '';
            for (const line of block.split('\n')) {
              if (line.startsWith('event: ')) event = line.slice(7);
              else if (line.startsWith('data: ')) data += line.slice(6);
            }
            // The `retry: 3000` block has no event name.
            if (event) events.push({ event, data: data ? JSON.parse(data) : null });
          }
        }
      } catch {
        // Aborted by close(), or the server destroyed the connection.
      }
      ended = true;
    })();
  } else {
    ended = true;
  }

  return {
    response,
    events,
    ended: () => ended,
    async next(names, timeoutMs = 4_000) {
      const wanted = names === undefined ? null : Array.isArray(names) ? names : [names];
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        while (cursor < events.length) {
          const event = events[cursor++]!;
          if (wanted ? wanted.includes(event.event) : event.event !== 'heartbeat') return event;
        }
        if (ended) throw new Error(`Stream ended before ${wanted?.join('/') ?? 'an event'} arrived`);
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${wanted?.join('/') ?? 'an event'}`);
        await sleep(10);
      }
    },
    async waitForEnd(timeoutMs = 4_000) {
      const deadline = Date.now() + timeoutMs;
      while (!ended) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for the stream to end');
        await sleep(10);
      }
    },
    close: () => controller.abort(),
  };
}

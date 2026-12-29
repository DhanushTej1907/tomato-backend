// The simulator's only way to reach the server: one call() that sends a request and counts
// the reply. Counting here means no error can be missed: every reply of the run is counted
// by endpoint, status and error code.
//
// Nothing here prints or stores a header, a token or a body: only the endpoint's name, the
// status and the error code.
import { setTimeout as delay } from 'node:timers/promises';

const TIMEOUT_MS = 15_000;

export interface Reply {
  /** The HTTP status, or 0 if no reply arrived (connection refused, timeout...). */
  status: number;
  /** The parsed JSON body, or null. */
  body: any;
  /** error.code from the body, or for status 0 what went wrong on the network. */
  code: string | null;
}

export interface CallOptions {
  token?: string;
  headers?: Record<string, string>;
  /** An object is sent as JSON; a string is sent as it is (the webhook signs exact bytes). */
  body?: object | string;
  /** 409 codes that are a normal answer to this call. Anything else that is not 2xx is a real error. */
  expected409?: string[];
  timeoutMs?: number;
}

export interface ReplyCount {
  endpoint: string;
  status: number;
  code: string | null;
  /** 'recovered': the connection was reset, but the one retry got an answer. */
  kind: 'ok' | 'expected' | 'recovered' | 'error';
  count: number;
}

/** One connection reset (ECONNRESET). Every one is kept, so the report can never hide any. */
export interface Reset {
  endpoint: string;
  atMs: number;
  /** 'none': this request may not be repeated, or was already the retry. */
  retry: 'none' | 'answered' | 'failed';
}

export interface Api {
  baseUrl: string;
  /** `endpoint` is the name used in the report, such as "accept". */
  call(endpoint: string, method: string, path: string, options?: CallOptions): Promise<Reply>;
  /**
   * The same, but after a connection reset it tries once more. Only for requests that are safe
   * to repeat: a ping (it overwrites the position with the same one), the offer check and the
   * final read (they change nothing). Never for a create, accept, payment or status change:
   * there a reset is reported as an error.
   */
  callRetryingReset(endpoint: string, method: string, path: string, options?: CallOptions): Promise<Reply>;
  counts(): ReplyCount[];
  resets(): Reset[];
}

export const succeeded = (reply: Reply) => reply.status >= 200 && reply.status < 300;
/** No reply, or a 5xx: the server may or may not have done the work. */
export const outcomeUnknown = (reply: Reply) => reply.status === 0 || reply.status >= 500;

/** Waits, but returns at once when the signal fires (the run is stopping). Never throws. */
export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  try {
    await delay(Math.max(0, ms), undefined, { signal });
  } catch {
    // The signal fired. The caller's loop checks signal.aborted.
  }
}

export function createApi(baseUrl: string): Api {
  const counts = new Map<string, ReplyCount>();
  const resets: Reset[] = [];

  function record(endpoint: string, reply: Reply, expected409: string[] = [], recovered = false): void {
    let kind: ReplyCount['kind'] = 'error';
    if (recovered) kind = 'recovered';
    else if (succeeded(reply)) kind = 'ok';
    else if (reply.status === 409 && reply.code !== null && expected409.includes(reply.code)) kind = 'expected';
    const key = `${endpoint} ${reply.status} ${reply.code} ${kind}`;
    const entry = counts.get(key) ?? { endpoint, status: reply.status, code: reply.code, kind, count: 0 };
    entry.count++;
    counts.set(key, entry);
  }

  async function send(method: string, path: string, options: CallOptions): Promise<Reply> {
    const headers: Record<string, string> = { ...options.headers };
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    try {
      const response = await fetch(new URL(path, baseUrl), {
        method,
        headers,
        body: typeof options.body === 'object' ? JSON.stringify(options.body) : options.body,
        signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
      });
      const text = await response.text();
      let body: any = null;
      try {
        body = JSON.parse(text);
      } catch {
        // Not JSON, for example a proxy's own error page. The status still tells the story.
      }
      const code = response.ok ? null : (body?.error?.code ?? 'NOT_OUR_ERROR_FORMAT');
      return { status: response.status, body, code };
    } catch (error) {
      // fetch throws only when no complete reply arrived. Keep a short name, such as TIMEOUT
      // or ECONNREFUSED.
      const { name, cause } = error as Error & { cause?: { code?: string } };
      return { status: 0, body: null, code: name === 'TimeoutError' ? 'TIMEOUT' : (cause?.code ?? 'NETWORK_ERROR') };
    }
  }

  const wasReset = (reply: Reply) => reply.status === 0 && reply.code === 'ECONNRESET';

  async function call(endpoint: string, method: string, path: string, options: CallOptions = {}): Promise<Reply> {
    const reply = await send(method, path, options);
    if (wasReset(reply)) resets.push({ endpoint, atMs: Date.now(), retry: 'none' });
    record(endpoint, reply, options.expected409);
    return reply;
  }

  return {
    baseUrl,
    call,
    async callRetryingReset(endpoint, method, path, options = {}) {
      const first = await send(method, path, options);
      if (!wasReset(first)) {
        record(endpoint, first, options.expected409);
        return first;
      }
      // Written down before the retry, so it is in the report even if the run is cut off now.
      const reset: Reset = { endpoint, atMs: Date.now(), retry: 'failed' };
      resets.push(reset);
      const second = await call(endpoint, method, path, options);
      if (second.status !== 0) reset.retry = 'answered';
      record(endpoint, first, [], reset.retry === 'answered');
      return second;
    },
    resets: () => resets,
    counts: () => [...counts.values()].sort((a, b) => b.count - a.count),
  };
}

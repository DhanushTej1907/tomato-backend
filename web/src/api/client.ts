// One function for every call to the backend. It turns each failure into an ApiError, so pages
// only have to look at `code`.
import { API_URL } from '../config';

export class ApiError extends Error {
  constructor(
    /** The backend's error code, or NETWORK when no usable answer came. */
    readonly code: string,
    message: string,
    /** Seconds to wait before trying again, when the backend says so. */
    readonly retryAfter: number | null = null,
    readonly limit: string | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST';
  body?: unknown;
  /** Goes into the Authorization header, never into the address: addresses end up in logs. */
  token?: string;
  timeoutMs?: number;
}

export async function request<T>(path: string, { method = 'GET', body, token, timeoutMs = 30_000 }: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;

  let response: Response;
  let data: unknown;
  try {
    response = await fetch(API_URL + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    data = await response.json();
  } catch {
    // Offline, too slow, blocked, or an answer that is not JSON (a sleeping server's error page).
    throw new ApiError('NETWORK', 'The server did not answer');
  }
  if (!response.ok) throw toApiError(data);
  return data as T;
}

/** The backend's shape is {"error": {"code", "message", "details", "request_id"}}. */
function toApiError(data: unknown): ApiError {
  const error = (data as { error?: { code?: string; message?: string; details?: { retry_after?: number; limit?: string } | null } } | null)
    ?.error;
  return new ApiError(
    error?.code ?? 'UNKNOWN',
    error?.message ?? 'Something went wrong',
    error?.details?.retry_after ?? null,
    error?.details?.limit ?? null,
  );
}

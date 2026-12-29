// Who is using the site: someone who logged in, or a demo visitor.
//
// Tokens are kept in sessionStorage: only this tab can see them and they are gone when it
// closes. Any script on the page could read them, so the site loads no scripts from elsewhere.
import { ApiError, request } from './client';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

interface LoginSession {
  kind: 'login';
  role: Role;
  name: string;
  token: string;
}

interface DemoSession {
  kind: 'demo';
  expiresAt: string;
  /** The backend's whole answer: the visitor plays all three people. */
  demo: DemoResponse;
}

export type Session = LoginSession | DemoSession;

interface DemoResponse {
  session_id: string;
  expires_at: string;
  customer: { id: string; token: string };
  restaurant: { id: string; token: string; name: string; location: Point };
  rider: { id: string; token: string; location: Point };
  drop: Point;
}
interface Point {
  lat: number;
  lng: number;
}

const STORAGE_KEY = 'riderflow.session';

export function getSession(): Session | null {
  try {
    const session = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null') as Session | null;
    if (session?.kind === 'demo' && Date.parse(session.expiresAt) <= Date.now()) return null;
    return session;
  } catch {
    return null; // damaged or blocked storage: treat the visitor as logged out
  }
}

export function clearSession(): void {
  sessionStorage.removeItem(STORAGE_KEY);
}

function save(session: Session): void {
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session));
}

/** May this session open that role's page? It only guides the visitor: the backend checks every call. */
export function canOpen(session: Session | null, role: Role): boolean {
  if (!session) return false;
  return session.kind === 'demo' ? role !== 'admin' : session.role === role;
}

export async function login(email: string, password: string): Promise<Role> {
  // Longer than usual: a sleeping free server needs up to a minute to start.
  const { token, user } = await request<{ token: string; user: { role: Role; name: string } }>('/api/auth/login', {
    method: 'POST',
    body: { email, password },
    timeoutMs: 90_000,
  });
  save({ kind: 'login', role: user.role, name: user.name, token });
  return user.role;
}

const WAKE_UP_MS = 90_000;
const WAKE_UP_PAUSE_MS = 2_000;

/** Repeats GET /health until the server answers. Safe to repeat: it creates nothing. */
async function wakeServer(): Promise<void> {
  const deadline = Date.now() + WAKE_UP_MS;
  for (;;) {
    const left = deadline - Date.now();
    try {
      await request('/health', { timeoutMs: Math.max(left, 1) });
      return;
    } catch (error) {
      if (Date.now() + WAKE_UP_PAUSE_MS >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, WAKE_UP_PAUSE_MS));
    }
  }
}

let starting: Promise<void> | null = null;

/** Opens this tab's demo, or creates one. Several buttons pressed at once share one request. */
export function startDemo(): Promise<void> {
  starting ??= createDemo().finally(() => (starting = null));
  return starting;
}

async function createDemo(): Promise<void> {
  if (getSession()?.kind === 'demo') return; // each new demo uses up one of 5 per hour
  await wakeServer();
  // Sent once and never repeated by itself: each call can create another demo.
  const demo = await request<DemoResponse>('/api/demo/session', { method: 'POST' });
  save({ kind: 'demo', expiresAt: demo.expires_at, demo });
}

/** What to tell the visitor when something failed. */
export function messageFor(error: unknown): string {
  const { code, retryAfter, limit } = error instanceof ApiError ? error : new ApiError('UNKNOWN', '');
  const wait = retryAfter === null ? 'later' : `in ${waitText(retryAfter)}`;
  switch (code) {
    case 'INVALID_CREDENTIALS':
      return 'That email or password is not right. Please check both and try again.';
    case 'DEMO_LIMIT_REACHED':
      return limit === 'server_day'
        ? `All of today’s demos have been used. A new one is free ${wait}.`
        : `You have started several demos already. You can start another ${wait}.`;
    case 'RATE_LIMITED':
      return `That was a lot of tries. Please try again ${wait}.`;
    case 'NOT_FOUND':
      return 'The demo is switched off right now. Please come back another time.';
    case 'NETWORK':
      return 'We could not reach our server. Check your connection and try again.';
    default:
      return 'Something went wrong on our side. Please try again.';
  }
}

export function waitText(seconds: number): string {
  const [count, unit] =
    seconds < 60 ? [Math.max(1, seconds), 'second'] : seconds < 5400 ? [Math.ceil(seconds / 60), 'minute'] : [Math.ceil(seconds / 3600), 'hour'];
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

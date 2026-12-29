// Clicks through the real pages with a pretend backend. `answers` says what each address returns.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../src/App';
import { waitText } from '../src/api/session';

type Answer = () => Response | Promise<Response>;
let answers: Record<string, Answer>;
const fetchMock = vi.fn(async (url: string | URL | Request, _options?: RequestInit) => {
  const answer = answers[String(url).replace('http://api.test', '')];
  if (!answer) throw new TypeError('Failed to fetch');
  return answer();
});
const logged = vi.fn();

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const failure = (status: number, code: string, details: unknown = null) =>
  json(status, { error: { code, message: 'x', details, request_id: 'r' } });
const callsTo = (path: string) => fetchMock.mock.calls.filter(([url]) => String(url) === `http://api.test${path}`);

const demoAnswer = () =>
  json(201, {
    session_id: 's',
    expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
    customer: { id: 'c', token: 'secret-token-c' },
    restaurant: { id: 'k', token: 'secret-token-k', name: 'Demo Kitchen', location: { lat: 1, lng: 1 } },
    rider: { id: 'r', token: 'secret-token-r', location: { lat: 1, lng: 1 } },
    drop: { lat: 1, lng: 1 },
  });
const loginAnswer = (role: string) => () =>
  json(200, { token: 'secret-token', token_type: 'Bearer', user: { id: 'u', role, name: 'Test Person' } });

let address = '';
function Address() {
  const { pathname, search, hash } = useLocation();
  address = pathname + search + hash;
  return null;
}
function open(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
      <Address />
    </MemoryRouter>,
  );
  return userEvent.setup();
}

async function logIn(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText('Email'), 'person@example.test');
  await user.type(screen.getByLabelText('Password'), 'made-up-password');
  await user.click(screen.getByRole('button', { name: 'Log in' }));
}

beforeEach(() => {
  answers = { '/health': () => json(200, { status: 'ok' }) };
  sessionStorage.clear();
  fetchMock.mockClear();
  logged.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('scrollTo', vi.fn());
  // jsdom draws nothing, so it lacks these two. "reduce" also keeps the 3D switched off.
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  HTMLCanvasElement.prototype.getContext = () => null; // no WebGL
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, method).mockImplementation(logged);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  // Holds for every test: no token in an address or in the console.
  expect(address).not.toContain('secret-token');
  expect(JSON.stringify(fetchMock.mock.calls.map(([url]) => String(url)))).not.toContain('secret-token');
  expect(JSON.stringify(logged.mock.calls)).not.toContain('secret-token');
  vi.restoreAllMocks();
});

test.each(['customer', 'restaurant', 'rider', 'admin'])('login opens the %s page', async (role) => {
  answers['/api/auth/login'] = loginAnswer(role);
  await logIn(open('/login'));
  await screen.findByText('Hello, Test Person');
  expect(address).toBe(`/${role}`);
  expect(JSON.parse(String(callsTo('/api/auth/login')[0]![1]!.body))).toEqual({ email: 'person@example.test', password: 'made-up-password' });
});

test('a wrong password shows a message and stays on the login page', async () => {
  answers['/api/auth/login'] = () => failure(401, 'INVALID_CREDENTIALS');
  await logIn(open('/login'));
  expect((await screen.findByRole('alert')).textContent).toContain('email or password is not right');
  expect(address).toBe('/login');
  expect(sessionStorage.length).toBe(0);
});

test('a login without a server says so', async () => {
  await logIn(open('/login'));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('could not reach our server'));
});

test('too many login tries say how long to wait', async () => {
  answers['/api/auth/login'] = () => failure(429, 'RATE_LIMITED', { retry_after: 12 });
  await logIn(open('/login'));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('in 12 seconds'));
});

test('the demo button wakes the server, starts one demo and opens the customer page', async () => {
  answers['/api/demo/session'] = demoAnswer;
  const user = open('/login');
  await user.click(screen.getByRole('button', { name: 'Try the demo' }));
  await screen.findByText('Your demo is ready');
  expect(address).toBe('/customer');
  expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(['http://api.test/health', 'http://api.test/api/demo/session']);
});

test('two buttons and many clicks still start only one demo', async () => {
  let finish!: (response: Response) => void;
  answers['/api/demo/session'] = () => new Promise((resolve) => (finish = resolve));
  const user = open('/'); // three demo buttons
  const buttons = screen.getAllByRole('button', { name: 'Try the demo' });
  expect(buttons).toHaveLength(3);
  for (const button of [buttons[0]!, buttons[0]!, buttons[1]!, buttons[2]!]) await user.click(button);
  finish(demoAnswer());
  await screen.findByText('Your demo is ready');
  expect(callsTo('/api/demo/session')).toHaveLength(1);
});

test('a running demo is opened again instead of starting another', async () => {
  answers['/api/demo/session'] = demoAnswer;
  const user = open('/login');
  await user.click(screen.getByRole('button', { name: 'Try the demo' }));
  await screen.findByText('Your demo is ready');
  await user.click(screen.getByRole('link', { name: 'rider' }));
  await screen.findByRole('heading', { name: 'On the road' });
  await user.click(screen.getByRole('button', { name: 'Try the demo' }));
  await screen.findByRole('heading', { name: 'What are you hungry for?' });
  expect(callsTo('/api/demo/session')).toHaveLength(1);
});

test('a sleeping server: a friendly message, /health is repeated, the demo is requested once', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let awake = false;
  answers['/health'] = () => (awake ? json(200, {}) : new Response('<h1>Bad gateway</h1>', { status: 502 }));
  answers['/api/demo/session'] = demoAnswer;
  open('/login');
  screen.getByRole('button', { name: 'Try the demo' }).click();
  await vi.advanceTimersByTimeAsync(5_000);
  await screen.findByText('Warming up the kitchen.');
  expect(callsTo('/health').length).toBeGreaterThan(1);
  expect(callsTo('/api/demo/session')).toHaveLength(0);
  awake = true;
  await vi.advanceTimersByTimeAsync(3_000);
  await screen.findByText('Your demo is ready');
  expect(callsTo('/api/demo/session')).toHaveLength(1);
});

test('a server that never wakes up: a message after 90 seconds, and no demo was requested', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  delete answers['/health'];
  open('/login');
  screen.getByRole('button', { name: 'Try the demo' }).click();
  await vi.advanceTimersByTimeAsync(91_000);
  await screen.findByText(/could not reach our server/);
  expect(callsTo('/api/demo/session')).toHaveLength(0);
});

test.each([
  ['ip_hour', 1500, 'You have started several demos already. You can start another in 25 minutes.'],
  ['server_day', 7200, 'All of today’s demos have been used. A new one is free in 2 hours.'],
])('DEMO_LIMIT_REACHED (%s) shows a clear message', async (limit, retry_after, message) => {
  answers['/api/demo/session'] = () => failure(429, 'DEMO_LIMIT_REACHED', { limit, retry_after });
  const user = open('/login');
  await user.click(screen.getByRole('button', { name: 'Try the demo' }));
  await screen.findByText(message);
  expect(address).toBe('/login');
  await user.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByText(message)).toBeNull();
});

test('pages are closed without a session, for another role, and after the demo has ended', () => {
  const visit = (path: string) => {
    open(path);
    cleanup();
    return address;
  };
  expect(visit('/customer')).toBe('/login');
  sessionStorage.setItem('riderflow.session', JSON.stringify({ kind: 'login', role: 'rider', name: 'R', token: 'secret-token' }));
  expect(visit('/rider')).toBe('/rider');
  expect(visit('/admin')).toBe('/login');
  const demo = (minutes: number) => JSON.stringify({ kind: 'demo', expiresAt: new Date(Date.now() + minutes * 60_000).toISOString(), demo: {} });
  sessionStorage.setItem('riderflow.session', demo(5));
  expect(visit('/restaurant')).toBe('/restaurant');
  expect(visit('/admin')).toBe('/login');
  sessionStorage.setItem('riderflow.session', demo(-1));
  expect(visit('/customer')).toBe('/login');
});

test('logging out forgets the token', async () => {
  answers['/api/auth/login'] = loginAnswer('customer');
  const user = open('/login');
  await logIn(user);
  await user.click(await screen.findByRole('button', { name: 'Log out' }));
  await waitFor(() => expect(address).toBe('/'));
  expect(sessionStorage.length).toBe(0);
});

test('waiting times read naturally', () => {
  expect([1, 45, 60, 90, 3600, 7200].map(waitText)).toEqual(['1 second', '45 seconds', '1 minute', '2 minutes', '60 minutes', '2 hours']);
});

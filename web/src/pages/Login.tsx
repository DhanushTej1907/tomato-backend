import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { login, messageFor } from '../api/session';
import { buttonClass } from '../components/Button';

const SLOW_AFTER_MS = 2_500;

export function Login() {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); // otherwise the browser reloads and puts the form into the address
    if (busy) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    const slowTimer = setTimeout(() => setSlow(true), SLOW_AFTER_MS);
    try {
      const role = await login(String(form.get('email')), String(form.get('password')));
      await navigate(`/${role}`);
    } catch (failure) {
      setError(messageFor(failure));
    } finally {
      clearTimeout(slowTimer);
      setSlow(false);
      setBusy(false);
    }
  }

  const field = 'mt-2 block w-full rounded-2xl border-2 border-peach-deep bg-milk px-5 py-3.5 text-lg';

  return (
    <section className="relative isolate flex min-h-svh items-center justify-center overflow-clip px-gutter py-28">
      <title>Log in | RiderFlow</title>
      <Backdrop />
      <div className="w-full max-w-md rounded-blob bg-milk p-7 shadow-soft sm:p-10">
        <h1 className="text-5xl">Welcome back</h1>
        {/* method="post": if the script fails, the browser still never puts the password into the address. */}
        <form method="post" onSubmit={submit} className="mt-8 space-y-5">
          <label className="block font-semibold">
            Email
            <input name="email" type="email" autoComplete="username" required maxLength={254} className={field} />
          </label>
          <label className="block font-semibold">
            Password
            <input name="password" type="password" autoComplete="current-password" required maxLength={200} className={field} />
          </label>
          <p role="alert" className="font-semibold text-orange-ink empty:hidden">
            {error}
          </p>
          <button type="submit" aria-disabled={busy} className={`${buttonClass()} w-full aria-disabled:cursor-progress`}>
            {busy ? 'Logging in…' : 'Log in'}
          </button>
          <p role="status" className="text-brown-soft empty:hidden">
            {slow ? 'Our free server was asleep. Waking it up can take a minute.' : null}
          </p>
        </form>
        <p className="mt-7 text-brown-soft">No account? “Try the demo” at the top needs none.</p>
      </div>
    </section>
  );
}

/** Two soft shapes and a piece of the orange route. */
function Backdrop() {
  return (
    <svg aria-hidden="true" className="absolute inset-0 -z-10 size-full" viewBox="0 0 1440 900" preserveAspectRatio="xMidYMid slice">
      <circle cx="180" cy="800" r="330" className="fill-peach" />
      <circle cx="1290" cy="150" r="250" className="fill-yellow/40" />
      <path d="M-40 560C240 420 330 800 640 690S980 130 1500 380" fill="none" strokeWidth="14" strokeLinecap="round" className="stroke-orange" />
    </svg>
  );
}

// "Try the demo": starts a demo and opens the customer page. While it waits or when it fails,
// a small card at the bottom of the screen says what is going on.
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import { messageFor, startDemo } from '../api/session';
import { buttonClass } from './Button';

/** A quick server answers sooner than this, and then no waiting message flashes up. */
const SLOW_AFTER_MS = 2_500;

type State = { step: 'idle' | 'starting' | 'slow' } | { step: 'failed'; message: string };

export function DemoButton({ size = 'big' }: { size?: 'small' | 'big' }) {
  const navigate = useNavigate();
  const [state, setState] = useState<State>({ step: 'idle' });
  const busy = state.step === 'starting' || state.step === 'slow';

  async function start() {
    if (busy) return;
    setState({ step: 'starting' });
    const slowTimer = setTimeout(() => setState({ step: 'slow' }), SLOW_AFTER_MS);
    try {
      await startDemo();
      setState({ step: 'idle' });
      await navigate('/customer');
    } catch (error) {
      setState({ step: 'failed', message: messageFor(error) });
    } finally {
      clearTimeout(slowTimer);
    }
  }

  return (
    <>
      {/* aria-disabled instead of disabled: a disabled button loses the keyboard focus. */}
      <button type="button" onClick={start} aria-disabled={busy} className={`${buttonClass('main', size)} aria-disabled:cursor-progress`}>
        {busy ? 'Starting…' : 'Try the demo'}
      </button>
      {createPortal(
        <div role="status" className="pointer-events-none fixed inset-x-4 bottom-5 z-50 flex justify-center">
          {state.step === 'slow' && (
            <Card>
              <span aria-hidden="true" className="flex shrink-0 gap-1.5">
                {[0, 150, 300].map((delay) => (
                  <i key={delay} className="size-3 animate-bounce rounded-full bg-orange" style={{ animationDelay: `${delay}ms` }} />
                ))}
              </span>
              <p>
                <b>Warming up the kitchen.</b> Our free server was asleep, so this can take a minute.
              </p>
            </Card>
          )}
          {state.step === 'failed' && (
            <Card>
              <p>{state.message}</p>
              <button type="button" onClick={() => setState({ step: 'idle' })} className="shrink-0 cursor-pointer rounded-full px-3 py-2 font-bold text-orange-ink">
                Close
              </button>
            </Card>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}

function Card({ children }: { children: React.ReactNode }) {
  return (
    <div className="pointer-events-auto flex max-w-xl items-center gap-4 rounded-3xl bg-milk px-6 py-5 shadow-soft ring-2 ring-peach-deep">
      {children}
    </div>
  );
}

// The frame of the four role pages. Their real content comes in the next parts.
import { Link, useNavigate } from 'react-router';
import { clearSession, getSession } from '../api/session';
import { buttonClass } from './Button';

export function RolePage({ title, text }: { title: string; text: string }) {
  const navigate = useNavigate();
  const session = getSession();

  return (
    <section className="flex min-h-svh flex-col items-start justify-center px-gutter py-32">
      <title>{`${title} | RiderFlow`}</title>
      <p className="mb-5 rounded-full bg-peach px-4 py-1.5 font-semibold">
        {session?.kind === 'demo' ? 'Your demo is ready' : `Hello, ${session?.name}`}
      </p>
      <h1 className="text-title">{title}</h1>
      <p className="mt-6 max-w-xl text-lead text-brown-soft">{text}</p>
      {session?.kind === 'demo' && (
        <p className="mt-6 max-w-xl text-lead">
          In the demo you play everyone:{' '}
          <Link className="font-bold text-orange-ink underline" to="/customer">customer</Link>,{' '}
          <Link className="font-bold text-orange-ink underline" to="/restaurant">restaurant</Link> and{' '}
          <Link className="font-bold text-orange-ink underline" to="/rider">rider</Link>.
        </p>
      )}
      <button
        type="button"
        className={`${buttonClass('quiet')} mt-10`}
        onClick={async () => {
          await navigate('/');
          clearSession();
        }}
      >
        {session?.kind === 'demo' ? 'End demo' : 'Log out'}
      </button>
    </section>
  );
}

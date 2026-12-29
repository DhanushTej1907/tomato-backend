import { Link, useLocation } from 'react-router';
import { getSession } from '../api/session';
import { DemoButton } from './DemoButton';

export function Nav() {
  useLocation(); // draw again on every page change, so the link below knows about a new login
  const session = getSession();
  const link = 'rounded-full px-2.5 py-2.5 font-semibold whitespace-nowrap text-brown hover:text-orange-ink sm:px-4';

  return (
    <header className="fixed inset-x-0 top-0 z-40 px-3 pt-3 sm:px-gutter sm:pt-5">
      <nav
        aria-label="Main"
        className="flex items-center justify-between rounded-full bg-milk/95 py-2 pr-2 pl-4 shadow-soft sm:pl-6"
      >
        <Link to="/" className="flex items-center gap-2.5 font-display text-xl font-extrabold tracking-tight sm:text-2xl">
          <img src="/favicon.svg" alt="" width="32" height="32" className="max-[379px]:hidden" />
          RiderFlow
        </Link>
        <div className="flex items-center sm:gap-2">
          <Link to="/#under-the-hood" className={`${link} max-md:hidden`}>
            Under the hood
          </Link>
          {session ? (
            <Link to={session.kind === 'demo' ? '/customer' : `/${session.role}`} className={link}>
              My page
            </Link>
          ) : (
            <Link to="/login" className={link}>
              Log in
            </Link>
          )}
          <DemoButton size="small" />
        </div>
      </nav>
    </header>
  );
}

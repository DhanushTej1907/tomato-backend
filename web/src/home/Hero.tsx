import { Link } from 'react-router';
import { DemoButton } from '../components/DemoButton';

export function Hero() {
  return (
    <div className="flex h-full flex-col items-start justify-end pb-10 wide:justify-center wide:pt-20 wide:pb-0">
      <h1 className="text-hero">
        Order
        <br />
        From
        <br />
        <span className="relative inline-block">
          Anywhere
          {/* A little piece of the route under the word */}
          <svg aria-hidden="true" viewBox="0 0 400 30" className="absolute -bottom-[0.12em] left-0 w-full overflow-visible">
            <path d="M6 18C90 2 130 30 210 17S330 8 388 14" fill="none" strokeWidth="9" strokeLinecap="round" className="stroke-orange" />
            <circle cx="390" cy="14" r="11" className="fill-yellow stroke-orange" strokeWidth="6" />
          </svg>
        </span>
      </h1>
      <p className="mt-[3.5svh] max-w-[25rem] text-lead text-brown-soft wide:max-w-[max(29vw,19rem)]">
        From a kitchen across town to your door, with a rider you can follow all the way.
      </p>
      <div className="mt-[3.5svh] flex items-center gap-6">
        <DemoButton />
        <Link to="/login" className="py-3 font-semibold underline decoration-orange decoration-2 underline-offset-4 hover:text-orange-ink">
          Log in
        </Link>
      </div>
    </div>
  );
}

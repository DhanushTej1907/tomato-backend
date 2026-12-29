import { Link } from 'react-router';
import { buttonClass } from '../components/Button';

export function NotFound() {
  return (
    <section className="flex min-h-svh flex-col items-start justify-center px-gutter py-32">
      <title>Page not found | RiderFlow</title>
      <h1 className="text-title">Wrong turn!</h1>
      <p className="mt-6 text-lead text-brown-soft">There is no page at this address.</p>
      <Link to="/" className={`${buttonClass()} mt-10`}>Back to the start</Link>
    </section>
  );
}

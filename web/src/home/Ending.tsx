import { buttonClass } from '../components/Button';
import { DemoButton } from '../components/DemoButton';
import { GITHUB_URL } from '../config';

export function Ending() {
  return (
    <div className="bg-milk">
      <section className="mx-3 flex flex-col items-center rounded-blob bg-linear-to-b from-orange-bright to-peach px-gutter py-section text-center sm:mx-6">
        <h2 className="text-hero">Your turn.</h2>
        <p className="mt-6 max-w-lg text-xl md:text-2xl">Order, cook and ride in one small demo. No sign-up and no real money.</p>
        <div className="mt-10 flex flex-wrap items-center justify-center gap-4">
          {/* On an orange background the orange button needs a ring to stand out. */}
          <span className="rounded-full ring-6 ring-milk">
            <DemoButton />
          </span>
          <a href={GITHUB_URL} className={buttonClass('quiet')}>
            See the code on GitHub
          </a>
        </div>
        {/* The city once more, as a picture. It hangs over the lower edge. */}
        <img
          src="/stills/island.webp"
          alt=""
          width="1200"
          height="800"
          loading="lazy"
          className="mt-12 -mb-[calc(var(--spacing-section)+3rem)] w-full max-w-3xl"
        />
      </section>
      <footer className="px-gutter pt-24 pb-10 text-center text-brown-soft">RiderFlow is a portfolio project. No real food was delivered.</footer>
    </div>
  );
}

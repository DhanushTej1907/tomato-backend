// The hero and the four story steps. The city stays in place behind them while the words scroll.
import { useRef } from 'react';
import { CityStage } from '../scene/CityStage';
import { Hero } from './Hero';
import { useScrollProgress } from './useScrollProgress';

const STEPS = [
  { title: 'Order', text: 'Pick something good, from wherever you are.' },
  { title: 'Cook', text: 'The kitchen gets it at once and starts cooking.' },
  { title: 'Ride', text: 'The nearest free rider picks it up, and you see every turn.' },
  { title: 'Delivered', text: 'Hot food, right at your door.' },
];

export function Story() {
  const area = useRef<HTMLDivElement>(null);
  const { progress, section } = useScrollProgress(area, STEPS.length + 1);

  return (
    <div ref={area} className="relative">
      {/* The negative margin lets the words lie on top of the city instead of below it. */}
      <div className="sticky top-0 -mb-[100svh] h-svh overflow-clip">
        <CityStage progress={progress} section={section} />
      </div>
      {/* Every section has the same height: useScrollProgress counts on it. */}
      <Section>
        <Hero />
      </Section>
      {STEPS.map((step, index) => (
        <Section key={step.title}>
          {/* Words left, right, left, right. The camera puts its subject on the other side (shots.ts). */}
          <div className={`flex h-full items-end pb-12 wide:items-center wide:pb-0 ${index % 2 ? 'wide:justify-end' : ''}`}>
            <div className="tall:w-full tall:rounded-blob tall:bg-milk/90 tall:p-6 tall:shadow-soft wide:w-[34vw]">
              <p className="mb-3 font-display text-2xl font-extrabold text-orange-ink wide:text-3xl">
                {index + 1}
                <span className="text-brown-soft"> of {STEPS.length}</span>
              </p>
              <h2 className="text-title">{step.title}</h2>
              <p className="mt-3 text-lead text-brown-soft wide:mt-5 wide:text-2xl">{step.text}</p>
            </div>
          </div>
        </Section>
      ))}
    </div>
  );
}

/** 150 % of the screen high: the words stay in place for the extra 50 %, then make room. */
function Section({ children }: { children: React.ReactNode }) {
  return (
    <section className="relative h-[150svh]">
      <div className="sticky top-0 h-svh px-gutter">{children}</div>
    </section>
  );
}

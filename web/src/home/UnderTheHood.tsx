// Three facts for recruiters. Every number comes from README.md in the repo root ("Results" and
// "Batching: before and after"). Change them only when the README changes.
export function UnderTheHood() {
  return (
    <section id="under-the-hood" className="relative isolate scroll-mt-10 overflow-clip bg-milk px-gutter py-section">
      <h2 className="max-w-4xl text-title">Cute on top. Careful under the hood.</h2>
      <p className="mt-6 max-w-2xl text-lead text-brown-soft">
        Behind the little city is a real dispatch system. We let a simulated crowd of customers, kitchens and 100 riders loose on it.
      </p>

      <div className="relative mt-14 md:mt-20">
        {/* The orange route, running on from the city through the three facts */}
        <svg
          aria-hidden="true"
          viewBox="0 0 1000 1000"
          preserveAspectRatio="none"
          className="absolute inset-0 -z-10 size-full overflow-visible max-md:hidden"
        >
          <path
            d="M-120 60C60 40 160 190 420 180S900 230 860 470S420 520 250 640S200 960 1120 900"
            fill="none"
            strokeWidth="12"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
            className="stroke-orange"
          />
        </svg>

        <ol className="flex flex-col gap-8 md:gap-10">
          <li className="flex flex-col items-start gap-x-10 rounded-blob bg-peach p-7 md:w-[86%] md:flex-row md:items-center md:p-12">
            <Big className="text-[9rem] md:text-[17rem]">0</Big>
            <Fact title="orders given to two riders">
              Three runs, 900 delivered orders. The database makes sure that only one rider can win an order.
            </Fact>
            <OneWinner />
          </li>
          <li className="rounded-blob bg-cream p-7 shadow-soft md:w-[52%] md:self-end md:p-12">
            <Big className="text-7xl md:text-8xl">
              ~1 <span className="text-[0.55em]">second</span>
            </Big>
            <Fact title="from “food is ready” to a rider’s phone">
              Half of the orders were offered to their first rider within about a second.
            </Fact>
          </li>
          <li className="flex flex-col gap-6 rounded-blob bg-yellow p-7 md:ml-[4%] md:w-[72%] md:flex-row md:items-center md:justify-between md:p-12">
            <div>
              <Big className="text-7xl md:text-9xl">
                <span className="text-[0.55em]">about</span> 13%
              </Big>
              <Fact title="less driving">
                When two orders fit on one route, one rider takes both. Compared with the same system without sharing.
              </Fact>
            </div>
            <OneRoute />
          </li>
        </ol>
      </div>

      <p className="mt-12 max-w-2xl text-brown-soft">
        <b className="text-brown">Where these come from:</b> a simulation on one laptop, with pretend orders and riders who move 30 times
        faster than real ones. They are not numbers from the live site.
      </p>
    </section>
  );
}

function Big({ className, children }: { className: string; children: React.ReactNode }) {
  return <p className={`font-display leading-[0.8] font-extrabold tracking-tighter ${className}`}>{children}</p>;
}

function Fact({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mt-6">
      <h3 className="text-3xl md:text-4xl">{title}</h3>
      <p className="mt-3 max-w-md text-lg">{children}</p>
    </div>
  );
}

const picture = 'w-full max-w-60 shrink-0 self-center fill-none md:ml-auto';

/** Two riders want one bag. One line arrives, the other stops short. */
function OneWinner() {
  return (
    <svg aria-hidden="true" viewBox="0 0 240 180" strokeWidth="9" strokeLinecap="round" className={picture}>
      <path d="M52 128C54 70 90 48 116 48" className="stroke-orange" />
      <path d="M190 104C188 84 178 66 158 52" strokeDasharray="1 16" className="stroke-brown/50" />
      <Bag x={120} y={38} />
      <Rider x={52} y={138} className="fill-orange" />
      <Rider x={188} y={138} className="fill-milk" />
    </svg>
  );
}

/** One line through two homes */
function OneRoute() {
  return (
    <svg aria-hidden="true" viewBox="0 0 240 180" strokeWidth="9" strokeLinecap="round" className={picture}>
      <path d="M40 140C40 60 110 40 118 84S170 130 200 52" className="stroke-orange-ink" />
      <Rider x={40} y={138} className="fill-orange" />
      <House x={118} y={86} />
      <House x={200} y={46} />
    </svg>
  );
}

function Bag({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`} strokeWidth="6" className="stroke-brown">
      <path d="M-11 -18C-11 -36 11 -36 11 -18" />
      <rect x="-22" y="-18" width="44" height="46" rx="9" className="fill-yellow" />
    </g>
  );
}

function Rider({ x, y, className }: { x: number; y: number; className: string }) {
  return (
    <g transform={`translate(${x} ${y})`} strokeWidth="6" className="stroke-brown">
      <circle r="25" className="fill-peach" />
      <path d="M-25 0A25 25 0 0 1 25 0Z" strokeLinejoin="round" className={className} />
      <path d="M-9 11v.1M9 11v.1" strokeWidth="7" />
    </g>
  );
}

function House({ x, y }: { x: number; y: number }) {
  return (
    <path
      transform={`translate(${x} ${y})`}
      d="M-24 -2L0 -24L24 -2V22H-24Z"
      strokeWidth="6"
      strokeLinejoin="round"
      className="fill-milk stroke-brown"
    />
  );
}

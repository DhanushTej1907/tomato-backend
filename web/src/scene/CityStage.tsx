// Decides what the visitor sees: a still picture first, then the 3D city if this browser can and
// the visitor wants it. If the 3D fails at any point, the still picture stays.
import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

// import() makes a separate file that is downloaded only when it is needed.
const CityCanvas = lazy(() => import('./CityCanvas'));

/** Upright screens: the same rule as `tall:` in theme.css. */
const TALL = 'not all and (min-aspect-ratio: 5/4)';
/** Small screens, upright or sideways, get the lighter scene. */
const SMALL = '(max-width: 767px), (max-height: 500px)';

interface Props {
  progress: RefObject<number>;
  /** 0 hero, 1 Order, 2 Cook, 3 Ride, 4 Delivered */
  section: number;
}

export function CityStage({ progress, section }: Props) {
  const stage = useRef<HTMLDivElement>(null);
  const tall = useMediaQuery(TALL);
  const light = useMediaQuery(SMALL);
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const active = useIsVisible(stage);
  const pageIsReady = useAfterPageLoad();
  const [failed, setFailed] = useState(() => !hasWebGL());
  const [ready, setReady] = useState(false);

  const fail = useCallback(() => {
    setFailed(true);
    setReady(false);
  }, []);
  const no3D = failed || reducedMotion;
  const show3D = pageIsReady && !no3D;
  const covered = show3D && ready;

  return (
    <div ref={stage} className="absolute inset-0">
      <Stills section={no3D ? section : 0} all={no3D} hidden={covered} />
      {show3D && (
        <div className={`absolute inset-0 transition-opacity duration-700 ${ready ? 'opacity-100' : 'opacity-0'}`}>
          <Catch onError={fail}>
            <Suspense fallback={null}>
              <CityCanvas
                key={light ? 'light' : 'full'}
                progress={progress}
                tall={tall}
                light={light}
                active={active}
                onReady={() => setReady(true)}
                onLost={fail}
              />
            </Suspense>
          </Catch>
        </div>
      )}
      {/* Mist on the side of the words, so they are easy to read. On upright screens they have a card instead. */}
      <Mist shown={section === 1 || section === 3} className="left-0 bg-linear-to-r" />
      <Mist shown={section === 2 || section === 4} className="right-0 bg-linear-to-l" />
    </div>
  );
}

function Mist({ shown, className }: { shown: boolean; className: string }) {
  return (
    <div
      className={`absolute inset-y-0 w-[60%] from-cream from-40% to-transparent transition-opacity duration-500 tall:hidden ${className} ${shown ? '' : 'opacity-0'}`}
    />
  );
}

/**
 * Pictures of our own 3D scene, made by `npm run stills`. With 3D only the first is loaded.
 * Without 3D all five lie on top of each other and one is visible, so a change never waits for a download.
 */
function Stills({ section, all, hidden }: { section: number; all: boolean; hidden: boolean }) {
  return STILL_TEXT.slice(0, all ? undefined : 1).map((text, step) => (
    <picture key={text}>
      <source media={TALL} srcSet={`/stills/phone-${step}.webp`} />
      <img
        src={`/stills/laptop-${step}.webp`}
        alt={text}
        aria-hidden={step !== section || hidden}
        className={`absolute inset-0 size-full object-cover transition-opacity duration-500 ${step === section && !hidden ? '' : 'opacity-0'}`}
      />
    </picture>
  ));
}
const STILL_TEXT = [
  'A small toy city on a round island, with a rider on an orange scooter',
  'A small home with a speech bubble that shows a burger',
  'A restaurant with a striped awning and a giant noodle bowl on its roof',
  'A rider on an orange scooter following a glowing orange route',
  'The food bag at the door of the home, with confetti',
];

function hasWebGL(): boolean {
  try {
    const context = document.createElement('canvas').getContext('webgl2');
    // Give it back at once: a browser allows only a few at a time.
    context?.getExtension('WEBGL_lose_context')?.loseContext();
    return context !== null;
  } catch {
    return false;
  }
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}

/** true once the text, fonts and still picture are there, so the 3D never delays them. */
function useAfterPageLoad(): boolean {
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    const go = () => setLoaded(true);
    if (document.readyState === 'complete') {
      const timer = setTimeout(go, 50);
      return () => clearTimeout(timer);
    }
    window.addEventListener('load', go, { once: true });
    return () => window.removeEventListener('load', go);
  }, []);
  return loaded;
}

/** Is any part of the element on screen, in a tab that is showing? */
function useIsVisible(element: RefObject<HTMLElement | null>): boolean {
  const [onScreen, setOnScreen] = useState(true);
  const [tabShown, setTabShown] = useState(!document.hidden);
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setOnScreen(entry!.isIntersecting));
    observer.observe(element.current!);
    const update = () => setTabShown(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
    };
  }, [element]);
  return onScreen && tabShown;
}

/** React needs a class for this one job: catching an error while drawing or loading a part. */
class Catch extends Component<{ onError: () => void; children: ReactNode }, { broken: boolean }> {
  override state = { broken: false };
  static getDerivedStateFromError() {
    return { broken: true };
  }
  override componentDidCatch() {
    this.props.onError();
  }
  override render() {
    return this.state.broken ? null : this.props.children;
  }
}

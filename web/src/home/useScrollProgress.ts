import { useEffect, useRef, useState, type RefObject } from 'react';

/**
 * How far the visitor has scrolled through an element made of `count` equally tall sections:
 * 0 at the start of the first, 1.5 halfway through the second.
 *
 * `progress` is a ref: it changes on every scroll step without redrawing the page, and the 3D
 * scene reads it each frame. `section` is normal state, because it changes only a few times.
 */
export function useScrollProgress(element: RefObject<HTMLElement | null>, count: number) {
  const progress = useRef(0);
  const [section, setSection] = useState(0);

  useEffect(() => {
    function measure() {
      const box = element.current?.getBoundingClientRect();
      if (!box || box.height === 0) return;
      progress.current = Math.min(count, Math.max(0, (-box.top / box.height) * count));
      setSection(Math.min(count - 1, Math.floor(progress.current + 0.4)));
    }
    measure();
    window.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, [element, count]);

  return { progress, section };
}

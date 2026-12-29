// The 3D scene uses the colours of theme.css, so a colour is changed in one place only.
import { Color } from 'three';

const cache = new Map<string, Color>();

/** color('leaf') is --color-leaf from theme.css. */
export function color(name: string): Color {
  let found = cache.get(name);
  if (!found) {
    const value = getComputedStyle(document.documentElement).getPropertyValue(`--color-${name}`).trim();
    found = new Color(value || '#ff00ff'); // pink shows a misspelled name at once
    cache.set(name, found);
  }
  return found;
}

// The timetable of the story. `p` is the scroll progress: 0 is the hero, 1 Order, 2 Cook,
// 3 Ride, 4 Delivered. The words of step n stand still from p = n to n + 0.33.
import { MathUtils } from 'three';
import { HOME_STOP, RESTAURANT_STOP } from './path';

const { smoothstep, lerp } = MathUtils;

/** How much of something is visible, from 0 to 1: it appears between a and b, and goes between c and d. */
function shownBetween(p: number, a: number, b: number, c = Infinity, d = Infinity): number {
  return smoothstep(p, a, b) * (c === Infinity ? 1 : 1 - smoothstep(p, c, d));
}

export const isHero = (p: number) => p < 0.35;
/** Where on the road the rider is, once the story has begun. */
export const riderPosition = (p: number) => lerp(RESTAURANT_STOP, HOME_STOP, MathUtils.clamp((p - 2.75) / 1.1, 0, 1));
/** How much of the orange route is drawn: all of it in the hero, then as far as the rider has come. */
export const routeShown = (p: number) => (isHero(p) ? 1 : MathUtils.clamp((p - 2.75) / 1.1, 0, 1));
export const bubble = (p: number) => shownBetween(p, 0.7, 0.95, 1.5, 1.7);
export const homeLight = (p: number) => shownBetween(p, 0.6, 0.9);
export const bagOnCounter = (p: number) => shownBetween(p, 1.75, 2, 2.6, 2.75);
/** The bag's jump from the scooter to the doorstep. */
export const handover = (p: number) => MathUtils.clamp((p - 3.86) / 0.14, 0, 1);
export const isDelivered = (p: number) => p > 3.97;

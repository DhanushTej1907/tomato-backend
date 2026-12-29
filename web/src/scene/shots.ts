// The camera work: one shot per story step, and a soft move from each to the next.
import { MathUtils, Vector3 } from 'three';
import { HOME, RESTAURANT } from './cityPlan';
import { road } from './path';

export interface Shot {
  from: Vector3;
  lookAt: Vector3;
  /** Moves the picture on the screen, as a part of its width and height, to leave room for the words. */
  shiftX: number;
  shiftY: number;
}

const shot = (from: [number, number, number], lookAt: [number, number, number], shiftX = 0, shiftY = 0): Shot => ({
  from: new Vector3(...from),
  lookAt: new Vector3(...lookAt),
  shiftX,
  shiftY,
});

const WIDE = {
  hero: shot([4.2, 20, 37.5], [0, 0, 0], 0.195, 0.03),
  order: shot([HOME.x + 2.8, 3.0, HOME.z + 10.5], [HOME.x, 2.0, HOME.z], 0.2),
  cook: shot([RESTAURANT.x - 3.4, 3.4, RESTAURANT.z + 12.5], [RESTAURANT.x, 2.35, RESTAURANT.z], -0.2),
  delivered: shot([HOME.x - 2.6, 3.0, HOME.z + 11], [HOME.x + 0.5, 1.7, HOME.z + 0.6], -0.2),
};
// An upright screen is narrow, so the camera stands further away, and the subject is in the upper part.
const TALL = {
  hero: shot([7, 38, 62], [0, 0, 0], 0, -0.19),
  order: shot([HOME.x + 2.8, 4, HOME.z + 14.5], [HOME.x, 1.9, HOME.z], 0, -0.13),
  cook: shot([RESTAURANT.x - 3.2, 4.4, RESTAURANT.z + 17], [RESTAURANT.x, 2.2, RESTAURANT.z], 0, -0.13),
  delivered: shot([HOME.x - 2.8, 4, HOME.z + 15.5], [HOME.x + 0.5, 1.6, HOME.z + 0.6], 0, -0.13),
};

const behindRider: Shot = shot([0, 0, 0], [0, 0, 0]);
const result: Shot = shot([0, 0, 0], [0, 0, 0]);

/** Behind and beside the scooter. It looks ahead, so the camera turns gently before a bend. */
function followRider(u: number, tall: boolean): Shot {
  const rider = road.getPointAt(u % 1);
  const forward = road.getTangentAt(u % 1);
  const back = tall ? 8.5 : 6;
  behindRider.from.copy(rider).addScaledVector(forward, -back);
  // To the viewer's side of the road, so that no house gets in between.
  behindRider.from.x += forward.z * -1.2;
  behindRider.from.z += Math.abs(forward.x) * 3;
  behindRider.from.y = tall ? 5.6 : 3.9;
  behindRider.lookAt.copy(rider).addScaledVector(forward, 1.2);
  behindRider.lookAt.y = 0.9;
  behindRider.shiftX = tall ? 0 : 0.17;
  behindRider.shiftY = tall ? -0.13 : 0;
  return behindRider;
}

/** The camera for scroll progress `p`, with the rider at `riderU`. */
export function shotFor(p: number, riderU: number, tall: boolean): Shot {
  const set = tall ? TALL : WIDE;
  const shots = [set.hero, set.order, set.cook, followRider(riderU, tall), set.delivered];
  // When the camera leaves each shot, and when it reaches the next one.
  const moves: [number, number][] = [[0.15, 0.95], [1.35, 1.95], [2.4, 2.95], [3.45, 3.95]];

  let index = 0;
  while (index < moves.length && p >= moves[index]![1]) index++;
  const now = shots[index]!;
  const move = moves[index];
  if (!move || p <= move[0]) return now;

  const next = shots[index + 1]!;
  const t = MathUtils.smootherstep(p, move[0], move[1]);
  result.from.lerpVectors(now.from, next.from, t);
  result.from.y += Math.sin(t * Math.PI) * 1.6; // a small arc over the roofs
  result.lookAt.lerpVectors(now.lookAt, next.lookAt, t);
  result.shiftX = MathUtils.lerp(now.shiftX, next.shiftX, t);
  result.shiftY = MathUtils.lerp(now.shiftY, next.shiftY, t);
  return result;
}

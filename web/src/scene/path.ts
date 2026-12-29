// The road: one closed curve through the city. The road, the orange route, the rider and the
// camera all use it, so they always match.
//
// A position on it is a number `u` from 0 (start) to 1 (all the way round).
import { BufferAttribute, BufferGeometry, CatmullRomCurve3, Vector3 } from 'three';

const point = (x: number, z: number) => new Vector3(x, 0, z);

export const road = new CatmullRomCurve3(
  [
    point(-4.7, 0.1), // 0: in front of the restaurant
    point(-2.4, 0.9),
    point(-1.9, 3.4),
    point(0.3, 5.2),
    point(2.3, 3.6),
    point(3.3, 1.7),
    point(5.6, 1.4), // 6: in front of the home
    point(8.1, 0.4),
    point(7.9, -3.4),
    point(4.6, -5.4),
    point(1.6, -3.7),
    point(-1.2, -5.4),
    point(-4.6, -6.9),
    point(-8.0, -4.6),
    point(-7.7, -1.0),
  ],
  true,
  'catmullrom',
  0.5,
);
road.arcLengthDivisions = 600;

// Both stops are a little beside the door, so that the rider does not hide it.
export const RESTAURANT_STOP = nearest(point(-3.0, 0.55));
export const HOME_STOP = nearest(point(7.1, 1.0));

/** The `u` of the road point closest to a place. */
function nearest(place: Vector3): number {
  let best = 0;
  for (let u = 0; u < 1; u += 0.001) {
    if (road.getPointAt(u).distanceTo(place) < road.getPointAt(best).distanceTo(place)) best = u;
  }
  return best;
}

export function distanceToRoad(x: number, z: number): number {
  const place = point(x, z);
  let distance = Infinity;
  for (let u = 0; u < 1; u += 0.005) distance = Math.min(distance, road.getPointAt(u).distanceTo(place));
  return distance;
}

/** A flat strip along the road from one `u` to another. */
export function strip(from: number, to: number, width: number, steps = 240): BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const triangles: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const u = (from + ((to - from) * i) / steps) % 1;
    const middle = road.getPointAt(u);
    const forward = road.getTangentAt(u);
    // (z, -x) is the direction to the side of (x, z).
    const sideX = (forward.z * width) / 2;
    const sideZ = (-forward.x * width) / 2;
    positions.push(middle.x + sideX, 0, middle.z + sideZ, middle.x - sideX, 0, middle.z - sideZ);
    normals.push(0, 1, 0, 0, 1, 0);
    if (i < steps) {
      const a = i * 2;
      triangles.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); // counter-clockwise seen from above: that side is visible
    }
  }
  const shape = new BufferGeometry();
  shape.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  shape.setAttribute('normal', new BufferAttribute(new Float32Array(normals), 3));
  shape.setIndex(triangles);
  return shape;
}

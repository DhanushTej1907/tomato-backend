// The small toolbox every model is built with. A model is a list of parts: a simple shape, a
// colour, a place. mergeParts() then glues the list into ONE shape. The graphics card draws one
// big shape much faster than a hundred small ones.
import {
  BufferAttribute,
  BufferGeometry,
  ConeGeometry,
  CylinderGeometry,
  Euler,
  ExtrudeGeometry,
  Matrix4,
  Quaternion,
  Shape,
  SphereGeometry,
  TorusGeometry,
  Vector3,
} from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { color } from './palette';

type Triple = [number, number, number];

export interface Part {
  shape: BufferGeometry;
  /** A colour name from theme.css, without --color- */
  color: string;
  at: Triple;
  turn?: Triple;
  scale?: Triple;
}

// x is right, y is up, z is towards the viewer. Sizes are full sizes, and `at` is the middle.
export const box = (w: number, h: number, d: number, round = 0.12) =>
  new RoundedBoxGeometry(w, h, d, 3, Math.min(round, w / 2.01, h / 2.01, d / 2.01));
export const ball = (radius: number) => new SphereGeometry(radius, 20, 14);
export const halfBall = (radius: number) => new SphereGeometry(radius, 28, 14, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2);
export const tube = (top: number, bottom: number, height: number, sides = 24) => new CylinderGeometry(top, bottom, height, sides);
export const cone = (radius: number, height: number) => new ConeGeometry(radius, height, 20);
export const ring = (radius: number, thickness: number) => new TorusGeometry(radius, thickness, 10, 28);

/** A gable roof (a triangle pulled into depth) with soft edges. */
export function gable(width: number, height: number, depth: number): BufferGeometry {
  const triangle = new Shape();
  triangle.moveTo(-width / 2, 0);
  triangle.lineTo(width / 2, 0);
  triangle.lineTo(0, height);
  triangle.closePath();
  const bevel = 0.1;
  const shape = new ExtrudeGeometry(triangle, {
    depth: depth - 2 * bevel,
    bevelSize: bevel,
    bevelThickness: bevel,
    bevelSegments: 3,
  });
  return shape.translate(0, 0, -depth / 2 + bevel);
}

/** Moves a whole model to its place in the city. */
export function place(parts: Part[], x: number, z: number, turnY = 0, size = 1): Part[] {
  const move = new Matrix4().compose(
    new Vector3(x, 0, z),
    new Quaternion().setFromEuler(new Euler(0, turnY, 0)),
    new Vector3(size, size, size),
  );
  return parts.map((part) => ({ shape: baked(part).applyMatrix4(move), color: part.color, at: [0, 0, 0] }));
}

function baked({ shape, at, turn = [0, 0, 0], scale = [1, 1, 1] }: Part): BufferGeometry {
  // toNonIndexed() makes all shapes the same kind, so that they can be glued together.
  const copy = shape.index ? shape.toNonIndexed() : shape.clone();
  return copy.applyMatrix4(
    new Matrix4().compose(new Vector3(...at), new Quaternion().setFromEuler(new Euler(...turn)), new Vector3(...scale)),
  );
}

export function mergeParts(parts: Part[]): BufferGeometry {
  const shapes = parts.map((part) => {
    const shape = baked(part);
    shape.deleteAttribute('uv');
    // Every corner carries its part's colour, so one material can draw them all.
    const { r, g, b } = color(part.color);
    const count = shape.getAttribute('position').count;
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) colors.set([r, g, b], i * 3);
    shape.setAttribute('color', new BufferAttribute(colors, 3));
    return shape;
  });
  return mergeGeometries(shapes)!;
}

// What stands where. Trees are scattered by a random number generator that always gives the same
// numbers, so the city looks the same on every visit.
import { building, type RoofKind } from './Building';
import { home } from './Home';
import { box, place, tube, type Part } from './parts';
import { bench, cart, flowers, pond } from './Park';
import { distanceToRoad } from './path';
import { restaurant } from './Restaurant';
import { bush, pointedTree, roundTree } from './Tree';

export const ISLAND_RADIUS = 10.4;
export const RESTAURANT = { x: -4.7, z: -2.5 };
export const HOME = { x: 5.5, z: -1.1 };

// x, z, turn, width, height, depth, wall, roof, kind, also on phones?
type Row = [number, number, number, number, number, number, string, string, RoofKind, boolean];
const HOUSES: Row[] = [
  // The front stays free of houses: the camera looks at the restaurant and the home from there.
  [0.2, -1.5, 0.05, 1.7, 2.9, 1.6, 'wall-2', 'roof-1', 'flat', true],
  [2.35, -0.9, -0.1, 1.3, 1.7, 1.4, 'wall-3', 'roof-2', 'gable', true],
  [2.6, -2.8, 0, 1.2, 2.5, 1.1, 'wall-1', 'roof-3', 'round', false],
  [-1.3, -3.4, 0.1, 1.2, 1.8, 1.2, 'wall-4', 'roof-3', 'gable', true],
  [-1.4, -7.6, 0.1, 1.7, 3.5, 1.6, 'wall-1', 'roof-3', 'round', true],
  [1.4, -6.3, 0, 1.8, 4.3, 1.7, 'wall-4', 'roof-2', 'flat', true],
  [4.3, -7.5, -0.15, 1.6, 2.7, 1.6, 'wall-3', 'roof-1', 'gable', true],
  [-4.4, -8.6, 0.15, 1.5, 2.3, 1.4, 'wall-2', 'roof-2', 'gable', false],
  [7.2, -6.0, -0.4, 1.4, 1.9, 1.4, 'wall-1', 'roof-3', 'gable', false],
  [-9.2, -2.2, 0.5, 1.3, 1.7, 1.3, 'wall-3', 'roof-2', 'gable', false],
];

// Low things in the front, with the room each one needs
const PARK: { parts: Part[]; x: number; z: number; turn: number; room: number }[] = [
  { parts: pond(), x: 0.5, z: 2.1, turn: 0.2, room: 1.4 },
  { parts: cart(), x: -2.4, z: 6.9, turn: 0.35, room: 0.9 },
  { parts: bench(), x: -5.6, z: 5.6, turn: 0.45, room: 0.7 },
  { parts: bench(), x: 4.7, z: 4.4, turn: -0.4, room: 0.7 },
  { parts: bench(), x: 0.4, z: 7.4, turn: 0.05, room: 0.7 },
];

/** The island, the houses and the trees as one list of parts. Phones get fewer of them. */
export function cityParts(light: boolean): Part[] {
  const houses = HOUSES.filter((row) => !light || row[9]);
  const parts: Part[] = [
    // The island: grass on top, soil below, both a little rounded
    { shape: tube(ISLAND_RADIUS, ISLAND_RADIUS + 0.12, 0.3, 72), color: 'grass', at: [0, -0.15, 0] },
    { shape: tube(ISLAND_RADIUS + 0.12, ISLAND_RADIUS + 0.02, 0.35, 72), color: 'leaf', at: [0, -0.47, 0] },
    { shape: tube(ISLAND_RADIUS + 0.02, ISLAND_RADIUS - 0.9, 1.5, 72), color: 'soil', at: [0, -1.39, 0] },
    ...place(restaurant(), RESTAURANT.x, RESTAURANT.z),
    ...place(home(), HOME.x, HOME.z),
    // Small paths from both doors to the road
    { shape: box(0.7, 0.06, 1.2, 0.03), color: 'road', at: [HOME.x + 0.5, 0, HOME.z + 1.7] },
    { shape: box(3.3, 0.06, 1.4, 0.03), color: 'road', at: [RESTAURANT.x, 0, RESTAURANT.z + 1.7] },
    ...houses.flatMap(([x, z, turn, w, h, d, wall, roof, kind]) => place(building(w, h, d, wall, roof, kind), x, z, turn)),
    ...PARK.flatMap(({ parts: things, x, z, turn }) => place(things, x, z, turn)),
  ];

  const random = repeatableRandom(11);
  const wanted = light ? 34 : 78;
  const taken: { x: number; z: number; room: number }[] = [
    { ...RESTAURANT, z: RESTAURANT.z + 0.4, room: 2.7 },
    { ...HOME, z: HOME.z + 0.5, room: 2.2 },
    ...houses.map(([x, z, , w]) => ({ x, z, room: w * 0.75 + 0.35 })),
    ...PARK,
  ];
  for (let tries = 0, planted = 0; planted < wanted && tries < 3000; tries++) {
    const angle = random() * Math.PI * 2;
    const distance = Math.sqrt(random()) * (ISLAND_RADIUS - 0.7);
    const [x, z] = [Math.cos(angle) * distance, Math.sin(angle) * distance];
    if (taken.some((t) => Math.hypot(t.x - x, t.z - z) < t.room + 0.35)) continue;
    const toRoad = distanceToRoad(x, z);
    if (toRoad < 0.95) continue;
    // Nothing tall near the road or in the front, so that no tree hides the rider or a door.
    const pick = random();
    const low = toRoad < 1.5 || z > 1.2;
    const plant = low
      ? pick < 0.45 ? bush() : flowers(['orange', 'yellow', 'roof-2', 'milk'][Math.floor(random() * 4)]!)
      : pick < 0.6 ? roundTree(pick < 0.35 ? 'leaf' : 'leaf-light') : pointedTree();
    parts.push(...place(plant, x, z, random() * 6, 0.8 + random() * 0.6));
    taken.push({ x, z, room: 0.35 });
    planted++;
  }
  return parts;
}

/** mulberry32, a well-known tiny generator: the same seed always gives the same numbers. */
export function repeatableRandom(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

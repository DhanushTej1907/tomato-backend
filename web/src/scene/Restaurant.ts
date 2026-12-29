import { ball, box, halfBall, ring, tube, type Part } from './parts';

/** The kitchen: a striped awning and a huge noodle bowl on the roof. Its front looks towards +z. */
export function restaurant(): Part[] {
  const parts: Part[] = [
    { shape: box(3.6, 2.2, 2.3, 0.22), color: 'wall-1', at: [0, 0.98, 0] },
    { shape: box(3.85, 0.3, 2.55, 0.14), color: 'orange', at: [0, 2.12, 0] },
    // Door
    { shape: box(0.7, 1.3, 0.12, 0.06), color: 'roof-2', at: [1.1, 0.62, 1.14] },
    { shape: ball(0.06), color: 'yellow', at: [0.86, 0.62, 1.23] },
    // Big window with a counter: the order waits here
    { shape: box(1.85, 0.85, 0.1, 0.08), color: 'yellow', at: [-0.5, 1.02, 1.14] },
    { shape: box(2.1, 0.14, 0.5, 0.06), color: 'trunk', at: [-0.5, 0.54, 1.3] },
    { shape: box(1.9, 0.5, 0.14, 0.05), color: 'peach-deep', at: [-0.5, 0.25, 1.18] },
    // The cook behind the window
    { shape: ball(0.19), color: 'wall-4', at: [-0.95, 0.98, 1.16] },
    { shape: tube(0.2, 0.16, 0.2), color: 'milk', at: [-0.95, 1.2, 1.16] },
  ];

  // Awning: stripes side by side, tilted, each ending in a round flap
  const stripes = 8;
  const width = 3.7 / stripes;
  for (let i = 0; i < stripes; i++) {
    const x = -1.85 + width * (i + 0.5);
    const stripe = i % 2 ? 'milk' : 'orange';
    parts.push({ shape: box(width, 0.1, 0.85, 0.04), color: stripe, at: [x, 1.72, 1.45], turn: [0.42, 0, 0] });
    parts.push({ shape: ball(width / 2), color: stripe, at: [x, 1.52, 1.84], scale: [1, 0.8, 0.3] });
  }

  // The bowl
  parts.push(
    { shape: tube(0.42, 0.55, 0.2), color: 'milk', at: [0, 2.36, 0] },
    { shape: halfBall(1.05), color: 'roof-2', at: [0, 3.36, 0] },
    { shape: ring(1.05, 0.09), color: 'milk', at: [0, 3.36, 0], turn: [Math.PI / 2, 0, 0] },
    { shape: tube(0.98, 0.98, 0.06), color: 'roof-3', at: [0, 3.32, 0] },
    { shape: ring(0.55, 0.13), color: 'yellow', at: [-0.12, 3.4, 0.1], turn: [Math.PI / 2, 0, 0] },
    { shape: ring(0.3, 0.13), color: 'yellow', at: [0.18, 3.5, 0.15], turn: [Math.PI / 2.3, 0.2, 0] },
    { shape: ball(0.24), color: 'milk', at: [0.5, 3.42, -0.3], scale: [1, 0.6, 1] },
    { shape: ball(0.12), color: 'orange', at: [0.5, 3.54, -0.27] },
    { shape: ball(0.16), color: 'leaf', at: [-0.5, 3.45, -0.35] },
    { shape: ball(0.13), color: 'leaf', at: [-0.3, 3.47, -0.5] },
    { shape: tube(0.05, 0.05, 2.1, 10), color: 'trunk', at: [0.65, 3.95, 0.1], turn: [0, 0.2, -0.75] },
    { shape: tube(0.05, 0.05, 2.1, 10), color: 'trunk', at: [0.72, 3.9, 0.32], turn: [0.1, 0.2, -0.88] },
  );

  // Two stools and a menu board in front
  for (const x of [-1.2, -0.45]) {
    parts.push({ shape: tube(0.2, 0.2, 0.09), color: 'orange', at: [x, 0.42, 1.85] });
    parts.push({ shape: tube(0.05, 0.09, 0.42, 10), color: 'trunk', at: [x, 0.2, 1.85] });
  }
  parts.push({ shape: box(0.5, 0.7, 0.08, 0.04), color: 'trunk', at: [1.85, 0.36, 1.5], turn: [-0.2, -0.3, 0] });
  parts.push({ shape: box(0.38, 0.5, 0.06, 0.03), color: 'milk', at: [1.84, 0.4, 1.55], turn: [-0.2, -0.3, 0] });
  return parts;
}

/** The paper bag that travels from the counter to the door. */
export function foodBag(): Part[] {
  return [
    { shape: box(0.34, 0.4, 0.24, 0.04), color: 'peach-deep', at: [0, 0.2, 0] },
    { shape: box(0.36, 0.08, 0.26, 0.03), color: 'orange', at: [0, 0.4, 0] },
    { shape: ball(0.08), color: 'orange', at: [0, 0.2, 0.12], scale: [1, 1, 0.3] },
  ];
}

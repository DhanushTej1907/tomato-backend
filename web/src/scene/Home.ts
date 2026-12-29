import { ball, box, gable, tube, type Part } from './parts';

/** The customer's home. Its front looks towards +z. The lit window is a mesh of its own (City.tsx). */
export function home(): Part[] {
  return [
    { shape: box(2.3, 1.9, 2.0, 0.2), color: 'wall-1', at: [0, 0.8, 0] },
    { shape: gable(2.8, 1.35, 2.4), color: 'roof-1', at: [0, 1.68, 0] },
    { shape: box(0.34, 0.9, 0.34, 0.06), color: 'wall-4', at: [0.72, 2.6, -0.3] },
    { shape: box(0.44, 0.12, 0.44, 0.05), color: 'roof-2', at: [0.72, 3.05, -0.3] },
    // Door with a round top, a step and a small lamp
    { shape: box(0.62, 1.0, 0.12, 0.06), color: 'orange', at: [0.5, 0.52, 1.0] },
    { shape: tube(0.31, 0.31, 0.12), color: 'orange', at: [0.5, 1.02, 1.0], turn: [Math.PI / 2, 0, 0] },
    { shape: ball(0.05), color: 'yellow', at: [0.3, 0.58, 1.09] },
    { shape: box(1.0, 0.16, 0.55, 0.06), color: 'peach-deep', at: [0.5, 0.06, 1.25] },
    { shape: ball(0.09), color: 'yellow', at: [0.97, 1.15, 1.06] },
    // Window frame and flower box
    { shape: box(0.86, 0.8, 0.08, 0.05), color: 'milk', at: [-0.52, 1.02, 0.99] },
    { shape: box(0.9, 0.18, 0.24, 0.05), color: 'trunk', at: [-0.52, 0.55, 1.1] },
    { shape: ball(0.11), color: 'roof-2', at: [-0.78, 0.69, 1.12] },
    { shape: ball(0.11), color: 'yellow', at: [-0.53, 0.71, 1.12] },
    { shape: ball(0.11), color: 'roof-2', at: [-0.28, 0.69, 1.12] },
    // Round window in the roof
    { shape: tube(0.24, 0.24, 0.1), color: 'milk', at: [0, 2.12, 1.2], turn: [Math.PI / 2, 0, 0] },
    { shape: tube(0.17, 0.17, 0.12), color: 'window', at: [0, 2.12, 1.21], turn: [Math.PI / 2, 0, 0] },
    // Letter box
    { shape: tube(0.04, 0.04, 0.6, 8), color: 'trunk', at: [1.45, 0.28, 1.35] },
    { shape: box(0.26, 0.22, 0.36, 0.08), color: 'orange', at: [1.45, 0.62, 1.35] },
  ];
}

/** The speech bubble with the order in it. */
export function orderBubble(): Part[] {
  return [
    { shape: box(1.7, 1.25, 0.3, 0.15), color: 'milk', at: [0, 0.95, 0] },
    { shape: box(0.34, 0.34, 0.2, 0.05), color: 'milk', at: [-0.3, 0.33, 0], turn: [0, 0, Math.PI / 4] },
    // A burger
    { shape: ball(0.42), color: 'roof-3', at: [0, 1.02, 0.17], scale: [1, 0.72, 0.35] },
    { shape: box(0.92, 0.1, 0.2, 0.05), color: 'leaf', at: [0, 0.98, 0.24] },
    { shape: box(0.86, 0.14, 0.22, 0.06), color: 'trunk', at: [0, 0.87, 0.24] },
    { shape: box(0.84, 0.18, 0.22, 0.08), color: 'roof-3', at: [0, 0.71, 0.24] },
  ];
}

import { ball, box, ring, tube, type Part } from './parts';

/** The rider on the scooter. The scooter drives towards +z. */
export function scooter(): Part[] {
  const wheel = (z: number): Part[] => [
    { shape: ring(0.19, 0.085), color: 'brown', at: [0, 0.27, z], turn: [0, Math.PI / 2, 0] },
    { shape: tube(0.12, 0.12, 0.12, 16), color: 'milk', at: [0, 0.27, z], turn: [0, 0, Math.PI / 2] },
  ];
  return [
    ...wheel(0.62),
    ...wheel(-0.55),
    // Body
    { shape: box(0.36, 0.14, 0.8, 0.06), color: 'orange', at: [0, 0.34, 0.08] },
    { shape: box(0.44, 0.44, 0.72, 0.18), color: 'orange', at: [0, 0.52, -0.42] },
    { shape: box(0.36, 0.13, 0.62, 0.06), color: 'brown', at: [0, 0.77, -0.32] },
    { shape: box(0.48, 0.72, 0.14, 0.07), color: 'orange', at: [0, 0.66, 0.5], turn: [-0.22, 0, 0] },
    { shape: box(0.3, 0.1, 0.42, 0.05), color: 'orange', at: [0, 0.5, 0.64] },
    { shape: tube(0.035, 0.035, 0.42, 8), color: 'milk', at: [0, 1.0, 0.42], turn: [-0.22, 0, 0] },
    { shape: tube(0.035, 0.035, 0.66, 8), color: 'brown', at: [0, 1.13, 0.38], turn: [0, 0, Math.PI / 2] },
    { shape: ball(0.11), color: 'yellow', at: [0, 1.0, 0.5] },
    // Delivery box
    { shape: box(0.64, 0.58, 0.56, 0.1), color: 'yellow', at: [0, 1.06, -0.86] },
    { shape: box(0.68, 0.1, 0.6, 0.05), color: 'orange', at: [0, 1.36, -0.86] },
    { shape: ball(0.14), color: 'orange', at: [0, 1.06, -1.13], scale: [1, 1, 0.25] },
    // Rider: legs, body, arms, head, helmet
    { shape: box(0.15, 0.17, 0.46, 0.07), color: 'brown', at: [0.13, 0.84, -0.02] },
    { shape: box(0.15, 0.17, 0.46, 0.07), color: 'brown', at: [-0.13, 0.84, -0.02] },
    { shape: box(0.15, 0.44, 0.16, 0.07), color: 'brown', at: [0.15, 0.6, 0.2] },
    { shape: box(0.15, 0.44, 0.16, 0.07), color: 'brown', at: [-0.15, 0.6, 0.2] },
    { shape: box(0.42, 0.62, 0.32, 0.14), color: 'roof-2', at: [0, 1.18, -0.24], turn: [0.1, 0, 0] },
    { shape: box(0.12, 0.13, 0.56, 0.06), color: 'roof-2', at: [0.26, 1.24, 0.08], turn: [0.22, 0, 0] },
    { shape: box(0.12, 0.13, 0.56, 0.06), color: 'roof-2', at: [-0.26, 1.24, 0.08], turn: [0.22, 0, 0] },
    { shape: ball(0.075), color: 'wall-4', at: [0.27, 1.17, 0.36] },
    { shape: ball(0.075), color: 'wall-4', at: [-0.27, 1.17, 0.36] },
    { shape: ball(0.22), color: 'wall-4', at: [0, 1.66, -0.18] },
    { shape: ball(0.28), color: 'orange', at: [0, 1.73, -0.22], scale: [1, 0.92, 1.05] },
    { shape: box(0.34, 0.12, 0.1, 0.05), color: 'brown', at: [0, 1.68, 0.04] },
    { shape: box(0.09, 0.05, 0.5, 0.02), color: 'milk', at: [0, 1.985, -0.24] },
  ];
}

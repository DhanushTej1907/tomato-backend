import { ball, box, tube, type Part } from './parts';

// Low things for the front of the island. They must not hide the rider, who is behind them.

export function pond(): Part[] {
  const stones: Part[] = Array.from({ length: 11 }, (_, i) => {
    const angle = (i / 11) * Math.PI * 2;
    return { shape: ball(0.17), color: i % 3 ? 'wall-1' : 'peach-deep', at: [Math.cos(angle) * 1.12, 0.03, Math.sin(angle) * 0.86], scale: [1.2, 0.7, 1] };
  });
  return [
    { shape: tube(1, 1, 0.06, 40), color: 'window', at: [0, 0.02, 0], scale: [1.15, 1, 0.88] },
    ...stones,
    // A duck
    { shape: ball(0.16), color: 'yellow', at: [0.2, 0.14, 0.1], scale: [1.35, 0.85, 1] },
    { shape: ball(0.11), color: 'yellow', at: [0.36, 0.31, 0.1] },
    { shape: box(0.11, 0.04, 0.08, 0.02), color: 'orange', at: [0.48, 0.3, 0.1] },
    { shape: tube(0.18, 0.18, 0.03, 14), color: 'leaf', at: [-0.5, 0.06, -0.2] },
    { shape: tube(0.12, 0.12, 0.03, 14), color: 'leaf', at: [-0.3, 0.06, 0.35] },
  ];
}

export function bench(): Part[] {
  return [
    { shape: box(1, 0.08, 0.34, 0.03), color: 'orange', at: [0, 0.32, 0] },
    { shape: box(1, 0.26, 0.07, 0.03), color: 'orange', at: [0, 0.55, -0.17], turn: [-0.15, 0, 0] },
    { shape: box(0.08, 0.32, 0.3, 0.03), color: 'trunk', at: [-0.38, 0.15, 0] },
    { shape: box(0.08, 0.32, 0.3, 0.03), color: 'trunk', at: [0.38, 0.15, 0] },
  ];
}

export function flowers(petals: string): Part[] {
  return [[0, 0], [0.24, 0.12], [-0.2, 0.16], [0.06, -0.22]].flatMap(([x, z]): Part[] => [
    { shape: tube(0.02, 0.02, 0.24, 6), color: 'leaf', at: [x!, 0.1, z!] },
    { shape: ball(0.08), color: petals, at: [x!, 0.24, z!], scale: [1, 0.7, 1] },
  ]);
}

/** An ice cream cart under an umbrella */
export function cart(): Part[] {
  return [
    { shape: box(0.95, 0.5, 0.55, 0.12), color: 'milk', at: [0, 0.5, 0] },
    { shape: box(1.0, 0.12, 0.6, 0.05), color: 'orange', at: [0, 0.76, 0] },
    { shape: tube(0.18, 0.18, 0.08, 18), color: 'roof-2', at: [-0.28, 0.18, 0.28], turn: [Math.PI / 2, 0, 0] },
    { shape: tube(0.18, 0.18, 0.08, 18), color: 'roof-2', at: [0.28, 0.18, 0.28], turn: [Math.PI / 2, 0, 0] },
    { shape: tube(0.03, 0.03, 1.2, 8), color: 'trunk', at: [0, 1.3, 0] },
    { shape: tube(0.06, 0.85, 0.32, 8), color: 'yellow', at: [0, 1.85, 0] },
    { shape: ball(0.08), color: 'orange', at: [0, 2.03, 0] },
  ];
}

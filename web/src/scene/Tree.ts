import { ball, cone, tube, type Part } from './parts';

export function roundTree(leaf = 'leaf'): Part[] {
  return [
    { shape: tube(0.08, 0.12, 0.7, 10), color: 'trunk', at: [0, 0.32, 0] },
    { shape: ball(0.5), color: leaf, at: [0, 1.0, 0] },
    { shape: ball(0.34), color: leaf, at: [0.3, 0.8, 0.12] },
    { shape: ball(0.3), color: leaf, at: [-0.28, 0.86, 0.08] },
  ];
}

export function pointedTree(leaf = 'leaf-light'): Part[] {
  return [
    { shape: tube(0.08, 0.11, 0.5, 10), color: 'trunk', at: [0, 0.22, 0] },
    { shape: cone(0.52, 0.9), color: leaf, at: [0, 0.8, 0] },
    { shape: cone(0.4, 0.8), color: leaf, at: [0, 1.25, 0] },
  ];
}

export function bush(): Part[] {
  return [
    { shape: ball(0.26), color: 'leaf', at: [0, 0.14, 0] },
    { shape: ball(0.2), color: 'leaf-light', at: [0.25, 0.1, 0.06] },
  ];
}

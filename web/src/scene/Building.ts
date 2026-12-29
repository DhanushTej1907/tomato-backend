import { box, gable, tube, type Part } from './parts';

export type RoofKind = 'gable' | 'flat' | 'round';

/** A friendly block with a roof, a door and rows of windows on the front and the sides. */
export function building(w: number, h: number, d: number, wall: string, roof: string, kind: RoofKind): Part[] {
  const parts: Part[] = [
    { shape: box(w, h + 0.2, d, 0.18), color: wall, at: [0, h / 2 - 0.1, 0] },
    { shape: box(0.42, 0.72, 0.1, 0.05), color: 'roof-2', at: [0, 0.34, d / 2] },
  ];

  if (kind === 'gable') {
    parts.push({ shape: gable(w + 0.25, w * 0.55, d + 0.3), color: roof, at: [0, h - 0.06, 0] });
    parts.push({ shape: box(0.26, 0.7, 0.26, 0.05), color: 'wall-1', at: [w * 0.26, h + w * 0.42, -d * 0.2] });
  } else if (kind === 'flat') {
    parts.push({ shape: box(w + 0.22, 0.26, d + 0.22, 0.12), color: roof, at: [0, h, 0] });
    parts.push({ shape: tube(0.3, 0.3, 0.42), color: 'wall-1', at: [-w * 0.2, h + 0.32, -d * 0.12] });
    parts.push({ shape: tube(0.36, 0.36, 0.1), color: 'roof-2', at: [-w * 0.2, h + 0.56, -d * 0.12] });
  } else {
    parts.push({ shape: tube(w * 0.42, w * 0.5, 0.3), color: roof, at: [0, h + 0.1, 0] });
    parts.push({ shape: tube(w * 0.12, w * 0.4, 0.4), color: roof, at: [0, h + 0.42, 0] });
  }

  const floors = Math.max(1, Math.floor((h - 0.75) / 0.75));
  for (let floor = 0; floor < floors; floor++) {
    const y = 1.18 + floor * 0.75;
    if (y > h - 0.25) break;
    for (const side of [-1, 1]) {
      parts.push({ shape: box(0.36, 0.42, 0.08, 0.04), color: 'window', at: [side * w * 0.25, y, d / 2] });
      parts.push({ shape: box(0.08, 0.42, 0.36, 0.04), color: 'window', at: [side * (w / 2), y, d * 0.2] });
      parts.push({ shape: box(0.08, 0.42, 0.36, 0.04), color: 'window', at: [side * (w / 2), y, -d * 0.22] });
    }
  }
  return parts;
}

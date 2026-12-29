import { useMemo } from 'react';
import type { ThreeElements } from '@react-three/fiber';
import { mergeParts, type Part } from './parts';

/** Draws a list of parts as one mesh. `parts` must be a constant, or it is rebuilt on every draw. */
export function Model({ parts, ...rest }: { parts: Part[] } & Omit<ThreeElements['mesh'], 'geometry' | 'material'>) {
  const geometry = useMemo(() => mergeParts(parts), [parts]);
  return (
    <mesh geometry={geometry} castShadow receiveShadow {...rest}>
      <meshLambertMaterial vertexColors />
    </mesh>
  );
}

// The 3D canvas. This file and everything it needs (Three.js) is a download of its own, loaded
// only after the page is visible: see CityStage.tsx.
import { useEffect, useState, type RefObject } from 'react';
import { PerformanceMonitor } from '@react-three/drei';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { City } from './City';

interface Props {
  progress: RefObject<number>;
  /** Upright screen: the camera stands further away. */
  tall: boolean;
  /** Small device: fewer things, no moving shadows, less sharp. */
  light: boolean;
  /** false: off screen or in a hidden tab, so draw nothing. */
  active: boolean;
  onReady: () => void;
  onLost: () => void;
}

export default function CityCanvas({ progress, tall, light, active, onReady, onLost }: Props) {
  // Sharpness: how many real pixels are drawn per page pixel. More looks sharper but costs time.
  const sharpest = Math.min(window.devicePixelRatio, light ? 1.5 : 1.75);
  const [sharpness, setSharpness] = useState(sharpest);

  return (
    <Canvas
      flat // show the theme's colours as they are, without a film look
      shadows="percentage"
      dpr={sharpness}
      frameloop={active ? 'always' : 'never'}
      camera={{ fov: 30, near: 1, far: 140 }}
      gl={{ alpha: true, antialias: true, powerPreference: 'high-performance' }}
      style={{ pointerEvents: 'none' }}
      aria-hidden="true"
    >
      {/* Too few pictures per second? Then draw less sharply. */}
      <PerformanceMonitor onChange={({ factor }) => setSharpness(Math.max(0.8, sharpest * (0.5 + 0.5 * factor)))} factor={1} />
      <Setup light={light} onReady={onReady} onLost={onLost} />
      <City progress={progress} tall={tall} light={light} />
    </Canvas>
  );
}

function Setup({ light, onReady, onLost }: Pick<Props, 'light' | 'onReady' | 'onLost'>) {
  const gl = useThree((state) => state.gl);
  const [frames] = useState({ count: 0 });

  useEffect(() => {
    // The browser may take the graphics card away, for example when memory is short.
    gl.domElement.addEventListener('webglcontextlost', onLost);
    return () => gl.domElement.removeEventListener('webglcontextlost', onLost);
  }, [gl, onLost]);

  useFrame(() => {
    frames.count++;
    // Phones draw the shadows once, for the houses and trees, and then keep them.
    if (light && frames.count === 2) gl.shadowMap.autoUpdate = false;
    // The first picture is the slow one. Only then swap the still picture for the 3D.
    if (frames.count === 3) onReady();
  });
  return null;
}

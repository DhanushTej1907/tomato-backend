// Everything that is visible in 3D. useFrame() runs before every picture that is drawn, up to
// 60 times a second or more, and moves things a little.
import { useEffect, useMemo, useRef, type RefObject } from 'react';
import { useFrame } from '@react-three/fiber';
import {
  CanvasTexture,
  MathUtils,
  Object3D,
  TubeGeometry,
  CatmullRomCurve3,
  Vector3,
  type Group,
  type InstancedMesh,
  type Mesh,
  type MeshBasicMaterial,
  type PerspectiveCamera,
} from 'three';
import { cityParts, HOME, repeatableRandom, RESTAURANT } from './cityPlan';
import { orderBubble } from './Home';
import { Model } from './Model';
import { color } from './palette';
import { ball, type Part } from './parts';
import { HOME_STOP, RESTAURANT_STOP, road, strip } from './path';
import { foodBag } from './Restaurant';
import { scooter } from './Scooter';
import { shotFor } from './shots';
import * as story from './story';

const { damp } = MathUtils;

interface Props {
  progress: RefObject<number>;
  tall: boolean;
  light: boolean;
}

export function City({ progress, tall, light }: Props) {
  const world = useRef<Group>(null);
  // Shared by the pieces below: the scroll progress made smooth, and where the rider is.
  const smooth = useRef(progress.current);
  const riderU = useRef(progress.current > 0.35 ? story.riderPosition(progress.current) : 0.12);
  const parts = useMemo(() => cityParts(light), [light]);

  useFrame((state, dt) => {
    const step = Math.min(dt, 0.1); // after a pause, do not jump
    smooth.current = damp(smooth.current, progress.current, 6, step);
    moveRider(riderU, smooth.current, step);

    const p = smooth.current;
    const calm = 1 - MathUtils.smoothstep(p, 0, 0.8); // the floating is for the hero only
    const time = state.clock.elapsedTime;
    const group = world.current!;
    group.position.y = Math.sin(time * 0.8) * 0.18 * calm;
    group.rotation.y = damp(group.rotation.y, mouse.x * 0.16 * calm, 3, step);
    group.rotation.x = damp(group.rotation.x, mouse.y * 0.06 * calm, 3, step);

    const camera = state.camera as PerspectiveCamera;
    const { from, lookAt, shiftX, shiftY } = shotFor(p, riderU.current, tall);
    // The shots are made for these two screen shapes. On a narrower one the camera steps back.
    const { width, height } = state.size;
    const stepBack = MathUtils.clamp((tall ? 0.462 : 1.6) / (width / height), 1, 1.8);
    camera.position.copy(lookAt).lerp(from, stepBack);
    // Close up, the mouse moves the camera a little instead of the city.
    camera.position.x += mouse.x * 0.25 * (1 - calm);
    camera.lookAt(lookAt);
    camera.setViewOffset(width, height, -shiftX * width, -shiftY * height, width, height);
  });

  return (
    <>
      <hemisphereLight args={[color('milk'), color('peach'), 2.3]} />
      <directionalLight
        position={[-7, 13, 9]}
        intensity={1.9}
        color="#fff0d6"
        castShadow
        shadow-mapSize={light ? 1024 : 2048}
        shadow-bias={-0.0004}
        shadow-normalBias={0.04}
        shadow-camera-left={-12}
        shadow-camera-right={12}
        shadow-camera-top={12}
        shadow-camera-bottom={-12}
      />
      <Mouse />
      <group ref={world}>
        <Model parts={parts} />
        <Road smooth={smooth} />
        <Rider u={riderU} castShadow={!light} />
        <OrderBubble smooth={smooth} />
        <HomeLight smooth={smooth} />
        <Bag smooth={smooth} />
        <Steam />
        <Confetti smooth={smooth} />
        <Clouds />
      </group>
      <TableShadow />
    </>
  );
}

/** In the hero the rider goes round and round. In the story the scroll position decides. */
function moveRider(u: RefObject<number>, p: number, step: number) {
  if (story.isHero(p)) {
    u.current = (u.current + step * 0.035) % 1;
    return;
  }
  const target = story.riderPosition(p);
  // The shortest way round: 0.95 and 0.05 are close to each other.
  const difference = ((((target - u.current) % 1) + 1.5) % 1) - 0.5;
  u.current = (u.current + difference * (1 - Math.exp(-7 * step)) + 1) % 1;
}

// The mouse, from -1 to 1. Listening on the window works although the text lies on top.
const mouse = { x: 0, y: 0 };
function Mouse() {
  useEffect(() => {
    function follow(event: PointerEvent) {
      if (event.pointerType !== 'mouse') return; // a finger scrolls, it does not point
      mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
      mouse.y = (event.clientY / window.innerHeight) * 2 - 1;
    }
    window.addEventListener('pointermove', follow, { passive: true });
    return () => window.removeEventListener('pointermove', follow);
  }, []);
  return null;
}

function Road({ smooth }: { smooth: RefObject<number> }) {
  const routeLength = HOME_STOP - RESTAURANT_STOP;
  const shapes = useMemo(() => {
    const points = Array.from({ length: 80 }, (_, i) => road.getPointAt(RESTAURANT_STOP + (routeLength * i) / 79));
    return {
      road: strip(0, 1, 1.15),
      glow: strip(RESTAURANT_STOP, HOME_STOP, 1.0, 200),
      innerGlow: strip(RESTAURANT_STOP, HOME_STOP, 0.6, 200),
      line: new TubeGeometry(new CatmullRomCurve3(points), 200, 0.12, 10),
    };
  }, [routeLength]);
  const shown = useRef(1);
  const dots = useRef<InstancedMesh>(null);
  const glow = useRef<MeshBasicMaterial>(null);

  useFrame((state, dt) => {
    shown.current = damp(shown.current, story.routeShown(smooth.current), 8, Math.min(dt, 0.1));
    // Draw only the first part of each shape. The +1 avoids asking for zero triangles.
    for (const shape of [shapes.glow, shapes.innerGlow, shapes.line]) {
      const step = shape.index!.count / 200;
      shape.setDrawRange(0, Math.round(shown.current * 200) * step);
    }
    glow.current!.opacity = 0.3 + Math.sin(state.clock.elapsedTime * 2.4) * 0.08;
    // Yellow dots that run along the route
    for (let i = 0; i < DOTS; i++) {
      const along = (i / DOTS + state.clock.elapsedTime * 0.07) % 1;
      road.getPointAt(RESTAURANT_STOP + routeLength * along, helper.position);
      helper.position.y = 0.17;
      helper.rotation.set(0, 0, 0);
      helper.scale.setScalar(along < shown.current - 0.02 ? 1 : 0);
      helper.updateMatrix();
      dots.current!.setMatrixAt(i, helper.matrix);
    }
    dots.current!.instanceMatrix.needsUpdate = true;
  });

  return (
    <>
      <mesh geometry={shapes.road} position-y={0.02} receiveShadow>
        <meshLambertMaterial color={color('road')} />
      </mesh>
      <mesh geometry={shapes.glow} position-y={0.035}>
        <meshBasicMaterial ref={glow} color={color('orange')} transparent depthWrite={false} />
      </mesh>
      <mesh geometry={shapes.innerGlow} position-y={0.045}>
        <meshBasicMaterial color={color('orange-bright')} transparent opacity={0.45} depthWrite={false} />
      </mesh>
      <mesh geometry={shapes.line} position-y={0.06}>
        <meshBasicMaterial color={color('orange')} />
      </mesh>
      <instancedMesh ref={dots} args={[undefined, undefined, DOTS]} frustumCulled={false}>
        <sphereGeometry args={[0.1, 12, 8]} />
        <meshBasicMaterial color={color('yellow')} />
      </instancedMesh>
    </>
  );
}
const DOTS = 9;
/** Used to work out positions, never drawn. */
const helper = new Object3D();

const SCOOTER = scooter();
function Rider({ u, castShadow }: { u: RefObject<number>; castShadow: boolean }) {
  const group = useRef<Group>(null);
  const body = useRef<Mesh>(null);
  const ahead = useMemo(() => new Vector3(), []);
  const before = useRef(u.current);

  useFrame((state, dt) => {
    const now = u.current;
    road.getPointAt(now, group.current!.position);
    // The orange line is under the wheels, so stand on top of it.
    group.current!.position.y = 0.05;
    road.getTangentAt(now, ahead);
    const heading = Math.atan2(ahead.x, ahead.z);
    group.current!.rotation.y = heading;

    // Lean into bends, and bounce a little while driving.
    road.getTangentAt((now + 0.015) % 1, ahead);
    const bend = MathUtils.euclideanModulo(Math.atan2(ahead.x, ahead.z) - heading + Math.PI, Math.PI * 2) - Math.PI;
    const speed = Math.min(1, Math.abs(now - before.current) / Math.max(dt, 0.001) / 0.03);
    before.current = now;
    body.current!.rotation.z = damp(body.current!.rotation.z, -bend * 0.55 * speed, 6, dt);
    body.current!.position.y = Math.abs(Math.sin(state.clock.elapsedTime * 9)) * 0.035 * speed;
  });

  return (
    <group ref={group}>
      <group ref={body} scale={0.92}>
        <Model parts={SCOOTER} castShadow={castShadow} />
      </group>
      {/* On a phone, shadows are drawn once and cannot move, so the scooter brings its own. */}
      {!castShadow && (
        <mesh rotation-x={-Math.PI / 2} position-y={0.14} scale={[0.5, 1.1, 1]}>
          <circleGeometry args={[1, 24]} />
          <meshBasicMaterial color={color('brown')} transparent opacity={0.16} depthWrite={false} />
        </mesh>
      )}
    </group>
  );
}

const BUBBLE = orderBubble();
function OrderBubble({ smooth }: { smooth: RefObject<number> }) {
  const group = useRef<Group>(null);
  useFrame(({ clock }) => {
    pop(group.current!, story.bubble(smooth.current));
    group.current!.position.y = 1.55 + Math.sin(clock.elapsedTime * 1.8) * 0.06;
    group.current!.rotation.z = Math.sin(clock.elapsedTime * 1.3) * 0.04;
  });
  return (
    <group ref={group} position={[HOME.x + 0.15, 1.6, HOME.z + 1.75]}>
      <Model parts={BUBBLE} />
    </group>
  );
}

/** Scales something in with a small overshoot, like a toy popping up. */
function pop(object: Object3D, amount: number) {
  object.visible = amount > 0.001;
  object.scale.setScalar(amount + Math.sin(amount * Math.PI) * 0.18);
}

function HomeLight({ smooth }: { smooth: RefObject<number> }) {
  const material = useRef<MeshBasicMaterial>(null);
  const [off, on] = [color('window'), color('yellow')];
  useFrame(() => {
    material.current!.color.lerpColors(off, on, story.homeLight(smooth.current));
  });
  return (
    <mesh position={[HOME.x - 0.52, 1.02, HOME.z + 1.045]}>
      <planeGeometry args={[0.68, 0.62]} />
      <meshBasicMaterial ref={material} />
    </mesh>
  );
}

const BAG = foodBag();
const COUNTER = new Vector3(RESTAURANT.x - 0.1, 0.61, RESTAURANT.z + 1.38);
const DOORSTEP = new Vector3(HOME.x + 0.5, 0.14, HOME.z + 1.3);
function Bag({ smooth }: { smooth: RefObject<number> }) {
  const group = useRef<Group>(null);
  const start = useMemo(() => road.getPointAt(HOME_STOP).setY(1.2), []);
  useFrame(() => {
    const p = smooth.current;
    const bag = group.current!;
    if (p < 3) {
      bag.position.copy(COUNTER);
      pop(bag, story.bagOnCounter(p));
    } else {
      const jump = story.handover(p);
      bag.position.lerpVectors(start, DOORSTEP, jump);
      bag.position.y += Math.sin(jump * Math.PI) * 1.1;
      bag.rotation.y = jump * Math.PI * 2;
      pop(bag, Math.min(1, jump * 4));
    }
  });
  return (
    <group ref={group}>
      <group scale={1.35}>
        <Model parts={BAG} />
      </group>
    </group>
  );
}

const PUFFS = 5;
function Steam() {
  const puffs = useRef<InstancedMesh>(null);
  useFrame(({ clock }) => {
    for (let i = 0; i < PUFFS; i++) {
      const life = (clock.elapsedTime * 0.22 + i / PUFFS) % 1;
      helper.position.set(
        RESTAURANT.x - 0.25 + Math.sin(life * 5 + i * 2) * 0.22,
        3.7 + life * 1.9,
        RESTAURANT.z + 0.1,
      );
      helper.rotation.set(0, 0, 0);
      helper.scale.setScalar(Math.sin(life * Math.PI) * (0.14 + life * 0.18));
      helper.updateMatrix();
      puffs.current!.setMatrixAt(i, helper.matrix);
    }
    puffs.current!.instanceMatrix.needsUpdate = true;
  });
  return (
    <instancedMesh ref={puffs} args={[undefined, undefined, PUFFS]} frustumCulled={false}>
      <sphereGeometry args={[1, 14, 10]} />
      <meshLambertMaterial color={color('milk')} transparent opacity={0.9} />
    </instancedMesh>
  );
}

const PIECES = 90;
/** Thrown up at the door when the food arrives. It falls down and stays on the ground. */
function Confetti({ smooth }: { smooth: RefObject<number> }) {
  const mesh = useRef<InstancedMesh>(null);
  const age = useRef(0);
  const pieces = useMemo(() => {
    const random = repeatableRandom(5);
    const colors = ['orange', 'yellow', 'roof-2', 'leaf', 'window', 'milk'].map(color);
    return Array.from({ length: PIECES }, (_, i) => ({
      angle: random() * Math.PI * 2,
      out: 0.5 + random() * 1.9,
      up: 3.4 + random() * 2.6,
      spin: 3 + random() * 7,
      color: colors[i % colors.length]!,
    }));
  }, []);

  useFrame((_, dt) => {
    const confetti = mesh.current!;
    age.current = story.isDelivered(smooth.current) ? age.current + Math.min(dt, 0.05) : 0;
    confetti.visible = age.current > 0;
    if (!confetti.visible || age.current > 4) return; // nothing left to move
    pieces.forEach((piece, i) => {
      const t = age.current;
      const height = 1.4 + piece.up * t - 3.2 * t * t; // thrown up, then falling
      const landed = height < 0.1;
      helper.position.set(
        HOME.x + 0.4 + Math.cos(piece.angle) * piece.out * Math.min(t, 1.8),
        Math.max(height, 0.1),
        HOME.z + 1.9 + Math.sin(piece.angle) * piece.out * 0.55 * Math.min(t, 1.8),
      );
      if (landed) helper.rotation.set(Math.PI / 2, 0, piece.angle);
      else helper.rotation.set(t * piece.spin, t * piece.spin * 0.7, piece.angle);
      helper.scale.setScalar(1);
      helper.updateMatrix();
      confetti.setMatrixAt(i, helper.matrix);
      confetti.setColorAt(i, piece.color);
    });
    confetti.instanceMatrix.needsUpdate = true;
    if (confetti.instanceColor) confetti.instanceColor.needsUpdate = true;
  });

  return (
    <instancedMesh ref={mesh} args={[undefined, undefined, PIECES]} frustumCulled={false} visible={false}>
      <boxGeometry args={[0.13, 0.09, 0.02]} />
      <meshBasicMaterial />
    </instancedMesh>
  );
}

const CLOUD: Part[] = [
  { shape: ball(0.7), color: 'milk', at: [0, 0, 0] },
  { shape: ball(0.5), color: 'milk', at: [0.75, -0.1, 0.1] },
  { shape: ball(0.45), color: 'milk', at: [-0.72, -0.12, 0] },
  { shape: ball(0.35), color: 'milk', at: [1.25, -0.22, 0] },
];
const CLOUDS: [number, number, number, number][] = [
  [-9.5, 5.6, -3, 1.05],
  [7.5, 7.2, -5, 1.2],
  [-0.5, 6.7, -8, 0.75],
];
function Clouds() {
  const group = useRef<Group>(null);
  useFrame(({ clock }) => {
    group.current!.children.forEach((cloud, i) => {
      cloud.position.x = CLOUDS[i]![0] + Math.sin(clock.elapsedTime * 0.25 + i * 2) * 0.7;
    });
  });
  return (
    <group ref={group}>
      {CLOUDS.map(([x, y, z, size]) => (
        <Model key={x} parts={CLOUD} position={[x, y, z]} scale={size} castShadow={false} receiveShadow={false} />
      ))}
    </group>
  );
}

/** The soft shadow below the island, as if it floats over a table. */
function TableShadow() {
  const texture = useMemo(() => {
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const context = canvas.getContext('2d')!;
    const fade = context.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    fade.addColorStop(0, 'rgba(173, 67, 0, 0.42)');
    fade.addColorStop(0.55, 'rgba(173, 67, 0, 0.2)');
    fade.addColorStop(1, 'rgba(173, 67, 0, 0)');
    context.fillStyle = fade;
    context.fillRect(0, 0, size, size);
    return new CanvasTexture(canvas);
  }, []);
  return (
    <mesh rotation-x={-Math.PI / 2} position-y={-4}>
      <planeGeometry args={[27, 27]} />
      <meshBasicMaterial map={texture} transparent depthWrite={false} />
    </mesh>
  );
}

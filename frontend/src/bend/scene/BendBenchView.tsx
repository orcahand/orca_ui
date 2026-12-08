// The bend bench in three.js, posed to the card under test: the far half
// eases to the card's angle, the card itself is drawn for its radius and
// angle, and each lane's tube, tendon and hanging weight follow in the lane's
// colour. Frames render on demand — while something moves or the camera is
// dragged — so the view costs nothing while a run sits idle.

import { Html, OrbitControls } from '@react-three/drei'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { type JSX, useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib'
import type { Palette } from '../../theme/palette'
import { usePalette } from '../../theme/themeStore'
import {
  type BendBench,
  type BendDirection,
  DROP_MM,
  farPoint,
  farSide,
  LANE_OFFSET_MM,
  type LaneKey,
  leadPath,
  loadBendBench,
  PIVOT,
  poseBench,
  SLED_EXPORT_MM,
  SLED_TRAVEL_MM,
  TENDON_Z,
  tendonPath,
  TUBE_RADIUS_MM,
  tubePath,
  turnOf,
} from './bendBench'
import { cardGeometry } from './cardGeometry'
import './scene.css'
import { createSweep, type Sweep } from './sweep'

export interface BendLaneView {
  // 'A' | 'B': A winds on the spool at x = −16 in the CAD, B on the one at x = +16.
  key: string
  label: string
  // CSS colour of this lane's tube, weight and label.
  color: string
  // true while lifting, false while lowering, null or undefined when idle.
  lifting?: boolean | null
}

export interface BendBenchViewProps {
  // null is the straight baseline.
  radiusMm: number | null
  // 0…90.
  angleDeg: number
  // Which way the far half is pivoted, seen from the motors looking along
  // the tendons; 'left' is the side the STEP is posed on.
  direction?: BendDirection
  // 0…48: the sled's rear edge on the deck's scale.
  sledMm?: number
  lanes: BendLaneView[]
  // px.
  height?: number
}

const MM = 0.001
const UP = new THREE.Vector3(0, 0, 1)
const TENDON_RADIUS_MM = 0.6
// Easing rates, 1/s: the pose settles in about half a second, a weight in one.
const POSE_RATE = 7
const LIFT_RATE = 3.5
// A weight hangs with its top at `hang` and rises by `rise` while lifting.
const WEIGHT = { radius: 11, body: 28, shoulder: 6, hang: -30, rise: 22 }
// The radius of the bend the far half eases through when no card is set.
const IDLE_RADIUS_MM = 30
// How far the far half reaches from the pivot, for framing every pose.
const REACH_MM = 186
// Canvas kept clear around the model for the chips, and the camera
// distances (m) the fit searches between.
const CHIP_ROOM_PX = { side: 96, top: 44, bottom: 8 }
const FIT_RANGE = { near: 0.4, far: 5 }
// A chip's distance from its anchor; scene.css offsets the chips by the same.
const CHIP_GAP_PX = 10
// The camera looks from behind the motors, off to the +X side and above.
const VIEW = { azimuth: 30, elevation: 46 }
// The card's chip sits this far outside the bend, the lanes' past the drop.
const CARD_CHIP_MM = 62
const LANES_CHIP_MM = DROP_MM + 16

const isLane = (key: string): key is LaneKey => key in LANE_OFFSET_MM

// Any CSS colour — a var(), hsl() with spaces — as the rgb() three.js reads.
function resolveColor(css: string): string {
  const probe = document.createElement('span')
  probe.style.color = css
  document.body.appendChild(probe)
  const rgb = getComputedStyle(probe).color
  probe.remove()
  return rgb
}

// Frame tones between the scene's ground and its ink: the parts that move
// are a step darker than the base, and the card stays close to the ground so
// the lane colours stand out on it in either theme.
function frameTones(palette: Palette) {
  const ground = new THREE.Color(palette.scene.bg)
  const ink = new THREE.Color(palette.muted)
  const mix = (t: number) => ground.clone().lerp(ink, t)
  return palette.name === 'dark'
    ? { fixed: mix(0.34), far: mix(0.5), sled: mix(0.66), card: mix(0.1), edge: mix(0.85) }
    : { fixed: mix(0.2), far: mix(0.34), sled: mix(0.5), card: mix(0), edge: mix(0.7) }
}

// CAD millimetres (Z up) to the scene's metres (Y up).
const fromCad = (p: THREE.Vector3) => new THREE.Vector3(p.x, p.z, -p.y).multiplyScalar(MM)

// Points bounding everything the view can show: the base, the far half
// swept through ±90°, and the weights below it.
function envelope(): THREE.Vector3[] {
  const points = [
    new THREE.Vector3(-115, 35, 0),
    new THREE.Vector3(-55, 0, 0),
    new THREE.Vector3(50, 0, 0),
    new THREE.Vector3(-50, 60, 80),
    new THREE.Vector3(50, 60, 80),
  ]
  for (let turn = -90; turn <= 90; turn += 15) {
    points.push(
      farPoint(0, turn, REACH_MM, 0),
      farPoint(0, turn, REACH_MM, 72),
      farPoint(0, turn, REACH_MM, WEIGHT.hang - WEIGHT.shoulder - WEIGHT.body),
    )
  }
  return points.map(fromCad)
}

function Fit() {
  const camera = useThree((s) => s.camera) as THREE.PerspectiveCamera
  const size = useThree((s) => s.size)
  const invalidate = useThree((s) => s.invalidate)
  const controls = useRef<OrbitControlsImpl>(null)
  // Once the camera has been dragged it is the operator's: no more fitting.
  const touched = useRef(false)
  useEffect(() => {
    if (touched.current) return
    const azimuth = THREE.MathUtils.degToRad(VIEW.azimuth)
    const elevation = THREE.MathUtils.degToRad(VIEW.elevation)
    const toCamera = new THREE.Vector3(
      Math.sin(azimuth) * Math.cos(elevation),
      Math.sin(elevation),
      Math.cos(azimuth) * Math.cos(elevation),
    )
    const right = new THREE.Vector3(0, 1, 0).cross(toCamera).normalize()
    const up = toCamera.clone().cross(right)
    const points = envelope()
    const target = new THREE.Box3().setFromPoints(points).getCenter(new THREE.Vector3())
    // The canvas in clip space, less the room the chips need around the model.
    const sides = (2 * Math.min(CHIP_ROOM_PX.side, size.width * 0.2)) / size.width
    const room = new THREE.Box2(
      new THREE.Vector2(-1 + sides, -1 + (2 * CHIP_ROOM_PX.bottom) / size.height),
      new THREE.Vector2(1 - sides, 1 - (2 * CHIP_ROOM_PX.top) / size.height),
    )
    const projected = new THREE.Vector3()
    const seenFrom = (distance: number) => {
      camera.position.copy(target).addScaledVector(toCamera, distance)
      camera.lookAt(target)
      camera.updateMatrixWorld()
      const seen = new THREE.Box2()
      for (const p of points) {
        projected.copy(p).project(camera)
        seen.expandByPoint(new THREE.Vector2(projected.x, projected.y))
      }
      return seen
    }
    // The nearest the camera can stand with every point inside the room.
    const nearest = () => {
      let [near, far] = [FIT_RANGE.near, FIT_RANGE.far]
      for (let i = 0; i < 24; i++) {
        const mid = (near + far) / 2
        if (room.containsBox(seenFrom(mid))) far = mid
        else near = mid
      }
      return far
    }
    // Fit, slide the target so the model sits in the middle of the room, fit again.
    let distance = nearest()
    const offset = seenFrom(distance).getCenter(new THREE.Vector2()).sub(room.getCenter(new THREE.Vector2()))
    const halfHeight = distance * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))
    target.addScaledVector(right, offset.x * halfHeight * camera.aspect).addScaledVector(up, offset.y * halfHeight)
    distance = nearest()
    seenFrom(distance)
    if (controls.current) {
      controls.current.target.copy(target)
      controls.current.minDistance = distance * 0.25
      controls.current.maxDistance = distance * 2.5
      controls.current.update()
    }
    invalidate()
  }, [camera, size.width, size.height, invalidate])
  return (
    <OrbitControls
      ref={controls}
      makeDefault
      enablePan={false}
      onStart={() => {
        touched.current = true
      }}
    />
  )
}

function Card({ radiusMm, angleDeg, direction, palette }: {
  radiusMm: number
  angleDeg: number
  direction: BendDirection
  palette: Palette
}) {
  const geometry = useMemo(() => {
    const solid = cardGeometry(radiusMm, angleDeg)
    return { ...solid, edges: new THREE.EdgesGeometry(solid.plate, 30) }
  }, [radiusMm, angleDeg])
  useEffect(() => () => Object.values(geometry).forEach((g) => g.dispose()), [geometry])
  const tones = useMemo(() => frameTones(palette), [palette])
  return (
    <group position={[PIVOT.x, PIVOT.y, 0]} scale={[direction === 'left' ? 1 : -1, 1, 1]}>
      {[geometry.plate, geometry.inner, geometry.outer].map((g, i) => (
        <mesh key={i} geometry={g}>
          <meshStandardMaterial color={tones.card} roughness={0.8} />
        </mesh>
      ))}
      <lineSegments geometry={geometry.edges}>
        <lineBasicMaterial color={tones.edge} />
      </lineSegments>
    </group>
  )
}

interface LaneRig {
  key: LaneKey
  tube: Sweep
  tendon: Sweep
  lead: Sweep
  solid: THREE.MeshStandardMaterial
  // The same shapes drawn faintly through the frame, so a lane stays
  // readable where a terminal or the pulley block hides it.
  ghost: THREE.MeshBasicMaterial
  weight: THREE.Group | null
  // 0 hanging low … 1 lifted; null until the first frame.
  lift: number | null
}

function createRig(key: LaneKey): LaneRig {
  return {
    key,
    tube: createSweep(TUBE_RADIUS_MM, 12),
    tendon: createSweep(TENDON_RADIUS_MM, 6),
    lead: createSweep(TENDON_RADIUS_MM, 6),
    solid: new THREE.MeshStandardMaterial({ roughness: 0.5 }),
    ghost: new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.22, depthTest: false, depthWrite: false }),
    weight: null,
    lift: null,
  }
}

// A weight hanging from the origin, where its tendon ends.
function Weight({ material, order }: { material: THREE.Material; order: number }) {
  return (
    <>
      <mesh rotation={[Math.PI / 2, 0, 0]} position={[0, 0, -WEIGHT.shoulder / 2]} material={material} renderOrder={order}>
        <cylinderGeometry args={[2.5, WEIGHT.radius, WEIGHT.shoulder, 32]} />
      </mesh>
      <mesh
        rotation={[Math.PI / 2, 0, 0]}
        position={[0, 0, -WEIGHT.shoulder - WEIGHT.body / 2]}
        material={material}
        renderOrder={order}
      >
        <cylinderGeometry args={[WEIGHT.radius, WEIGHT.radius, WEIGHT.body, 32]} />
      </mesh>
    </>
  )
}

interface SceneProps {
  bench: BendBench
  radiusMm: number | null
  angleDeg: number
  direction: BendDirection
  sledMm: number
  lanes: BendLaneView[]
}

function Scene({ bench, radiusMm, angleDeg, direction, sledMm, lanes }: SceneProps) {
  const palette = usePalette()
  const invalidate = useThree((s) => s.invalidate)
  const turn = turnOf(radiusMm, angleDeg, direction)
  const shown = lanes.filter((lane) => isLane(lane.key))
  const keys = shown.map((lane) => lane.key).join()
  const rigs = useMemo(() => keys.split(',').filter(isLane).map(createRig), [keys])
  useEffect(
    () => () => {
      for (const rig of rigs) {
        for (const part of [rig.tube, rig.tendon, rig.lead]) part.geometry.dispose()
        rig.solid.dispose()
        rig.ghost.dispose()
      }
    },
    [rigs],
  )

  const colors = shown.map((lane) => lane.color).join('|')
  useEffect(() => {
    const tones = frameTones(palette)
    bench.materials.fixed.color.copy(tones.fixed)
    bench.materials.far.color.copy(tones.far)
    bench.materials.sled.color.copy(tones.sled)
    for (const rig of rigs) {
      const color = resolveColor(shown.find((lane) => lane.key === rig.key)?.color ?? '')
      rig.solid.color.setStyle(color)
      rig.ghost.color.setStyle(color)
    }
    // `colors` stands in for the lanes array identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bench, palette, rigs, colors])

  // Every render may carry a new pose, colour or theme: draw it.
  useEffect(() => {
    invalidate()
  })

  // The pose as drawn, easing towards the props; null until the first frame.
  const pose = useRef<{ turn: number; radius: number; sled: number } | null>(null)
  const lastFrame = useRef<number | null>(null)
  const frame = useRef<THREE.Group>(null)
  const lanesAnchor = useRef<THREE.Group>(null)
  const lanesChip = useRef<HTMLDivElement | null>(null)
  const cardChip = useRef<HTMLDivElement | null>(null)
  const scratch = useMemo(() => ({ from: new THREE.Vector3(), to: new THREE.Vector3() }), [])
  // The card's chip sits outside the bend, on the bisector of its corner;
  // a straight run has it on the −X side, across from the default camera.
  const cardAnchor = useMemo(() => {
    const bisector = THREE.MathUtils.degToRad(turn / 2)
    const outward = turn > 0 ? CARD_CHIP_MM : -CARD_CHIP_MM
    return new THREE.Vector3(PIVOT.x + outward * Math.cos(bisector), PIVOT.y + outward * Math.sin(bisector), TENDON_Z)
  }, [turn])
  useFrame(({ camera, size }) => {
    const now = performance.now()
    // Idle frames carry no time: the first frame of a move starts its clock.
    const dt = lastFrame.current === null ? 0 : Math.min((now - lastFrame.current) / 1000, 0.05)
    let moving = false
    const ease = (from: number, to: number, rate: number, eps: number) => {
      const next = from + (to - from) * (1 - Math.exp(-rate * dt))
      if (Math.abs(to - next) <= eps) return to
      moving = true
      return next
    }
    const p = (pose.current ??= { turn, radius: radiusMm ?? IDLE_RADIUS_MM, sled: sledMm })
    // A bend grows out of straight at its own radius; between cards it eases.
    if (radiusMm !== null) p.radius = Math.abs(p.turn) < 1 ? radiusMm : ease(p.radius, radiusMm, POSE_RATE, 0.05)
    p.turn = ease(p.turn, turn, POSE_RATE, 0.05)
    p.sled = ease(p.sled, sledMm, POSE_RATE, 0.05)
    poseBench(bench, p.turn, p.sled)

    const side = farSide(p.turn)
    for (const rig of rigs) {
      const lifted = shown.find((lane) => lane.key === rig.key)?.lifting === true ? 1 : 0
      rig.lift = rig.lift === null ? lifted : ease(rig.lift, lifted, LIFT_RATE, 0.002)
      const tendon = tendonPath(rig.key, p.turn, WEIGHT.hang + WEIGHT.rise * rig.lift)
      rig.tube.set(tubePath(rig.key, p.radius, p.turn, p.sled), UP)
      rig.tendon.set(tendon, side)
      rig.lead.set(leadPath(rig.key, p.sled), UP)
      rig.weight?.position.copy(tendon[tendon.length - 1].p)
    }

    // Each chip stands off its anchor on the side pointing away from the
    // pivot on screen, or the next best where the canvas has no room there.
    const world = frame.current
    if (world) {
      lanesAnchor.current?.position.copy(farPoint(0, p.turn, LANES_CHIP_MM, TENDON_Z))
      world.updateWorldMatrix(true, false)
      const from = world.localToWorld(scratch.from.set(PIVOT.x, PIVOT.y, TENDON_Z)).project(camera)
      const standOff = (chip: HTMLElement | null, anchor: THREE.Vector3 | undefined, below: boolean) => {
        if (!chip || !anchor) return
        const to = world.localToWorld(scratch.to.copy(anchor)).project(camera)
        const across = ((to.x - from.x) * size.width) / size.height
        const upward = to.y - from.y
        const x = ((to.x + 1) / 2) * size.width
        const y = ((1 - to.y) / 2) * size.height
        const w = chip.offsetWidth + CHIP_GAP_PX
        const h = chip.offsetHeight + CHIP_GAP_PX
        const centred = x >= w / 2 && x + w / 2 <= size.width
        const fits = {
          right: x + w <= size.width,
          left: x >= w,
          above: centred && y >= h,
          below: centred && y + h <= size.height,
        }
        const beside = across > 0 ? 'right' : 'left'
        const beyond = upward < 0 && below ? 'below' : 'above'
        const sideways = Math.abs(across) > Math.abs(upward) || (upward < 0 && !below)
        const order = sideways ? ([beside, beyond] as const) : ([beyond, beside] as const)
        chip.dataset.side = order.find((side) => fits[side]) ?? order[0]
      }
      // The weights hang below the lanes' anchor, so that chip never goes there.
      standOff(lanesChip.current, lanesAnchor.current?.position, false)
      standOff(cardChip.current, cardAnchor, true)
    }

    lastFrame.current = moving ? now : null
    if (moving) invalidate()
  }, -1)

  const bent = radiusMm !== null && turn !== 0

  return (
    <>
      <hemisphereLight args={[palette.scene.hemiSky, palette.scene.hemiGround, 1.7]} />
      <directionalLight position={[-0.5, 1, 0.7]} intensity={2.1} />
      <directionalLight position={[0.9, 0.4, -0.3]} intensity={0.8} />
      <Fit />
      <primitive object={bench.root} />
      {/* The STEP's frame: mm, Z up. */}
      <group ref={frame} rotation={[-Math.PI / 2, 0, 0]} scale={MM}>
        {bent && <Card radiusMm={radiusMm} angleDeg={Math.abs(turn)} direction={direction} palette={palette} />}
        {rigs.map((rig) => (
          <group key={rig.key}>
            {[rig.solid, rig.ghost].map((material, order) =>
              [rig.tube, rig.tendon, rig.lead].map((part, i) => (
                <mesh
                  key={`${order}${i}`}
                  geometry={part.geometry}
                  material={material}
                  frustumCulled={false}
                  renderOrder={order}
                />
              )),
            )}
            <group
              ref={(el) => {
                rig.weight = el
              }}
            >
              <Weight material={rig.solid} order={0} />
              <Weight material={rig.ghost} order={1} />
            </group>
          </group>
        ))}
        {shown.length > 0 && (
          <group ref={lanesAnchor}>
            <Html zIndexRange={[20, 0]} style={{ pointerEvents: 'none' }}>
              <div
                ref={(el) => {
                  lanesChip.current = el
                  if (el) invalidate()
                }}
                className="bend-scene-label"
              >
                {shown.map((lane) => (
                  <span key={lane.key} style={{ color: lane.color }}>
                    {lane.label}
                    {lane.lifting === true ? ' ▲' : lane.lifting === false ? ' ▼' : ''}
                  </span>
                ))}
              </div>
            </Html>
          </group>
        )}
        <Html position={cardAnchor} zIndexRange={[20, 0]} style={{ pointerEvents: 'none' }}>
          <div
            ref={(el) => {
              cardChip.current = el
              if (el) invalidate()
            }}
            className="bend-scene-label"
          >
            <b>{bent ? `R${radiusMm} · ${Math.abs(turn)}°` : 'straight'}</b>
            <span>
              pivot {Math.abs(turn)}°{turn !== 0 && ` ${direction}`}
            </span>
          </div>
        </Html>
      </group>
    </>
  )
}

export function BendBenchView({
  radiusMm,
  angleDeg,
  direction = 'left',
  sledMm = SLED_EXPORT_MM,
  lanes,
  height = 360,
}: BendBenchViewProps): JSX.Element {
  const [bench, setBench] = useState<BendBench | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    loadBendBench()
      .then((b) => live && setBench(b))
      .catch(() => live && setFailed(true))
    return () => {
      live = false
    }
  }, [])
  useEffect(() => () => Object.values(bench?.materials ?? {}).forEach((m) => m.dispose()), [bench])

  return (
    <div className="bend-scene" style={{ height }}>
      {bench ? (
        <Canvas flat frameloop="demand" camera={{ fov: 30, near: 0.01, far: 10 }} dpr={[1, 2]}>
          <Scene
            bench={bench}
            radiusMm={radiusMm}
            angleDeg={angleDeg}
            direction={direction}
            sledMm={Math.min(SLED_TRAVEL_MM, Math.max(0, sledMm))}
            lanes={lanes}
          />
        </Canvas>
      ) : (
        <p className="bend-scene-note">
          {failed ? 'The bench model is missing. Build it with scripts/build_bench_gravity.py.' : 'Loading the bench…'}
        </p>
      )}
    </div>
  )
}

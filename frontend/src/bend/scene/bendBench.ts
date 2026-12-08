// The gravity bend bench as drawn: the CAD frame sorted into the fixed base,
// the motor sled and the far half that pivots, plus the tube and tendon
// centre lines for any card. The GLB comes from
// scripts/build_bench_gravity.py, which keeps the STEP's component names.
//
// All geometry here is in the STEP's frame: mm, Z up, tendons running along
// +Y away from the spools. The far half turns about a vertical axis through
// PIVOT; a positive turn is to the left (towards −X), the side the STEP is
// posed on.

import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'

export const GRAVITY_URL = '/bench/gravity.glb'

export type BendDirection = 'left' | 'right'
// A winds on the spool at x = −16, B on the one at x = +16.
export type LaneKey = 'A' | 'B'

export const PIVOT = { x: -10.5, y: 212 }
// Each tendon leaves its spool on the −X side, so the lane lines run at
// x = −26.5 (A) and x = +5.5 (B): 16 mm either side of the pivot.
export const LANE_OFFSET_MM: Record<LaneKey, number> = { A: -16, B: 16 }
export const TENDON_Z = 65.38
// As the STEP card's channel is cut: its inner wall stands this far inside
// the lane's arc, and its floor this far below the tendon.
export const TUBE_RADIUS_MM = 1.75
// The turn the STEP's far half is posed at.
export const EXPORT_TURN_DEG = 45
// The sled's rear edge on the deck's engraved scale; the STEP has it at 20.
export const SLED_EXPORT_MM = 20
export const SLED_TRAVEL_MM = 48

// Along a lane with the sled at SLED_EXPORT_MM: where the tendon leaves the
// spool, and the tube's seat and mouth in the near terminal.
const SPOOL_Y = 72
const NEAR_SEAT_Y = 95
const NEAR_MOUTH_Y = 100
// Along the far half, from the foot of the pivot on the lane line: the
// mouth and the end of the far terminal's tube bore.
const FAR_MOUTH = 88
const FAR_SEAT = 93.8
// The roller's axis along the far half and above the table, and the radius
// of its groove: the tendon runs over the top and drops off the far side.
const ROLLER = { s: 156, z: 53.38, r: 12 }
// Where the tendons drop to their weights, along the far half.
export const DROP_MM = ROLLER.s + ROLLER.r

const ARC_STEPS = 30
const ROLLER_STEPS = 10
const MM = 0.001

export interface PathPoint {
  p: THREE.Vector3
  // Unit tangent.
  t: THREE.Vector3
}

const rad = THREE.MathUtils.degToRad

/** Signed turn of the far half for a card: left is positive, straight is 0. */
export function turnOf(radiusMm: number | null, angleDeg: number, direction: BendDirection = 'left'): number {
  if (radiusMm === null) return 0
  const angle = Math.min(90, Math.max(0, angleDeg))
  return direction === 'left' ? angle : -angle
}

/**
 * A point on the far half turned by `turnDeg`: `alongMm` out from the pivot
 * and `offsetMm` to its side, as a lane's offset is.
 */
export function farPoint(offsetMm: number, turnDeg: number, alongMm: number, z: number): THREE.Vector3 {
  const sin = Math.sin(rad(turnDeg))
  const cos = Math.cos(rad(turnDeg))
  return new THREE.Vector3(PIVOT.x + offsetMm * cos - alongMm * sin, PIVOT.y + offsetMm * sin + alongMm * cos, z)
}

/**
 * A lane's tube centre line from its seat in the near terminal to the end of
 * the far terminal's bore: straight, an arc of the card's radius, straight.
 * The lane's line before the pivot and the same line turned with the far
 * half meet at a corner; the arc is that corner's fillet.
 */
export function tubePath(lane: LaneKey, radiusMm: number, turnDeg: number, sledMm = SLED_EXPORT_MM): PathPoint[] {
  const offset = LANE_OFFSET_MM[lane]
  const phi = rad(turnDeg)
  const side = phi < 0 ? -1 : 1
  const half = Math.tan(phi / 2)
  const sled = sledMm - SLED_EXPORT_MM
  // The corner sits here along the near line, and here along the far one.
  const cornerY = PIVOT.y + offset * half
  const cornerS = -offset * half
  // A radius too large for the bench is drawn as the largest that fits
  // between the terminals.
  const room = Math.max(0, Math.min(cornerY - NEAR_MOUTH_Y - sled, FAR_MOUTH - cornerS))
  const tangent = Math.min(radiusMm * Math.abs(half), room)
  const radius = half === 0 ? 0 : tangent / Math.abs(half)
  const x = PIVOT.x + offset
  const centre = { x: x - side * radius, y: cornerY - tangent }
  const at = (px: number, py: number, heading: number): PathPoint => ({
    p: new THREE.Vector3(px, py, TENDON_Z),
    t: new THREE.Vector3(-Math.sin(heading), Math.cos(heading), 0),
  })

  const path = [at(x, NEAR_SEAT_Y + sled, 0)]
  for (let i = 0; i <= ARC_STEPS; i++) {
    const beta = (phi * i) / ARC_STEPS
    path.push(at(centre.x + side * radius * Math.cos(beta), centre.y + side * radius * Math.sin(beta), beta))
  }
  const end = farPoint(offset, turnDeg, FAR_SEAT, TENDON_Z)
  path.push(at(end.x, end.y, phi))
  return path
}

/**
 * Tube length per lane between the near terminal's seat and the end of the
 * far terminal's bore, mm, with the far half turned left: A is the inner
 * lane, B the outer, and `diff` what the outer is longer by. Turned right,
 * a and b swap.
 */
export function tubeLengths(
  radiusMm: number | null,
  angleDeg: number,
  sledMm = SLED_EXPORT_MM,
): { a: number; b: number; diff: number } {
  const theta = rad(turnOf(radiusMm, angleDeg))
  const half = Math.tan(theta / 2)
  const straight = PIVOT.y + FAR_SEAT - (NEAR_SEAT_Y + sledMm - SLED_EXPORT_MM)
  // Rounding the corner saves two tangent lengths and adds the arc.
  const fillet = (radiusMm ?? 0) * (2 * half - theta)
  const a = straight + 2 * LANE_OFFSET_MM.A * half - fillet
  const b = straight + 2 * LANE_OFFSET_MM.B * half - fillet
  return { a, b, diff: b - a }
}

export function pathLength(path: PathPoint[]): number {
  let length = 0
  for (let i = 1; i < path.length; i++) length += path[i].p.distanceTo(path[i - 1].p)
  return length
}

/** The tendon from the far terminal over its roller and down to `weightZ`. */
export function tendonPath(lane: LaneKey, turnDeg: number, weightZ: number): PathPoint[] {
  const offset = LANE_OFFSET_MM[lane]
  const phi = rad(turnDeg)
  const along = new THREE.Vector3(-Math.sin(phi), Math.cos(phi), 0)
  const at = (s: number, z: number, pitch: number): PathPoint => ({
    p: farPoint(offset, turnDeg, s, z),
    t: along.clone().multiplyScalar(Math.cos(pitch)).setZ(-Math.sin(pitch)),
  })
  const path = [at(FAR_SEAT, TENDON_Z, 0)]
  for (let i = 0; i <= ROLLER_STEPS; i++) {
    const pitch = (Math.PI / 2) * (i / ROLLER_STEPS)
    path.push(at(ROLLER.s + ROLLER.r * Math.sin(pitch), ROLLER.z + ROLLER.r * Math.cos(pitch), pitch))
  }
  path.push(at(DROP_MM, weightZ, Math.PI / 2))
  return path
}

/** The bare tendon between a spool and its near terminal. */
export function leadPath(lane: LaneKey, sledMm = SLED_EXPORT_MM): PathPoint[] {
  const x = PIVOT.x + LANE_OFFSET_MM[lane]
  const sled = sledMm - SLED_EXPORT_MM
  const t = new THREE.Vector3(0, 1, 0)
  return [SPOOL_Y, NEAR_SEAT_Y].map((y) => ({ p: new THREE.Vector3(x, y + sled, TENDON_Z), t }))
}

/** The far half's sideways axis, the normal of the plane a tendon drops in. */
export function farSide(turnDeg: number): THREE.Vector3 {
  const phi = rad(turnDeg)
  return new THREE.Vector3(Math.cos(phi), Math.sin(phi), 0)
}

// --- The CAD frame ---

export type BenchPart = 'fixed' | 'far' | 'sled'

export interface BendBench {
  root: THREE.Group
  // Turns about the pivot; `poseBench` sets it.
  far: THREE.Object3D
  // Slides along the tendon line.
  sled: THREE.Object3D
  materials: Record<BenchPart, THREE.MeshStandardMaterial>
}

// GLTFLoader strips ':' from node names, so "deck_far:1" arrives as "deck_far1".
const FAR = /^(deck_far|terminal_far_straight|terminal_pad_duo|pulley_block_duo|roller)\d*$/
const SLED =
  /^(motor_sled|sled_clamp_pad|motor_carriage_duo|spool_holder_duo|spool_v3_xc430|spool_base_xc430_(beefy|deep)|reference_terminals)\d*$/
// The one card the STEP models and its loose hook: both are drawn per card instead.
const HIDDEN = /^(bend_card|s_hook)\d*$/
const FAR_GROUP = 'bend-far'
const SLED_GROUP = 'bend-sled'

// The GLB is in metres with Y up: CAD (x, y, z) mm sits at (x, z, −y) · MM.
const fromCad = (x: number, y: number, z: number) => new THREE.Vector3(x, z, -y).multiplyScalar(MM)

let request: Promise<THREE.Group> | null = null

function loadTemplate(): Promise<THREE.Group> {
  if (!request) {
    request = new GLTFLoader().loadAsync(GRAVITY_URL).then((gltf) => sort(gltf.scene))
    request.catch(() => {
      request = null
    })
  }
  return request
}

// Re-parent the far half under a group at the pivot and the sled's parts
// under a group of their own, keeping every part where the STEP put it.
function sort(scene: THREE.Group): THREE.Group {
  scene.updateMatrixWorld(true)
  const far = new THREE.Group()
  far.name = FAR_GROUP
  far.position.copy(fromCad(PIVOT.x, PIVOT.y, 0))
  const sled = new THREE.Group()
  sled.name = SLED_GROUP
  scene.add(far, sled)
  scene.updateMatrixWorld(true)
  const nodes: THREE.Object3D[] = []
  scene.traverse((node) => nodes.push(node))
  for (const node of nodes) {
    if (HIDDEN.test(node.name)) node.removeFromParent()
    else if (FAR.test(node.name)) far.attach(node)
    else if (SLED.test(node.name)) sled.attach(node)
  }
  return scene
}

/** The bench, loaded once; every caller gets its own copy to pose. */
export function loadBendBench(): Promise<BendBench> {
  return loadTemplate().then((template) => {
    const root = template.clone(true)
    const far = root.getObjectByName(FAR_GROUP)
    const sled = root.getObjectByName(SLED_GROUP)
    if (!far || !sled) throw new Error('the bench model has no far half or sled')
    const material = () => new THREE.MeshStandardMaterial({ roughness: 0.65, metalness: 0.05 })
    const materials = { fixed: material(), far: material(), sled: material() }
    const paint = (object: THREE.Object3D, part: BenchPart) =>
      object.traverse((o) => {
        if (o instanceof THREE.Mesh) o.material = materials[part]
      })
    paint(root, 'fixed')
    paint(far, 'far')
    paint(sled, 'sled')
    return { root, far, sled, materials }
  })
}

/** Turn the far half to `turnDeg` (0 is straight) and slide the sled. */
export function poseBench(bench: BendBench, turnDeg: number, sledMm: number): void {
  bench.far.rotation.y = rad(turnDeg - EXPORT_TURN_DEG)
  bench.sled.position.z = -(sledMm - SLED_EXPORT_MM) * MM
}

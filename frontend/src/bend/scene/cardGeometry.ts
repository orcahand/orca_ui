// A bend card drawn for any radius and angle: a plate on the column's top
// carrying one arc guide per lane, the channel its tube lies in. Coordinates
// are mm from the pivot (Z from the table) for a far half turned left;
// mirrored in x it is the card for a right turn.

import * as THREE from 'three'
import { LANE_OFFSET_MM, TUBE_RADIUS_MM } from './bendBench'

const COLUMN_TOP_Z = 59.1
const COLUMN_RADIUS = 19
const PLATE_THICKNESS = 4.5
// Guide walls, measured across the channel from the tube's centre line; the
// tendon pulls the tube against the inner one. Both are drawn lower than the
// tube so it shows above them from any side.
const INNER = { from: -5.75, to: -TUBE_RADIUS_MM, height: 2.6 }
const OUTER = { from: 4.75, to: 6.75, height: 2 }
const PLATE_MARGIN = 3

export interface CardGeometry {
  plate: THREE.BufferGeometry
  inner: THREE.BufferGeometry
  outer: THREE.BufferGeometry
}

type Point = [number, number]

// Andrew's monotone chain; the hull runs counter-clockwise.
function convexHull(points: Point[]): Point[] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const cross = (o: Point, a: Point, b: Point) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const half = (input: Point[]) => {
    const chain: Point[] = []
    for (const p of input) {
      while (chain.length >= 2 && cross(chain[chain.length - 2], chain[chain.length - 1], p) <= 0) chain.pop()
      chain.push(p)
    }
    chain.pop()
    return chain
  }
  return [...half(sorted), ...half(sorted.reverse())]
}

export function cardGeometry(radiusMm: number, angleDeg: number): CardGeometry {
  const theta = THREE.MathUtils.degToRad(angleDeg)
  const half = Math.tan(theta / 2)
  // Each lane's arc is the fillet of its corner, as in tubePath.
  const centres = Object.values(LANE_OFFSET_MM).map((offset): Point => [offset - radiusMm, (offset - radiusMm) * half])
  const band = (wall: { from: number; to: number }) =>
    centres.map(([x, y]) => {
      const shape = new THREE.Shape()
      shape.absarc(x, y, radiusMm + wall.to, 0, theta, false)
      shape.absarc(x, y, Math.max(radiusMm + wall.from, 0.5), theta, 0, true)
      shape.closePath()
      return shape
    })
  const extrude = (shapes: THREE.Shape | THREE.Shape[], z: number, depth: number) =>
    new THREE.ExtrudeGeometry(shapes, { depth, bevelEnabled: false, curveSegments: 32 }).translate(0, 0, z)

  const outline: Point[] = []
  const circle = (x: number, y: number, r: number, from: number, to: number, steps: number) => {
    for (let i = 0; i <= steps; i++) {
      const a = from + ((to - from) * i) / steps
      outline.push([x + r * Math.cos(a), y + r * Math.sin(a)])
    }
  }
  circle(0, 0, COLUMN_RADIUS, 0, Math.PI * 2, 48)
  for (const [x, y] of centres) {
    circle(x, y, radiusMm + OUTER.to + PLATE_MARGIN, 0, theta, 24)
    circle(x, y, Math.max(radiusMm + INNER.from - PLATE_MARGIN, 0), 0, theta, 24)
  }
  const plate = new THREE.Shape(convexHull(outline).map(([x, y]) => new THREE.Vector2(x, y)))

  const top = COLUMN_TOP_Z + PLATE_THICKNESS
  return {
    plate: extrude(plate, COLUMN_TOP_Z, PLATE_THICKNESS),
    inner: extrude(band(INNER), top, INNER.height),
    outer: extrude(band(OUTER), top, OUTER.height),
  }
}

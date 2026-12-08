// A round tube swept along a path that lies in one plane, rewritten in
// place so a tube or tendon can follow the bench while it moves.

import * as THREE from 'three'
import type { PathPoint } from './bendBench'

export interface Sweep {
  geometry: THREE.BufferGeometry
  /** Lay the tube along `path`, which lies in the plane with this unit normal. */
  set(path: PathPoint[], planeNormal: THREE.Vector3): void
}

export function createSweep(radius: number, sides = 10): Sweep {
  const geometry = new THREE.BufferGeometry()
  const ring = sides + 1
  let count = 0
  let position = new THREE.BufferAttribute(new Float32Array(0), 3)
  let normal = position

  const allocate = (points: number) => {
    count = points
    position = new THREE.BufferAttribute(new Float32Array(points * ring * 3), 3)
    normal = new THREE.BufferAttribute(new Float32Array(points * ring * 3), 3)
    const index: number[] = []
    for (let i = 0; i < points - 1; i++) {
      for (let j = 0; j < sides; j++) {
        const a = i * ring + j
        const b = a + ring
        index.push(a, a + 1, b, a + 1, b + 1, b)
      }
    }
    geometry.setAttribute('position', position)
    geometry.setAttribute('normal', normal)
    geometry.setIndex(index)
  }

  const side = new THREE.Vector3()
  return {
    geometry,
    set(path, planeNormal) {
      if (path.length !== count) allocate(path.length)
      path.forEach(({ p, t }, i) => {
        side.crossVectors(planeNormal, t)
        for (let j = 0; j < ring; j++) {
          const angle = (j / sides) * Math.PI * 2
          const c = Math.cos(angle)
          const s = Math.sin(angle)
          const nx = c * side.x + s * planeNormal.x
          const ny = c * side.y + s * planeNormal.y
          const nz = c * side.z + s * planeNormal.z
          normal.setXYZ(i * ring + j, nx, ny, nz)
          position.setXYZ(i * ring + j, p.x + radius * nx, p.y + radius * ny, p.z + radius * nz)
        }
      })
      position.needsUpdate = true
      normal.needsUpdate = true
    },
  }
}

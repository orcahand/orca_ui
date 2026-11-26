// Reading a solve: its fit, whether it is good, and the camera as the rig config's mount describes it.

import type { CameraMount, Fit, Session, SolveResult } from './api'

// The save gate (decisions 26 Nov): good under 1.0 px, saved with a warning up to 1.6 px, not over.
// A single photo never blocks; one over PHOTO_PX is marked, to retake.
export const GOOD_PX = 1.0
export const MAX_PX = 1.6
export const PHOTO_PX = 3

export const fitOf = (r: SolveResult): Fit | undefined => r.fit ?? r.camera_fit

const fitPx = (s: Session | null) => {
  const r = s?.result
  return (r && fitOf(r)?.reprojection_px) ?? null
}

/** Good: under the gate's 1.0 px. */
export function solvedWell(s: Session | null): boolean {
  const px = fitPx(s)
  return px !== null && px < GOOD_PX
}

/** Can be saved: up to the gate's 1.6 px. */
export function savable(s: Session | null): boolean {
  const px = fitPx(s)
  return px !== null && px <= MAX_PX
}

// The solved camera as the rig config describes its mount: lens distance from
// the axis, height above the plate, tilt down. Rotation is R = Rz Ry Rx
// (camera -> rig), so the optical axis' z is cos(roll) cos(pitch).
export function mountOf(r: SolveResult): CameraMount | null {
  if (!r.camera) return null
  const [x, y, z] = r.camera.translation
  const [roll, pitch] = r.camera.rotation.map((d) => (d * Math.PI) / 180)
  const down = -Math.cos(roll) * Math.cos(pitch)
  return { distance: Math.hypot(x, y), height: z, tilt: (Math.asin(Math.max(-1, Math.min(1, down))) * 180) / Math.PI }
}

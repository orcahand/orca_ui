// Sliders for the joints a grasp card moves: jog the hand live at the
// console's current, then save the slider angles as the card's open (Rest) or
// closed (Grasp) pose.

import { useRef, useState } from 'react'
import type { JointInfo } from '../api/types'
import { useStreamFrame } from '../hooks/useStreamFrame'
import { sendTarget } from '../state/commandBus'
import { latest } from '../state/streamStore'

type Pose = Record<string, number>

const SYNC_MS = 250
const HANDS_OFF_MS = 600

export function PoseEditor({
  joints,
  motion,
  held,
  disabled,
  why,
  onSave,
}: {
  joints: JointInfo[]
  motion: Record<string, [number, number]>
  // Joints outside the saved pose, with the angle the card holds them at.
  held: Record<string, number | 'neutral'>
  disabled: boolean
  why: string | null
  onSave: (which: 'rest' | 'target', pose: Pose) => void
}) {
  const [values, setValues] = useState<Pose>(() =>
    Object.fromEntries(
      joints.map((j) => [
        j.id,
        latest.joints.target[j.id] ?? latest.joints.measured[j.id] ?? latest.joints.estimate[j.id] ?? motion[j.id]?.[0] ?? 0,
      ]),
    ),
  )
  const lastSlide = useRef(0)
  const lastSync = useRef(0)
  const liveRefs = useRef<Record<string, HTMLSpanElement | null>>({})

  // Follow the hand whenever something else moves it (Rest, Grasp, neutral).
  useStreamFrame((frames) => {
    const now = performance.now()
    if (now - lastSync.current < SYNC_MS) return
    lastSync.current = now
    for (const j of joints) {
      const el = liveRefs.current[j.id]
      const live = frames.joints.measured[j.id] ?? frames.joints.estimate[j.id]
      if (el && live !== undefined) el.textContent = `${live.toFixed(1)}°`
    }
    if (now - lastSlide.current < HANDS_OFF_MS) return
    setValues((prev) => {
      let next = prev
      for (const j of joints) {
        const target = frames.joints.target[j.id]
        if (target !== undefined && Math.abs(target - (prev[j.id] ?? NaN)) > 0.05) {
          if (next === prev) next = { ...prev }
          next[j.id] = target
        }
      }
      return next
    })
  })

  const slide = (id: string, deg: number) => {
    lastSlide.current = performance.now()
    setValues((prev) => ({ ...prev, [id]: deg }))
    sendTarget(id, deg)
  }
  const pose = (): Pose => Object.fromEntries(joints.map((j) => [j.id, Math.round((values[j.id] ?? 0) * 10) / 10]))

  return (
    <details className="strength-pose" open>
      <summary>
        define the pose <small>move the sliders until the grasp is right, then save it once</small>
      </summary>
      <table className="strength-pose-table">
        <thead>
          <tr>
            <th>joint</th>
            <th />
            <th>slider</th>
            <th>hand</th>
            <th>saved rest → grasp</th>
          </tr>
        </thead>
        <tbody>
          {joints.map((j) => {
            const [lo, hi] = j.rom
            const value = values[j.id] ?? 0
            const saved = motion[j.id]
            return (
              <tr key={j.id}>
                <th>{j.id}</th>
                <td>
                  <input
                    type="range"
                    min={lo}
                    max={hi}
                    step="any"
                    value={value}
                    disabled={disabled}
                    title={why ?? `${lo.toFixed(0)}° … ${hi.toFixed(0)}°`}
                    onChange={(e) => slide(j.id, parseFloat(e.target.value))}
                  />
                </td>
                <td>{value.toFixed(1)}°</td>
                <td>
                  <span
                    ref={(el) => {
                      liveRefs.current[j.id] = el
                    }}
                  >
                    —
                  </span>
                </td>
                <td className="strength-dim">
                  {saved
                    ? `${saved[0].toFixed(1)}° → ${saved[1].toFixed(1)}°`
                    : held[j.id] === undefined
                      ? '—'
                      : `not saved: held at ${held[j.id] === 'neutral' ? `neutral (${j.neutral.toFixed(1)}°)` : `${held[j.id]}°`}`}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <div className="strength-quickmove">
        <button
          className="btn btn-secondary"
          disabled={disabled}
          title="Save the slider angles as the open pose the test starts from"
          onClick={() => onSave('rest', pose())}
        >
          save sliders → Rest (open)
        </button>
        <button
          className="btn btn-secondary"
          disabled={disabled}
          title="Save the slider angles as the closed pose the test drives to at the card's current"
          onClick={() => onSave('target', pose())}
        >
          save sliders → Grasp (closed)
        </button>
        <span className="strength-dim">
          {why ??
            'For the grasp, go a few degrees past first contact: the motors push toward the saved angles, so a pose saved at bare contact holds nothing.'}
        </span>
      </div>
    </details>
  )
}

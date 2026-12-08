// Each motor's own friction per weight, measured with the weight hanging
// straight from the spool (no tube). A calibration run keeps one point per
// motor and weight; a tube run subtracts the line through them — or, with a
// single weight, that point at that very weight — to leave the tube's friction.

import { useEffect, useState } from 'react'
import { api } from '../api/rest'
import type { HangCalibration, HangCalPoint } from '../api/types'
import { useAppStore } from '../state/appStore'

const G = 9.81
const MASS_TOL_KG = 0.001

type MotorCal = HangCalibration['motors'][string]

/** The motor's own friction at a weight (N), by the backend's rule. */
function motorFrictionAt(cal: MotorCal | undefined, massKg: number): number | null {
  if (!cal) return null
  if (cal.fit) return cal.fit.a + cal.fit.b * massKg * G
  const same = cal.points.filter((p) => Math.abs(p.mass_kg - massKg) <= MASS_TOL_KG + 1e-9)
  return same.length ? same[same.length - 1].friction_n : null
}

function fitText(cal: MotorCal): string {
  if (cal.fit) {
    const { a, b } = cal.fit
    return `${a.toFixed(2)} N ${b < 0 ? '−' : '+'} ${Math.abs(b).toFixed(3)} × W`
  }
  return `one weight: only for runs at ${cal.points[0].mass_kg} kg`
}


export function HangCalibrationPanel({
  massKg,
  running,
  labelOf,
  colorOf,
}: {
  massKg: number
  running: boolean
  labelOf: (id: number) => string
  colorOf: (id: number) => string
}) {
  const setError = useAppStore((st) => st.setError)
  const [cal, setCal] = useState<HangCalibration | null>(null)

  // A calibration run saves its points as it ends, so read again when a run starts or stops.
  useEffect(() => {
    let stop = false
    api
      .hangCalibration()
      .then((c) => !stop && setCal(c))
      .catch(() => undefined)
    return () => void (stop = true)
  }, [running])

  const remove = async (id: number, p: HangCalPoint) => {
    if (!window.confirm(`Delete the calibration of ${labelOf(id)} at ${p.mass_kg} kg?`)) return
    try {
      setCal(await api.deleteHangCalibration(id, p.mass_kg))
      setError(null)
    } catch (error) {
      setError(String((error as Error).message ?? error))
    }
  }

  const entries = Object.entries(cal?.motors ?? {})
    .map(([id, m]) => [Number(id), m] as const)
    .sort(([a], [b]) => a - b)

  return (
    <div className="hang-cal">
      <h3 className="hang-section">
        Motor friction <span className="hang-section-hint">calibration runs, no tube</span>
      </h3>
      {entries.length === 0 ? (
        <p className="noload-meta">
          No calibration yet. Run a motor calibration (no tube, at least 20 cycles) at each weight you test, so tube runs can
          tell the tube's friction from the motor's.
        </p>
      ) : (
        <div className="hang-cal-motors">
          {entries.map(([id, m]) => {
            const at = motorFrictionAt(m, massKg)
            return (
              <div key={id} className="hang-cal-motor">
                <div className="hang-cal-head">
                  <span style={{ color: colorOf(id) }}>{labelOf(id)}</span>
                  <span title="motor friction against the weight W (N)">{fitText(m)}</span>
                  <span className={at === null ? 'warn' : ''}>
                    {at === null ? `no calibration for ${massKg} kg` : `${at.toFixed(2)} N at ${massKg} kg`}
                  </span>
                </div>
                <table className="noload-table hang-cal-table">
                  <thead>
                    <tr>
                      <th>weight</th>
                      <th>friction</th>
                      <th>of W</th>
                      <th>cycles</th>
                      <th>date</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {m.points.map((p) => (
                      <tr key={p.mass_kg} title={`${p.date.replace('T', ' ')} · ${p.speed_deg_s}°/s${p.temp_c !== null ? ` · ${p.temp_c} °C` : ''} · ${p.run_id ?? ''}`}>
                        <td>{p.mass_kg} kg</td>
                        <td>{p.friction_n.toFixed(2)} N</td>
                        <td>{p.friction_pct.toFixed(1)} %</td>
                        <td>{p.cycles}</td>
                        <td>{p.date.slice(0, 10)}</td>
                        <td>
                          <button
                            className="hang-cal-del"
                            disabled={running}
                            title="delete this point"
                            onClick={() => void remove(id, p)}
                          >
                            ×
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

// Live view of every lifting motor over the last 10, 30 or 120 s, one line
// each: current and torque (signed so that carrying the weight is positive,
// with the weight's own share drawn in), how high each weight is between its
// A and B, speed along the lift, and the temperatures over the past 5 to 60
// min against the rest and drop-out limits. Torque can be shown at the shaft
// (N·m) or as tendon force (N).

import { useState } from 'react'
import { benchHistory, tempHistory } from '../bench/useMotorLive'
import { LiveChart, type Ring } from '../load/LoadLiveCharts'
import type { RingBuffer } from '../state/ringBuffer'
import { usePalette } from '../theme/themeStore'

const WINDOWS = [10, 30, 120] as const
const TEMP_WINDOWS_MIN = [5, 15, 60] as const
const HEIGHT = 150

export interface HangTrace {
  id: number
  label: string
  color: string
  a: number | null
  b: number | null
  orient: number // +1 or -1: makes carrying the weight read positive
}

/** A flat line at `value` as long as `time`: a limit drawn among the traces. */
function level(time: RingBuffer, value: number): Ring {
  return { snapshot: () => new Float64Array(time.length).fill(value) }
}

function mapped(ring: Ring, f: (v: number) => number): Ring {
  if (!ring) return undefined
  return { snapshot: () => ring.snapshot().map(f) }
}

/** Shaft speed from successive positions on the shared clock. */
function speedOf(pos: Ring, time: RingBuffer): Ring {
  if (!pos) return undefined
  return {
    snapshot: () => {
      const p = pos.snapshot()
      const t = time.snapshot()
      const off = t.length - p.length
      const out = new Float64Array(p.length).fill(NaN)
      for (let i = 1; i < p.length; i++) {
        const dt = t[i + off] - t[i - 1 + off]
        if (dt > 0) out[i] = (p[i] - p[i - 1]) / dt
      }
      return out
    },
  }
}

export function HangLiveCharts({
  traces,
  nmPerMa,
  radiusM,
  weightN,
  speed,
  ceiling,
  pauseC,
  limitC,
}: {
  traces: HangTrace[]
  nmPerMa: number | null
  radiusM: number
  weightN: number
  speed: number
  ceiling: number | null
  pauseC: number
  limitC: number
}) {
  const palette = usePalette()
  const [windowS, setWindowS] = useState<number>(30)
  const [tempMin, setTempMin] = useState<number>(15)
  const [tendon, setTendon] = useState(true)
  const time = benchHistory.time
  const current = (t: HangTrace) => mapped(benchHistory.currents.get(String(t.id)), (v) => v * t.orient)
  const position = (t: HangTrace) => benchHistory.positions.get(String(t.id))
  const perMa = nmPerMa === null ? null : tendon ? nmPerMa / radiusM : nmPerMa
  const weight = tendon ? weightN : weightN * radiusM
  const holdMa = nmPerMa ? (weightN * radiusM) / nmPerMa : null
  const motorLines = traces.map((t) => ({ label: t.label, color: t.color }))
  const dashed = (label: string, color: string) => ({ label, color, dash: true })

  return (
    <div className="load-live hang-live">
      <div className="load-live-head">
        <span className="load-window" role="group" aria-label="torque unit">
          <button className={`btn btn-secondary ${tendon ? 'on' : ''}`} onClick={() => setTendon(true)}>
            N tendon
          </button>
          <button className={`btn btn-secondary ${!tendon ? 'on' : ''}`} onClick={() => setTendon(false)}>
            N·m shaft
          </button>
        </span>
        <div className="header-spacer" />
        <span className="load-window" role="group" aria-label="chart window">
          {WINDOWS.map((w) => (
            <button key={w} className={`btn btn-secondary ${windowS === w ? 'on' : ''}`} onClick={() => setWindowS(w)}>
              {w}s
            </button>
          ))}
        </span>
      </div>
      <div className="hang-live-grid">
        <LiveChart
          title="current (+ = carrying the weight)"
          unit=" mA"
          digits={0}
          windowS={windowS}
          height={HEIGHT}
          lines={[
            ...motorLines,
            ...(holdMa !== null ? [dashed('weight alone', palette.muted)] : []),
            ...(ceiling !== null ? [dashed('ceiling', palette.err)] : []),
          ]}
          source={() => [
            ...traces.map(current),
            ...(holdMa !== null ? [level(time, holdMa)] : []),
            ...(ceiling !== null ? [level(time, ceiling)] : []),
          ]}
        />
        <LiveChart
          title={tendon ? 'tendon force (Kt × current / spool)' : 'shaft torque (Kt × current)'}
          unit={tendon ? ' N' : ' N·m'}
          digits={tendon ? 1 : 3}
          windowS={windowS}
          height={HEIGHT}
          lines={[...motorLines, dashed('weight', palette.muted)]}
          source={() => [
            ...traces.map((t) => (perMa === null ? undefined : mapped(current(t), (v) => v * perMa))),
            level(time, weight),
          ]}
        />
        <LiveChart
          title="height (0 % = A bottom, 100 % = B top)"
          unit="%"
          digits={0}
          windowS={windowS}
          height={HEIGHT}
          lines={motorLines}
          source={() =>
            traces.map((t) =>
              t.a === null || t.b === null || t.a === t.b
                ? undefined
                : mapped(position(t), (v) => ((v - t.a!) / (t.b! - t.a!)) * 100),
            )
          }
        />
        <LiveChart
          title="speed along the lift"
          unit="°/s"
          digits={0}
          windowS={windowS}
          height={HEIGHT}
          lines={[...motorLines, dashed(`±${speed} set`, palette.muted), dashed('', palette.muted)]}
          source={() => [
            ...traces.map((t) => mapped(speedOf(position(t), time), (v) => v * Math.sign((t.b ?? 1) - (t.a ?? 0)))),
            level(time, speed),
            level(time, -speed),
          ]}
        />
      </div>
      <div className="load-live-head">
        <span className="bench-chart-title">temperature</span>
        <div className="header-spacer" />
        <span className="load-window" role="group" aria-label="temperature window">
          {TEMP_WINDOWS_MIN.map((w) => (
            <button key={w} className={`btn btn-secondary ${tempMin === w ? 'on' : ''}`} onClick={() => setTempMin(w)}>
              {w}min
            </button>
          ))}
        </span>
      </div>
      <LiveChart
        title=""
        unit=" °C"
        digits={0}
        windowS={tempMin * 60}
        height={HEIGHT}
        time={tempHistory.time}
        lines={[...motorLines, dashed(`rest ${pauseC}`, palette.warn), dashed(`out ${limitC}`, palette.err)]}
        source={() => [
          ...traces.map((t) => tempHistory.temps.get(String(t.id))),
          level(tempHistory.time, pauseC),
          level(tempHistory.time, limitC),
        ]}
      />
    </div>
  )
}

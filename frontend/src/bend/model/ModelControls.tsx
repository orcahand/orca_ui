// The explorer's parameter rail: every model and view number as a slider with
// a number box beside it (stiffness on a log scale), grouped as the operator
// thinks of them, in whichever units mode is on.

import { Fragment, useId } from 'react'
import { NumInput } from '../../components/common/NumInput'
import { referenceRadius } from './frictionModel'
import { fmtN } from './format'
import { LIMITS, type ModelKey, type UnitsMode, useBendModelStore, valueOf } from './modelStore'

interface ControlSpec {
  key: ModelKey
  mode?: UnitsMode
  label: string
  unit: string
  step?: number // absent: log scale
}

const GROUPS: { title: string; items: ControlSpec[] }[] = [
  {
    title: 'Cable tension',
    items: [
      { key: 'forceN', mode: 'abs', label: 'Nominal tension F', unit: 'N', step: 0.5 },
      { key: 'forceLoN', mode: 'abs', label: 'Compare: low tension', unit: 'N', step: 0.5 },
      { key: 'forceHiN', mode: 'abs', label: 'Compare: high tension', unit: 'N', step: 0.5 },
      { key: 'phiLo', mode: 'rel', label: 'Compare: low tension', unit: '× F', step: 0.05 },
      { key: 'phiHi', mode: 'rel', label: 'Compare: high tension', unit: '× F', step: 0.1 },
    ],
  },
  {
    title: 'Cord and liner',
    items: [
      { key: 'd', mode: 'abs', label: 'Cord diameter d', unit: 'mm', step: 0.01 },
      { key: 'sigma', mode: 'abs', label: 'Liner reference pressure σ', unit: 'N/mm²', step: 0.5 },
      { key: 'mu0', label: 'Base friction μ₀', unit: '', step: 0.005 },
      { key: 'k', label: 'Plowing gain k', unit: '', step: 0.01 },
    ],
  },
  {
    title: 'Tube straightening',
    items: [
      { key: 'EI', mode: 'abs', label: 'Tube bending stiffness EI', unit: 'N·mm²' },
      { key: 'gamma', mode: 'rel', label: 'Stiffness number Γ', unit: 'F·R*²/π²EI' },
      { key: 'fmin', label: 'Residual angle fraction f_min', unit: '', step: 0.01 },
    ],
  },
  {
    title: 'Map range and scale',
    items: [
      { key: 'radiusMinMm', mode: 'abs', label: 'Radius from', unit: 'mm', step: 0.5 },
      { key: 'radiusMaxMm', mode: 'abs', label: 'Radius to', unit: 'mm', step: 1 },
      { key: 'rhoMin', mode: 'rel', label: 'ρ from', unit: 'R₀/R*', step: 0.05 },
      { key: 'rhoMax', mode: 'rel', label: 'ρ to', unit: 'R₀/R*', step: 0.1 },
      { key: 'angleMinDeg', label: 'Wrap angle from', unit: '°', step: 5 },
      { key: 'angleMaxDeg', label: 'Wrap angle to', unit: '°', step: 5 },
      { key: 'lossMaxPct', label: 'Colour scale maximum', unit: '%', step: 1 },
      { key: 'isoPct', label: 'Iso-loss level (map 3)', unit: '%', step: 0.5 },
      { key: 'deltaMaxPp', label: 'Δ colour range (map 3)', unit: 'pp', step: 1 },
    ],
  },
]

const SLIDER_STEPS = 1000

const decimals = (step: number) => String(step).split('.')[1]?.length ?? 0

function Control({ spec }: { spec: ControlSpec }) {
  const { key, label, unit, step } = spec
  const value = useBendModelStore((s) => valueOf(s, key))
  const setValue = useBendModelStore((s) => s.setValue)
  const id = useId()
  const [min, max] = LIMITS[key]
  const log = step === undefined

  const slider = log ? Math.round((SLIDER_STEPS * Math.log(value / min)) / Math.log(max / min)) : value
  const fromSlider = (r: number) => (log ? min * (max / min) ** (r / SLIDER_STEPS) : r)
  const shown = log
    ? value >= 100 ? value.toFixed(0) : value >= 1 ? value.toFixed(2) : value.toPrecision(3)
    : value.toFixed(decimals(step))

  return (
    <div className="bm-ctl">
      <label htmlFor={id}>
        <span>{label}</span>
        <small>{unit}</small>
      </label>
      <input
        id={id}
        type="range"
        min={log ? 0 : min}
        max={log ? SLIDER_STEPS : max}
        step={log ? 1 : step}
        value={slider}
        onChange={(e) => setValue(key, fromSlider(Number(e.target.value)))}
      />
      <NumInput
        className="angle-input"
        aria-label={`${label} value`}
        value={shown}
        min={min}
        max={max}
        step={log ? 'any' : step}
        onChange={(e) => {
          const v = parseFloat(e.target.value)
          if (Number.isFinite(v) && (v > 0 || (min === 0 && v >= 0))) setValue(key, Math.min(max, Math.max(min, v)))
        }}
      />
    </div>
  )
}

function ModeNote() {
  const mode = useBendModelStore((s) => s.view.mode)
  const forceN = useBendModelStore((s) => s.view.forceN)
  const d = useBendModelStore((s) => s.params.d)
  const sigma = useBendModelStore((s) => s.params.sigma)
  if (mode === 'abs')
    return (
      <p className="bm-note">
        Maps for one nominal tension. Switch to <b>Relative</b> to get maps that hold for any force.
      </p>
    )
  return (
    <p className="bm-note">
      Radius is measured in <b>R* = F/(σ·d)</b>, the radius at which the cord presses on the liner at exactly σ. Map 1
      is then the same for every force. <b>Γ</b> sets how easily the tube straightens under that force.
      <span className="bm-note-numbers">
        With F = {fmtN(forceN)} N, d = {fmtN(d)} mm, σ = {fmtN(sigma)}: ρ = 1 ↔ R₀ ={' '}
        {referenceRadius({ d, sigma }, forceN).toFixed(2)} mm
      </span>
    </p>
  )
}

/** Sets the nominal tension to the weight hanging on the bench. */
function BenchWeight({ forceN }: { forceN: number }) {
  const nominal = useBendModelStore((s) => s.view.forceN)
  const setValue = useBendModelStore((s) => s.setValue)
  const [min, max] = LIMITS.forceN
  const offered = forceN >= min && forceN <= max
  const same = Math.abs(nominal - forceN) < 1e-9
  return (
    <button
      type="button"
      className="btn btn-secondary bm-bench-weight"
      disabled={!offered || same}
      title={
        !offered ? `the bench weight is outside ${min}–${max} N`
          : same ? 'the nominal tension is the bench weight'
            : 'draw the maps for the weight hanging on the bench'
      }
      onClick={() => setValue('forceN', forceN)}
    >
      {same ? 'at bench weight' : 'use bench weight'} · {fmtN(forceN)} N
    </button>
  )
}

export function ModelControls({ forceN }: { forceN: number | null }) {
  const mode = useBendModelStore((s) => s.view.mode)
  const reset = useBendModelStore((s) => s.reset)
  return (
    <aside className="bm-rail">
      <ModeNote />
      <div className="bm-groups">
        {GROUPS.map((group) => {
          const items = group.items.filter((it) => !it.mode || it.mode === mode)
          return (
            <div key={group.title} className="load-group">
              <span className="load-group-title">{group.title}</span>
              {items.map((it) => (
                <Fragment key={it.key}>
                  <Control spec={it} />
                  {it.key === 'forceN' && forceN !== null && Number.isFinite(forceN) && <BenchWeight forceN={forceN} />}
                </Fragment>
              ))}
            </div>
          )
        })}
      </div>
      <button type="button" className="btn btn-secondary bm-reset" onClick={reset}>
        Reset to defaults
      </button>
    </aside>
  )
}

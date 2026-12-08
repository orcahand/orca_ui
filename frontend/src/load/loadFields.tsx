// Inputs shared by the load test's panels: a plain number, a target typed in
// the operator's unit (N of tendon tension, N·m or mA) and stored in mA, the
// unit switch, and the preview of the set value over one cycle.

import {
  feltAt,
  formatAmount,
  type LoadSettings,
  peakMa,
  perMa,
  type Side,
  sweepOn,
  targetAt,
  type TargetUnit,
  UNITS,
} from './loadStore'
import { NumInput } from '../components/common/NumInput'

export function NumberField({
  label,
  unit,
  value,
  min,
  max,
  step = 1,
  disabled,
  hint,
  onChange,
}: {
  label: string
  unit: string
  value: number
  min: number
  max: number
  step?: number
  disabled?: boolean
  hint?: string
  onChange: (v: number) => void
}) {
  return (
    <label className="load-field" title={hint}>
      <span>{label}</span>
      <NumInput
        value={value}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onChange={(e) => {
          const v = parseFloat(e.target.value)
          if (Number.isFinite(v) && v >= min && v <= max) onChange(v)
        }}
      />
      <small>{unit}</small>
    </label>
  )
}

/** A value for one side, typed in the operator's unit and stored in mA. */
export function TargetField({
  label,
  ma,
  s,
  side,
  min,
  max,
  disabled,
  hint,
  onChange,
}: {
  label: string
  ma: number
  s: LoadSettings
  side: Side
  min: number
  max: number
  disabled?: boolean
  hint?: string
  onChange: (ma: number) => void
}) {
  const factor = perMa(s, side, s.targetUnit)
  const unit = factor === null ? 'ma' : s.targetUnit
  const k = factor ?? 1
  const shown = +(ma * k).toFixed(UNITS[unit].digits + 1)
  const others = (['n', 'nm', 'ma'] as TargetUnit[])
    .filter((u) => u !== unit)
    .map((u) => {
      const f = perMa(s, side, u)
      return f === null ? null : `${(ma * f).toFixed(UNITS[u].digits)} ${UNITS[u].label}`
    })
    .filter(Boolean)
    .join(' · ')
  return (
    <label className="load-field" title={hint}>
      <span>{label}</span>
      <NumInput
        value={shown}
        step={UNITS[unit].step}
        min={min * k}
        max={max * k}
        disabled={disabled}
        onChange={(e) => {
          const v = parseFloat(e.target.value)
          if (!Number.isFinite(v)) return
          const next = Math.round((v / k) * 10) / 10
          if (next >= min && next <= max) onChange(next)
        }}
      />
      <small title={others}>{UNITS[unit].label}</small>
    </label>
  )
}

export function UnitSwitch({ s, onChange }: { s: LoadSettings; onChange: (u: TargetUnit) => void }) {
  return (
    <span className="load-unit" role="group" aria-label="unit">
      {(['n', 'nm', 'ma'] as const).map((u) => (
        <button
          key={u}
          className={`btn btn-secondary ${s.targetUnit === u ? 'on' : ''}`}
          title={u === 'n' ? 'tendon tension: torque / spool radius' : u === 'nm' ? 'shaft torque' : 'motor current'}
          onClick={() => onChange(u)}
        >
          {UNITS[u].label}
        </button>
      ))}
    </span>
  )
}

/** The set value over one cycle (or across a sweep), in the operator's unit. */
export function ProfilePreview({ s, ceiling, slackMa }: { s: LoadSettings; ceiling: number | null; slackMa: number | null }) {
  const w = 300
  const h = 80
  const left = 52
  const sweep = sweepOn(s)
  const closed = s.control === 'closed'
  const top = Math.max(peakMa(s), 1) * 1.15
  const y = (ma: number) => h / 2 - (ma / top) * (h / 2 - 6)
  const x = (p: number) => left + p * (w - left - 4)
  const points: string[] = []
  for (let i = 0; i <= 200; i++) {
    const p = i / 200
    let v: number
    if (sweep) {
      const step = Math.min(s.sweepSteps - 1, Math.floor(p * s.sweepSteps))
      v = s.sweepFromMa + ((s.sweepToMa - s.sweepFromMa) * step) / (s.sweepSteps - 1)
    } else v = closed ? targetAt(s, p) : feltAt(s, p)
    points.push(`${x(p).toFixed(1)},${y(v).toFixed(1)}`)
  }
  const peak = peakMa(s)
  const lines = [
    ...(ceiling !== null && ceiling < top ? [{ ma: ceiling, cls: 'ceiling', text: 'ceiling' }] : []),
    ...(slackMa !== null && slackMa < top ? [{ ma: slackMa, cls: 'ceiling', text: 'slack' }] : []),
  ]
  return (
    <svg className="load-preview" viewBox={`0 0 ${w} ${h + 14}`} width="100%" aria-hidden>
      {lines.map((l) => (
        <g key={l.text}>
          <line x1={left} x2={w - 4} y1={y(l.ma)} y2={y(l.ma)} className={l.cls} />
          <line x1={left} x2={w - 4} y1={y(-l.ma)} y2={y(-l.ma)} className={l.cls} />
          <text x={w - 6} y={y(l.ma) - 2} textAnchor="end" className="label">{l.text}</text>
        </g>
      ))}
      <line x1={left} x2={w - 4} y1={h / 2} y2={h / 2} className="zero" />
      {!sweep && <line x1={x(0.5)} x2={x(0.5)} y1={2} y2={h - 2} className="zero" />}
      <polyline points={points.join(' ')} className="trace" />
      <text x={left - 4} y={y(peak) + 3} textAnchor="end" className="label">{formatAmount(s, peak)}</text>
      <text x={left - 4} y={h / 2 + 3} textAnchor="end" className="label">0</text>
      {sweep ? (
        <text x={left} y={h + 11} className="label">
          {s.sweepSteps} steps × {s.sweepCycles} cycles
        </text>
      ) : (
        <>
          <text x={left + 2} y={h + 11} className="label">A → B</text>
          <text x={x(0.5) + 2} y={h + 11} className="label">B → A</text>
        </>
      )}
      <text x={w - 6} y={10} textAnchor="end" className="label">{closed ? 'against motion' : 'brakes'}</text>
      <text x={w - 6} y={h - 3} textAnchor="end" className="label">{closed ? 'with motion' : 'helps'}</text>
    </svg>
  )
}

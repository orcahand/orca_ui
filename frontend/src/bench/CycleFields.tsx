// The cycle definition's inputs: speed, hold, count or nonstop, the motion
// profile (triangle, sine, trapezoid, S-curve, square), start end. One component for a motor card and for the defaults row,
// so the two never drift apart.

import { CYCLE_MODES, type CycleMode, type CycleSettings } from './benchStore'

export function CycleFields({
  value,
  onChange,
  disabled,
}: {
  value: CycleSettings
  onChange: (patch: Partial<CycleSettings>) => void
  disabled?: boolean
}) {
  const number = (
    key: 'speedDegS' | 'holdS' | 'cycles' | 'accelDegS2',
    text: string,
    min: number,
    integer = false,
  ) => {
    const parsed = integer ? parseInt(text, 10) : parseFloat(text)
    if (Number.isFinite(parsed) && parsed >= min) onChange({ [key]: parsed })
  }

  return (
    <div className="bench-fields">
      <label
        className="stress-field"
        title={value.mode === 'glide' ? 'shaft speed each leg glides at' : 'top shaft speed of each leg'}
      >
        {value.mode === 'glide' || value.mode === 'step' ? 'speed' : 'peak'}
        <input
          type="number"
          min={1}
          max={2000}
          step={10}
          value={value.speedDegS}
          disabled={disabled}
          onChange={(e) => number('speedDegS', e.target.value, 1)}
        />
        °/s
      </label>
      <label className="stress-field" title="dwell at each end after arriving">
        hold
        <input
          type="number"
          min={0}
          max={60}
          step={0.1}
          value={value.holdS}
          disabled={disabled}
          onChange={(e) => number('holdS', e.target.value, 0)}
        />
        s
      </label>
      <label className="stress-field">
        cycles
        <input
          type="number"
          min={1}
          step={10}
          value={value.cycles}
          disabled={disabled || value.loop}
          onChange={(e) => number('cycles', e.target.value, 1, true)}
        />
      </label>
      <label className="stress-field bench-check" title="run until stopped">
        <input
          type="checkbox"
          checked={value.loop}
          disabled={disabled}
          onChange={(e) => onChange({ loop: e.target.checked })}
        />
        ∞
      </label>
      <label
        className="stress-field bench-motion"
        title={CYCLE_MODES.find((m) => m.mode === value.mode)?.hint}
      >
        motion
        <select
          value={value.mode}
          disabled={disabled}
          onChange={(e) => onChange({ mode: e.target.value as CycleMode })}
        >
          {CYCLE_MODES.map((m) => (
            <option key={m.mode} value={m.mode} title={m.hint}>
              {m.label}
            </option>
          ))}
        </select>
      </label>
      {value.mode === 'trapezoid' && (
        <label className="stress-field" title="acceleration and deceleration of each leg">
          accel
          <input
            type="number"
            min={1}
            max={100000}
            step={100}
            value={value.accelDegS2}
            disabled={disabled}
            onChange={(e) => number('accelDegS2', e.target.value, 1)}
          />
          °/s²
        </label>
      )}
      <label className="stress-field bench-check" title="begin each cycle at B instead of A">
        <input
          type="checkbox"
          checked={value.startAt === 'b'}
          disabled={disabled}
          onChange={(e) => onChange({ startAt: e.target.checked ? 'b' : 'a' })}
        />
        start at B
      </label>
    </div>
  )
}

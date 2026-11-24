// The load test's definition and the run buttons: which motor is under test
// and which one loads it, the coupling check that tells the load which way
// to push, the load itself (constant or a profile over the cycle, with a
// preview), the limits that end a run by themselves, logging and Slack.
// Everything the operation validates is checked here too, so Start says
// why it is off instead of bouncing a 409.

import { useState } from 'react'
import { api } from '../api/rest'
import type { LoadControl, LoadDirection, LoadExtra, LoadKind, LoadWaveform } from '../api/types'
import { motorLabel, useBenchStore } from '../bench/benchStore'
import { useAppStore } from '../state/appStore'
import { isOperationActive, operationLabel, useOperationStore } from '../state/operationStore'
import { checkPair, DEFAULT_STEP_DEG } from '../thermal/pairCheck'
import { specOf } from './motorSpecs'
import { feltAt, ffGain, ktDut, type LoadSettings, peakMa, runParams, sweepOn, targetAt, useLoadStore } from './loadStore'

function ProfilePreview({ s, ceiling }: { s: LoadSettings; ceiling: number | null }) {
  const w = 240
  const h = 64
  const top = Math.max(peakMa(s), ceiling ?? 0, 1)
  const y = (ma: number) => h / 2 - (ma / top) * (h / 2 - 4)
  const points: string[] = []
  const closed = s.control === 'closed'
  const sweep = sweepOn(s)
  for (let i = 0; i <= 200; i++) {
    const p = i / 200
    let v: number
    if (sweep) {
      const step = Math.min(s.sweepSteps - 1, Math.floor(p * s.sweepSteps))
      v = s.sweepFromMa + ((s.sweepToMa - s.sweepFromMa) * step) / (s.sweepSteps - 1)
    } else v = closed ? targetAt(s, p) : feltAt(s, p)
    points.push(`${(p * w).toFixed(1)},${y(v).toFixed(1)}`)
  }
  return (
    <svg className="load-preview" viewBox={`0 0 ${w} ${h + 12}`} width={w} height={h + 12} aria-hidden>
      {ceiling !== null && (
        <>
          <line x1={0} x2={w} y1={y(ceiling)} y2={y(ceiling)} className="ceiling" />
          <line x1={0} x2={w} y1={y(-ceiling)} y2={y(-ceiling)} className="ceiling" />
        </>
      )}
      <line x1={0} x2={w} y1={h / 2} y2={h / 2} className="zero" />
      {!sweep && <line x1={w / 2} x2={w / 2} y1={2} y2={h - 2} className="zero" />}
      <polyline points={points.join(' ')} className="trace" />
      {sweep ? (
        <text x={2} y={h + 10} className="label">
          {s.sweepSteps} steps × {s.sweepCycles} cycles
        </text>
      ) : (
        <>
          <text x={2} y={h + 10} className="label">A → B</text>
          <text x={w / 2 + 2} y={h + 10} className="label">B → A</text>
        </>
      )}
      <text x={w - 2} y={10} textAnchor="end" className="label">{closed ? 'DUT pushes' : 'brakes'}</text>
      <text x={w - 2} y={h - 3} textAnchor="end" className="label">{closed ? 'DUT held back' : 'helps'}</text>
    </svg>
  )
}

function NumberField({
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
      <input
        type="number"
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

/** A DUT target, typed in N·m or mA and stored in mA. */
function TargetField({
  label,
  ma,
  s,
  min,
  max,
  disabled,
  hint,
  onChange,
}: {
  label: string
  ma: number
  s: LoadSettings
  min: number
  max: number
  disabled?: boolean
  hint?: string
  onChange: (ma: number) => void
}) {
  const kt = ktDut(s)
  const inNm = s.targetUnit === 'nm' && kt !== null
  const shown = inNm ? +((ma * (kt as number)) / 1000).toFixed(3) : ma
  return (
    <label className="load-field" title={hint}>
      <span>{label}</span>
      <input
        type="number"
        value={shown}
        step={inNm ? 0.01 : 5}
        min={inNm ? (min * (kt as number)) / 1000 : min}
        max={inNm ? (max * (kt as number)) / 1000 : max}
        disabled={disabled}
        onChange={(e) => {
          const v = parseFloat(e.target.value)
          if (!Number.isFinite(v)) return
          const next = inNm ? Math.round(((v * 1000) / (kt as number)) * 10) / 10 : v
          if (next >= min && next <= max) onChange(next)
        }}
      />
      <small>
        {inNm ? `N·m = ${Math.round(ma)} mA` : kt !== null ? `mA = ${((ma * kt) / 1000).toFixed(3)} N·m` : 'mA'}
      </small>
    </label>
  )
}

export function LoadSetup({ connected }: { connected: boolean }) {
  const s = useLoadStore((st) => st.settings)
  const patch = useLoadStore((st) => st.patchSettings)
  const roles = useLoadStore((st) => st.roles)
  const coupling = useLoadStore((st) => st.coupling)
  const setCoupling = useLoadStore((st) => st.setCoupling)
  const checking = useLoadStore((st) => st.checking)
  const checkMessage = useLoadStore((st) => st.checkMessage)
  const setChecking = useLoadStore((st) => st.setChecking)
  const slackConfigured = useLoadStore((st) => st.slackConfigured)
  const motors = useBenchStore((st) => st.motors)
  const dutSetup = useBenchStore((st) => (roles.dut !== null ? st.setup[roles.dut] : undefined))
  const control = useAppStore((st) => st.control)
  const setError = useAppStore((st) => st.setError)
  const operation = useOperationStore((st) => st.operation)
  const [busy, setBusy] = useState(false)

  const active = isOperationActive(operation)
  const ours = active && operation?.kind === 'motor_load'
  const paused = ours && operation?.state === 'paused'
  const log = ours ? ((operation?.extra as LoadExtra | null)?.log ?? null) : null
  const logging = log ? log.on : s.logCsv
  const ceiling = control?.max_current ?? null
  const held = control?.held_motors ?? []
  const peak = peakMa(s)
  const label = (id: number) => motorLabel(motors, id)
  const disabled = ours

  let blocked: string | null = null
  if (!connected) blocked = 'no motor bus'
  else if (active) blocked = `${operationLabel(operation!.kind)} is running`
  else if (control && control.control_source !== 'manual') blocked = `control is owned by ${control.control_owner}`
  else if (roles.dut === null || roles.load === null) blocked = 'pick the motor under test and the load'
  else if (roles.dut === roles.load) blocked = 'the motor under test cannot also be the load'
  else if (!dutSetup || dutSetup.a === null || dutSetup.b === null)
    blocked = `set A and B on ${label(roles.dut)}`
  else if (coupling.sense === null) blocked = 'run the coupling check first'
  else if (s.control === 'open' && specOf(s.loadModel)?.noCurrentControl)
    blocked = `the ${s.loadModel} has no current control — use DUT torque, closed loop`
  else if (peak <= 0) blocked = s.control === 'closed' ? 'the DUT torque target is zero' : 'the load is zero everywhere'
  else if (ceiling !== null && peak > ceiling)
    blocked = `${s.control === 'closed' ? 'the DUT target' : 'the load'} peaks at ${Math.round(peak)} mA, above the ${ceiling} mA ceiling`
  else {
    const loose = [roles.dut, roles.load].filter((id) => !held.includes(id))
    if (loose.length > 0) blocked = `hold ${loose.map(label).join(' and ')} first`
  }

  // The DUT pushes with at most the ceiling. Open control: the load current
  // that matches that is ceiling × feedforward (1.0 for two equal motors at
  // 1:1), and a load past it stalls the DUT. Closed control: a target near
  // the ceiling leaves the loop no headroom.
  let overpower: string | null = null
  if (!blocked && ceiling !== null && ceiling > 0) {
    if (s.control === 'open') {
      const match = ceiling * ffGain(s, coupling.ratio)
      if (peak >= match)
        overpower = `the load (${Math.round(peak)} mA) out-pushes the DUT's ${ceiling} mA ceiling (≈ ${Math.round(match)} mA of load) — it will stall`
      else if (peak >= 0.8 * match)
        overpower = `the load is ${Math.round((100 * peak) / match)} % of what the DUT can push — little margin to move`
    } else if (peak >= 0.9 * ceiling) {
      overpower = `the DUT target is ${Math.round((100 * peak) / ceiling)} % of its ${ceiling} mA ceiling — the loop has no headroom`
    }
  }

  const call = async (action: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await action()
      setError(null)
    } catch (error) {
      setError(String((error as Error).message ?? error))
    } finally {
      setBusy(false)
    }
  }

  const start = () => {
    if (blocked || roles.dut === null || roles.load === null || !dutSetup || coupling.sense === null) return
    const params = runParams(
      { dut: roles.dut, load: roles.load },
      { ...coupling, sense: coupling.sense },
      { ...dutSetup, a: dutSetup.a as number, b: dutSetup.b as number },
      s,
      slackConfigured,
    )
    return call(() => api.operationStart('motor_load', { ...params }))
  }

  const toggleLog = () => {
    const next = !logging
    patch({ logCsv: next })
    if (ours) void call(() => api.operationInput(next ? 'log on' : 'log off'))
  }

  const canCheck =
    connected &&
    !active &&
    !checking &&
    roles.dut !== null &&
    roles.load !== null &&
    roles.dut !== roles.load &&
    held.includes(roles.dut) &&
    held.includes(roles.load)

  const runCheck = async () => {
    if (roles.dut === null || roles.load === null) return
    setChecking(true, null)
    const result = await checkPair({ a: roles.dut, b: roles.load, opposed: false }, label, DEFAULT_STEP_DEG)
    if (result.ok && result.sense !== 0) {
      setCoupling({ sense: result.sense, checkedAt: new Date().toISOString() })
      setChecking(
        false,
        result.sense > 0
          ? `coupled: the load turns the same way as ${label(roles.dut)}`
          : `coupled: the load turns the opposite way to ${label(roles.dut)}`,
      )
    } else {
      setChecking(false, result.error ? `${result.message}: ${result.error}` : result.message)
    }
  }

  return (
    <section className="panel load-setup">
      <div className="panel-header">
        <h2>Test</h2>
        <span className="panel-hint">
          {roles.dut !== null && roles.load !== null
            ? `${label(roles.load)} loads ${label(roles.dut)}`
            : 'pick the two motors'}
        </span>
      </div>

      <div className="bench-run-buttons">
        {!ours ? (
          <button
            className="btn btn-primary bench-start"
            disabled={busy || blocked !== null}
            title={blocked ?? 'cycle the motor under test against the load until the count is done or a limit stops it'}
            onClick={() => void start()}
          >
            ▶ Start
          </button>
        ) : (
          <>
            <button
              className="btn btn-secondary"
              disabled={busy}
              title="pause holds both motors where they are; the load keeps pushing"
              onClick={() => void call(() => (paused ? api.operationResume() : api.operationPause()))}
            >
              {paused ? '▶ Resume' : '❚❚ Pause'}
            </button>
            <button className="btn btn-danger" disabled={busy} onClick={() => void call(() => api.operationStop())}>
              ■ Stop
            </button>
          </>
        )}
        {blocked && !ours && <span className="bench-blocked">{blocked}</span>}
        {overpower && !ours && <span className="bench-blocked load-warn">⚠ {overpower}</span>}
        <label
          className={`bench-log-toggle ${logging ? 'on' : ''}`}
          title="write one row per cycle and samples of both motors to a CSV in the model's logs/ folder"
        >
          <input type="checkbox" checked={logging} disabled={busy} onChange={toggleLog} />
          Log CSV
          {log && log.rows > 0 && <small>{log.rows.toLocaleString()} rows</small>}
        </label>
        <label
          className={`bench-log-toggle ${s.slack && slackConfigured ? 'on' : ''}`}
          title={
            slackConfigured
              ? 'post a line to Slack when the run starts and a summary when it ends'
              : 'Slack is off: start orca-bench with ORCA_UI_SLACK_WEBHOOK set to an Incoming Webhook URL'
          }
        >
          <input
            type="checkbox"
            checked={s.slack && slackConfigured}
            disabled={disabled || !slackConfigured}
            onChange={(e) => patch({ slack: e.target.checked })}
          />
          Slack
        </label>
      </div>

      <div className="load-groups">
        <div className="load-group">
          <span className="load-group-title">coupling</span>
          <div className="load-coupling">
            <button
              className="btn btn-secondary"
              disabled={!canCheck || disabled}
              title={
                canCheck
                  ? `turns each motor ±${DEFAULT_STEP_DEG}° with the other released and watches whether, and which way, the other follows`
                  : 'hold both motors first'
              }
              onClick={() => void runCheck()}
            >
              {checking ? 'checking…' : 'Check coupling'}
            </button>
            <span className={coupling.sense === null ? 'warn' : 'ok'}>
              {checkMessage ??
                (coupling.sense === null
                  ? 'not checked'
                  : `${coupling.sense > 0 ? 'same direction' : 'opposite directions'}${coupling.checkedAt ? ` · checked ${new Date(coupling.checkedAt).toLocaleDateString()}` : ''}`)}
            </span>
          </div>
          <NumberField
            label="ratio"
            unit="load° per DUT°"
            value={coupling.ratio}
            min={0.01}
            max={100}
            step={0.01}
            disabled={disabled}
            hint="1 for shafts coupled directly; the gear or pulley ratio otherwise. Used for the slip check."
            onChange={(v) => setCoupling({ ratio: v })}
          />
        </div>

        <div className="load-group">
          <span className="load-group-title">load</span>
          <div className="load-options">
            {(
              [
                ['closed', 'DUT torque, closed loop', 'set the torque the motor under test works at; the load adjusts its current to hold it'],
                ['open', 'load current, open loop', "set the load motor's current directly"],
              ] as [LoadControl, string, string][]
            ).map(([value, text, hint]) => (
              <label key={value} className={`load-option ${s.control === value ? 'on' : ''}`} title={hint}>
                <input
                  type="radio"
                  name="load-control"
                  checked={s.control === value}
                  disabled={disabled}
                  onChange={() => patch({ control: value })}
                />
                {text}
              </label>
            ))}
          </div>
          <div className="load-options">
            {(
              [
                ['constant', 'constant'],
                ['profile', 'profile over the cycle'],
              ] as [LoadKind, string][]
            ).map(([value, text]) => (
              <label key={value} className={`load-option ${s.loadKind === value ? 'on' : ''}`}>
                <input
                  type="radio"
                  name="load-kind"
                  checked={s.loadKind === value}
                  disabled={disabled}
                  onChange={() => patch({ loadKind: value })}
                />
                {text}
              </label>
            ))}
            {s.control === 'closed' && (
              <span className="load-unit" role="group" aria-label="target unit">
                {(['nm', 'ma'] as const).map((u) => (
                  <button
                    key={u}
                    className={`btn btn-secondary ${s.targetUnit === u ? 'on' : ''}`}
                    onClick={() => patch({ targetUnit: u })}
                  >
                    {u === 'nm' ? 'N·m' : 'mA'}
                  </button>
                ))}
              </span>
            )}
          </div>
          {s.control === 'open' && (
            <div className="load-options">
              {(
                [
                  ['oppose', 'always brakes', 'the load flips with the motion and resists both legs'],
                  ['fixed', 'fixed direction', 'the load pulls one way throughout, like a weight: it brakes A→B and helps B→A'],
                ] as [LoadDirection, string, string][]
              ).map(([value, text, hint]) => (
                <label key={value} className={`load-option ${s.direction === value ? 'on' : ''}`} title={hint}>
                  <input
                    type="radio"
                    name="load-direction"
                    checked={s.direction === value}
                    disabled={disabled}
                    onChange={() => patch({ direction: value })}
                  />
                  {text}
                </label>
              ))}
            </div>
          )}
          {s.control === 'closed' ? (
            s.loadKind === 'constant' ? (
              <>
                {!s.sweep && (
                  <TargetField
                    label="DUT torque"
                    ma={s.loadMa}
                    s={s}
                    min={-(ceiling ?? 5000)}
                    max={ceiling ?? 5000}
                    disabled={disabled}
                    hint="held on both legs and at both ends; positive: the DUT pushes against the load, negative: the load drives the DUT"
                    onChange={(v) => patch({ loadMa: v })}
                  />
                )}
                <label className="load-field load-check" title="step the target from one torque to another, a number of cycles per step">
                  <input type="checkbox" checked={s.sweep} disabled={disabled} onChange={(e) => patch({ sweep: e.target.checked })} />
                  <span>sweep a range of torques</span>
                </label>
                {s.sweep && (
                  <>
                    <TargetField label="from" ma={s.sweepFromMa} s={s} min={-(ceiling ?? 5000)} max={ceiling ?? 5000} disabled={disabled} onChange={(v) => patch({ sweepFromMa: v })} />
                    <TargetField label="to" ma={s.sweepToMa} s={s} min={-(ceiling ?? 5000)} max={ceiling ?? 5000} disabled={disabled} onChange={(v) => patch({ sweepToMa: v })} />
                    <NumberField label="steps" unit="" value={s.sweepSteps} min={2} max={50} disabled={disabled} onChange={(v) => patch({ sweepSteps: Math.round(v) })} />
                    <NumberField
                      label="cycles per step"
                      unit={`= ${(s.sweepSteps * s.sweepCycles).toLocaleString()} cycles`}
                      value={s.sweepCycles}
                      min={1}
                      max={1000000}
                      disabled={disabled}
                      hint="the sweep sets the run's cycle count; the motor card's count is not used"
                      onChange={(v) => patch({ sweepCycles: Math.round(v) })}
                    />
                  </>
                )}
              </>
            ) : (
              <>
                <div className="load-options">
                  {(['sine', 'square', 'ramp'] as LoadWaveform[]).map((value) => (
                    <label key={value} className={`load-option ${s.waveform === value ? 'on' : ''}`}>
                      <input type="radio" name="load-waveform" checked={s.waveform === value} disabled={disabled} onChange={() => patch({ waveform: value })} />
                      {value}
                    </label>
                  ))}
                </div>
                <TargetField label="offset" ma={s.offsetMa} s={s} min={-(ceiling ?? 5000)} max={ceiling ?? 5000} disabled={disabled} onChange={(v) => patch({ offsetMa: v })} />
                <TargetField label="amplitude" ma={s.amplitudeMa} s={s} min={0} max={ceiling ?? 5000} disabled={disabled} onChange={(v) => patch({ amplitudeMa: v })} />
              </>
            )
          ) : s.loadKind === 'constant' ? (
            <NumberField
              label="current"
              unit="mA"
              value={s.loadMa}
              min={-(ceiling ?? 5000)}
              max={ceiling ?? 5000}
              disabled={disabled}
              hint="Goal Current of the load motor; negative turns a fixed load around"
              onChange={(v) => patch({ loadMa: v })}
            />
          ) : (
            <>
              <div className="load-options">
                {(['sine', 'square', 'ramp'] as LoadWaveform[]).map((value) => (
                  <label key={value} className={`load-option ${s.waveform === value ? 'on' : ''}`}>
                    <input type="radio" name="load-waveform" checked={s.waveform === value} disabled={disabled} onChange={() => patch({ waveform: value })} />
                    {value}
                  </label>
                ))}
              </div>
              <NumberField label="offset" unit="mA" value={s.offsetMa} min={-(ceiling ?? 5000)} max={ceiling ?? 5000} disabled={disabled} onChange={(v) => patch({ offsetMa: v })} />
              <NumberField label="amplitude" unit="mA" value={s.amplitudeMa} min={0} max={ceiling ?? 5000} disabled={disabled} onChange={(v) => patch({ amplitudeMa: v })} />
            </>
          )}
          {s.control === 'closed' && (
            <details className="load-tuning">
              <summary>
                loop tuning · kp {s.kp} · ki {s.ki}/s · feedforward {ffGain(s, coupling.ratio).toFixed(2)}
              </summary>
              <NumberField
                label="kp"
                unit="load mA per mA of error"
                value={s.kp}
                min={0}
                max={5}
                step={0.05}
                disabled={disabled}
                hint="proportional gain; raise for a faster response, lower if the current rings"
                onChange={(v) => patch({ kp: v })}
              />
              <NumberField
                label="ki"
                unit="/s"
                value={s.ki}
                min={0}
                max={50}
                step={0.5}
                disabled={disabled}
                hint="integral gain: removes the steady error; too high and the torque overshoots after each turnaround"
                onChange={(v) => patch({ ki: v })}
              />
              <NumberField
                label="load PWM limit"
                unit="% (no current control)"
                value={s.pwmLimitPct}
                min={1}
                max={100}
                disabled={disabled}
                hint="only for a load motor without current control (e.g. XC430-T240BB), which is driven by PWM; this caps its braking output"
                onChange={(v) => patch({ pwmLimitPct: v })}
              />
              <small>
                feedforward = Kt of the DUT / (Kt of the load × ratio), from the datasheet models under the torque chart; a
                PWM-driven load also gets its back-EMF cancelled from the measured speed
              </small>
            </details>
          )}
          <ProfilePreview s={s} ceiling={ceiling} />
          <span className={`load-peak ${ceiling !== null && peak > ceiling ? 'err' : ''}`}>
            {s.control === 'closed' ? 'DUT target peaks at' : 'peak'} {Math.round(peak)} mA
            {ceiling !== null ? ` of ${ceiling} mA ceiling` : ''}
            {s.control === 'closed' && ceiling !== null && peak > 0.85 * ceiling && peak <= ceiling
              ? ' — close to the ceiling: the DUT may not hold it'
              : ''}
          </span>
        </div>

        <div className="load-group">
          <span className="load-group-title">stop when</span>
          <NumberField label="DUT temperature" unit="°C" value={s.dutTempLimitC} min={30} max={70} disabled={disabled} onChange={(v) => patch({ dutTempLimitC: v })} />
          <NumberField label="load temperature" unit="°C" value={s.loadTempLimitC} min={30} max={70} disabled={disabled} onChange={(v) => patch({ loadTempLimitC: v })} />
          <NumberField
            label="legs short in a row"
            unit="legs"
            value={s.stallLegs}
            min={1}
            max={100}
            disabled={disabled}
            hint="a leg is short when the motor under test settles further than the tolerance below from its end"
            onChange={(v) => patch({ stallLegs: Math.round(v) })}
          />
          <NumberField label="short by more than" unit="°" value={s.stallTolDeg} min={0.5} max={90} step={0.5} disabled={disabled} onChange={(v) => patch({ stallTolDeg: v })} />
          <NumberField
            label="tracking error over"
            unit="° (0 off)"
            value={s.trackErrDeg}
            min={0}
            max={360}
            step={0.5}
            disabled={disabled}
            hint="worst lag of the shaft behind its command during a cycle (not measured in square motion)"
            onChange={(v) => patch({ trackErrDeg: v })}
          />
          <NumberField
            label="drift over baseline"
            unit="% (0 off)"
            value={s.driftPct}
            min={0}
            max={1000}
            disabled={disabled}
            hint="peak current or tracking error of the last 5 cycles this far above the first 20"
            onChange={(v) => patch({ driftPct: v })}
          />
          <NumberField
            label="load shaft slips"
            unit="°"
            value={s.slipDeg}
            min={1}
            max={720}
            disabled={disabled}
            hint="the coupling's play (the swing between the shafts) is learned in the first cycle; the load shaft this far outside it means the coupling let go"
            onChange={(v) => patch({ slipDeg: v })}
          />
        </div>
      </div>
    </section>
  )
}

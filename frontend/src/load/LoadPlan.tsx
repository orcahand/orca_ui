// The load test as the operator says it: a picture of the bench (who moves,
// who pulls, where the tension is set and where it is measured), the few
// questions that define the test, the run read back as one sentence, and
// Start. Everything the operation validates is checked here too, so Start
// says why it is off instead of bouncing a 409.

import { useState } from 'react'
import { api } from '../api/rest'
import type { LoadDirection, LoadExtra, LoadWaveform } from '../api/types'
import { motorLabel, useBenchStore } from '../bench/benchStore'
import { useAppStore } from '../state/appStore'
import { isOperationActive, operationLabel, useOperationStore } from '../state/operationStore'
import { LoadDiagram } from './LoadDiagram'
import { NumberField, ProfilePreview, TargetField, UnitSwitch } from './loadFields'
import {
  ffGain,
  formatAmount,
  type LoadSettings,
  type LoadShape,
  newtonsPerMa,
  peakMa,
  peakTensionN,
  runParams,
  setSide,
  shapeOf,
  shapePatch,
  useLoadStore,
} from './loadStore'

function Choice<T extends string>({
  value,
  options,
  disabled,
  onChange,
}: {
  value: T
  options: { value: T; title: string; sub: string; off?: string | null }[]
  disabled?: boolean
  onChange: (v: T) => void
}) {
  return (
    <div className="plan-choices">
      {options.map((o) => (
        <button
          key={o.value}
          className={`plan-choice ${value === o.value ? 'on' : ''}`}
          disabled={disabled || !!o.off}
          title={o.off ?? undefined}
          onClick={() => onChange(o.value)}
        >
          <b>{o.title}</b>
          <span>{o.off ?? o.sub}</span>
        </button>
      ))}
    </div>
  )
}

/** The run in one sentence per motor, from the settings as they stand. */
function describe(s: LoadSettings, dutName: string, loadName: string): string {
  if (s.control === 'drag') {
    return `${loadName} pulls along with ${dutName}: both turn the same way and carry half the drag each, so neither brakes the other. The two pulls together are what it takes to draw the tendon through the tubes — the friction baseline.`
  }
  const shape = shapeOf(s)
  const a = (ma: number) => formatAmount(s, ma)
  let amount: string
  if (shape === 'constant') amount = a(s.loadMa)
  else if (shape === 'sweep')
    amount = `${a(s.sweepFromMa)}, stepping to ${a(s.sweepToMa)} in ${s.sweepSteps} steps of ${s.sweepCycles} cycles`
  else amount = `${a(s.offsetMa)} ± ${a(s.amplitudeMa)} as a ${s.waveform} over each cycle`
  if (s.control === 'closed') {
    return `${loadName} adjusts its pull so that ${dutName} always works against ${amount} of tendon tension. The bench measures the tension that arrives at ${loadName}; what goes missing on the way is the friction.`
  }
  const way =
    s.direction === 'oppose' ? `against ${dutName} on both legs, like a brake` : 'always the same way, like a hanging weight'
  return `${loadName} pulls with ${amount}, ${way}. The bench measures the tension ${dutName} needs to move it; the difference is the friction.`
}

export function LoadPlan({ connected }: { connected: boolean }) {
  const s = useLoadStore((st) => st.settings)
  const patch = useLoadStore((st) => st.patchSettings)
  const roles = useLoadStore((st) => st.roles)
  const coupling = useLoadStore((st) => st.coupling)
  const slackConfigured = useLoadStore((st) => st.slackConfigured)
  const motors = useBenchStore((st) => st.motors)
  const dutSetup = useBenchStore((st) => (roles.dut !== null ? st.setup[roles.dut] : undefined))
  const patchMotor = useBenchStore((st) => st.patchMotor)
  const control = useAppStore((st) => st.control)
  const setError = useAppStore((st) => st.setError)
  const operation = useOperationStore((st) => st.operation)
  const [busy, setBusy] = useState(false)

  const active = isOperationActive(operation)
  const ours = active && operation?.kind === 'motor_load'
  const paused = ours && operation?.state === 'paused'
  const extra = operation?.kind === 'motor_load' ? (operation.extra as LoadExtra | null) : null
  const live = ours ? (extra?.live ?? null) : null
  const log = ours ? (extra?.log ?? null) : null
  const logging = log ? log.on : s.logCsv
  const ceiling = control?.max_current ?? null
  const held = control?.held_motors ?? []
  const peak = peakMa(s)
  const peakN = peakTensionN(s)
  const side = setSide(s)
  const perN = newtonsPerMa(s, side)
  const slackMa = s.pretensionN > 0 && perN ? (2 * s.pretensionN) / perN : null
  const disabled = ours
  const shape = shapeOf(s)
  const closed = s.control === 'closed'
  const drag = s.control === 'drag'

  const label = (id: number) => motorLabel(motors, id)
  const dutName = roles.dut !== null ? label(roles.dut) : 'the moving motor'
  const loadName = roles.load !== null ? label(roles.load) : 'the pulling motor'

  let blocked: string | null = null
  if (!connected) blocked = 'no motor bus'
  else if (active && !ours) blocked = `${operationLabel(operation!.kind)} is running`
  else if (control && control.control_source !== 'manual' && !ours) blocked = `control is owned by ${control.control_owner}`
  else if (roles.dut === null || roles.load === null) blocked = 'pick which motor moves and which one pulls'
  else if (roles.dut === roles.load) blocked = 'the moving motor cannot also be the pulling one'
  else if (!dutSetup || dutSetup.a === null || dutSetup.b === null) blocked = `set A and B on ${label(roles.dut)}'s card`
  else if (coupling.sense === null) blocked = 'run the coupling check (Setup, left) first'
  else if (peak <= 0 && !drag) blocked = 'the tension is zero everywhere'
  else if (ceiling !== null && peak > ceiling)
    blocked = `${formatAmount(s, peak)} needs ${Math.round(peak)} mA, above the ${ceiling} mA current ceiling`
  else if (slackMa !== null && peakN !== null && peak > slackMa)
    blocked = `${peakN.toFixed(1)} N is past the ${(2 * s.pretensionN).toFixed(1)} N a ${s.pretensionN} N pretension keeps taut — the slack strand could jump its spool`
  else {
    const loose = [roles.dut, roles.load].filter((id) => !held.includes(id))
    if (loose.length > 0) blocked = `hold ${loose.map(label).join(' and ')} first`
  }

  // Open control: a pull past what the moving motor can answer stalls it.
  // Closed control: a target near the ceiling leaves the loop no headroom.
  let warning: string | null = null
  if (!blocked && ceiling !== null && ceiling > 0) {
    if (s.control === 'open') {
      const match = ceiling * ffGain(s, coupling.ratio)
      if (peak >= match) warning = `${loadName} out-pulls what ${dutName} can answer at its ${ceiling} mA ceiling — it will stall`
      else if (peak >= 0.8 * match) warning = `${loadName} pulls ${Math.round((100 * peak) / match)} % of what ${dutName} can answer — little margin`
    } else if (closed && peak >= 0.9 * ceiling) {
      warning = `${formatAmount(s, peak)} is ${Math.round((100 * peak) / ceiling)} % of ${dutName}'s current ceiling — the loop has no headroom`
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

  const motion =
    dutSetup && dutSetup.a !== null && dutSetup.b !== null
      ? `${dutSetup.a.toFixed(0)}° ↔ ${dutSetup.b.toFixed(0)}° at ${dutSetup.speedDegS}°/s, ${
          shape === 'sweep' ? `${s.sweepSteps * s.sweepCycles} cycles` : dutSetup.loop ? 'nonstop' : `${dutSetup.cycles} cycles`
        }`
      : 'A and B not set yet'
  const setText = drag ? 'half the drag' : shape === 'constant' ? formatAmount(s, s.loadMa) : shape === 'sweep' ? `${formatAmount(s, s.sweepFromMa)} → ${formatAmount(s, s.sweepToMa)}` : `${formatAmount(s, s.offsetMa)} ± ${formatAmount(s, s.amplitudeMa)}`
  const dutNow = live?.dut_tension_n ?? null
  const loadNow = live?.load_tension_n ?? null
  const friction = dutNow !== null && loadNow !== null ? dutNow - loadNow : null
  const fieldMin = -(ceiling ?? 5000)
  const fieldMax = ceiling ?? 5000

  return (
    <section className="panel load-plan">
      <div className="panel-header">
        <h2>Load test</h2>
        <span className="panel-hint">friction of the Bowden tubes between two motors</span>
        <div className="header-spacer" />
        <div className="bench-run-buttons">
          {!ours ? (
            <button
              className="btn btn-primary bench-start"
              disabled={busy || blocked !== null}
              title={blocked ?? 'run until the cycles are done or a stop limit trips'}
              onClick={() => void start()}
            >
              ▶ Start
            </button>
          ) : (
            <>
              <button
                className="btn btn-secondary"
                disabled={busy}
                title="pause holds both motors where they are; the pull stays on"
                onClick={() => void call(() => (paused ? api.operationResume() : api.operationPause()))}
              >
                {paused ? '▶ Resume' : '❚❚ Pause'}
              </button>
              <button className="btn btn-danger" disabled={busy} onClick={() => void call(() => api.operationStop())}>
                ■ Stop
              </button>
            </>
          )}
          <label className={`bench-log-toggle ${logging ? 'on' : ''}`} title="one row per cycle and samples of both motors to a CSV in the model's logs/ folder">
            <input type="checkbox" checked={logging} disabled={busy} onChange={toggleLog} />
            Log CSV
            {log && log.rows > 0 && <small>{log.rows.toLocaleString()} rows</small>}
          </label>
          <label
            className={`bench-log-toggle ${s.slack && slackConfigured ? 'on' : ''}`}
            title={slackConfigured ? 'post to Slack when the run starts and ends' : 'Slack is off: start orca-bench with ORCA_UI_SLACK_WEBHOOK set'}
          >
            <input type="checkbox" checked={s.slack && slackConfigured} disabled={disabled || !slackConfigured} onChange={(e) => patch({ slack: e.target.checked })} />
            Slack
          </label>
        </div>
      </div>

      <LoadDiagram
        dut={{ name: dutName, role: 'MOVES A ↔ B', set: closed ? setText : null, now: dutNow }}
        load={{ name: loadName, role: drag ? 'PULLS ALONG' : 'PULLS', set: s.control === 'open' ? setText : null, now: loadNow }}
        friction={friction}
        idle={drag ? 'sum of both pulls' : 'set − measured'}
      />

      <div className="plan-roles">
        <div className="load-dut">
          <b>{dutName} moves</b> {motion}
          <small> — A, B and speed set on its card</small>
        </div>
        <div className="load-load">
          <b>{loadName} {drag ? 'pulls along' : 'pulls'}</b>{' '}
          {drag
            ? `the same way ${dutName} turns, as hard as it takes to carry half the drag`
            : closed
              ? `as hard as it takes to keep ${setText} at ${dutName}`
              : `with ${setText}`}
        </div>
      </div>

      {roles.dut !== null && dutSetup && (
        <div className="plan-cycles">
          {shape === 'sweep' && !drag ? (
            <span>
              cycles: <b>{(s.sweepSteps * s.sweepCycles).toLocaleString()}</b>
              <small> — set by the steps below ({s.sweepSteps} × {s.sweepCycles})</small>
            </span>
          ) : (
            <>
              <NumberField
                label="cycles"
                unit={dutSetup.loop ? '' : 'A → B → A each'}
                value={dutSetup.cycles}
                min={1}
                max={100000000}
                disabled={disabled || dutSetup.loop}
                onChange={(v) => patchMotor(roles.dut as number, { cycles: Math.round(v) })}
              />
              <label className={`bench-log-toggle ${dutSetup.loop ? 'on' : ''}`} title="run until you press Stop or a stop limit trips">
                <input
                  type="checkbox"
                  checked={dutSetup.loop}
                  disabled={disabled}
                  onChange={(e) => patchMotor(roles.dut as number, { loop: e.target.checked })}
                />
                infinite
              </label>
            </>
          )}
        </div>
      )}

      <div className="plan-questions">
        <div className="plan-q">
          <span className="plan-q-title">1 · Which end do you set?</span>
          <Choice
            value={s.control}
            disabled={disabled}
            onChange={(v) => patch({ control: v, ...(v !== 'closed' && shape === 'sweep' ? shapePatch('constant') : {}) })}
            options={[
              { value: 'closed', title: `Tension at ${dutName}`, sub: `${loadName} adjusts its pull to hold it; measured: what arrives at ${loadName}` },
              {
                value: 'open',
                title: `Pull of ${loadName}`,
                sub: `${loadName} pulls with a fixed force; measured: what ${dutName} needs to move`,
              },
              {
                value: 'drag',
                title: 'Neither — pull along',
                sub: `both turn the same way and share the drag; measured: what it takes to draw the tendon through (baseline)`,
              },
            ]}
          />
          {s.control === 'open' && (
            <Choice<LoadDirection>
              value={s.direction}
              disabled={disabled}
              onChange={(v) => patch({ direction: v })}
              options={[
                { value: 'oppose', title: 'Against both ways', sub: 'brakes A→B and B→A' },
                { value: 'fixed', title: 'Always one way', sub: 'like a hanging weight: brakes one leg, helps the other' },
              ]}
            />
          )}
        </div>

        {drag ? (
          <div className="plan-q plan-q-wide">
            <span className="plan-q-title">Nothing to set</span>
            <p className="plan-note">
              Run this with the tubes as they are in the test you want to compare, at the same speed. Afterwards press{' '}
              <b>Use as friction baseline</b> under Run: later runs then show their friction above it — what the load adds on top
              of moving the tendon. Run it again when the routing or the tensioning changes.
            </p>
            {s.frictionBaseline && (
              <p className="plan-note">
                Baseline now: A→B {s.frictionBaseline.abN?.toFixed(2) ?? '—'} N · B→A {s.frictionBaseline.baN?.toFixed(2) ?? '—'} N,
                from {s.frictionBaseline.cycles} cycles on {new Date(s.frictionBaseline.at).toLocaleString()}{' '}
                <button className="btn btn-secondary" disabled={disabled} onClick={() => patch({ frictionBaseline: null })}>
                  Clear
                </button>
              </p>
            )}
          </div>
        ) : (
          <>
        <div className="plan-q">
          <span className="plan-q-title">2 · How does it change?</span>
          <Choice<LoadShape>
            value={shape}
            disabled={disabled}
            onChange={(v) => patch(shapePatch(v))}
            options={[
              { value: 'constant', title: 'Constant', sub: 'the same through every cycle' },
              { value: 'profile', title: 'Within each cycle', sub: 'sine, square or ramp over A→B→A' },
              {
                value: 'sweep',
                title: 'Steps up',
                sub: 'a range of tensions, a block of cycles each',
                off: closed ? null : `set the tension at ${dutName} to step it`,
              },
            ]}
          />
        </div>

        <div className="plan-q">
          <span className="plan-q-title">
            3 · How much? <UnitSwitch s={s} onChange={(u) => patch({ targetUnit: u })} />
          </span>
          {shape === 'constant' && (
            <TargetField
              label={closed ? `tension at ${dutName}` : `pull of ${loadName}`}
              side={side}
              ma={s.loadMa}
              s={s}
              min={fieldMin}
              max={fieldMax}
              disabled={disabled}
              onChange={(v) => patch({ loadMa: v })}
            />
          )}
          {shape === 'sweep' && (
            <>
              <TargetField label="from" side={side} ma={s.sweepFromMa} s={s} min={fieldMin} max={fieldMax} disabled={disabled} onChange={(v) => patch({ sweepFromMa: v })} />
              <TargetField label="to" side={side} ma={s.sweepToMa} s={s} min={fieldMin} max={fieldMax} disabled={disabled} onChange={(v) => patch({ sweepToMa: v })} />
              <NumberField label="steps" unit="" value={s.sweepSteps} min={2} max={50} disabled={disabled} onChange={(v) => patch({ sweepSteps: Math.round(v) })} />
              <NumberField
                label="cycles per step"
                unit={`= ${(s.sweepSteps * s.sweepCycles).toLocaleString()}`}
                value={s.sweepCycles}
                min={1}
                max={1000000}
                disabled={disabled}
                hint="the steps set the run's cycle count; the motor card's count is not used"
                onChange={(v) => patch({ sweepCycles: Math.round(v) })}
              />
            </>
          )}
          {shape === 'profile' && (
            <>
              <div className="load-options">
                {(['sine', 'square', 'ramp'] as LoadWaveform[]).map((value) => (
                  <label key={value} className={`load-option ${s.waveform === value ? 'on' : ''}`}>
                    <input type="radio" name="load-waveform" checked={s.waveform === value} disabled={disabled} onChange={() => patch({ waveform: value })} />
                    {value}
                  </label>
                ))}
              </div>
              <TargetField label="middle" side={side} ma={s.offsetMa} s={s} min={fieldMin} max={fieldMax} disabled={disabled} onChange={(v) => patch({ offsetMa: v })} />
              <TargetField label="± swing" side={side} ma={s.amplitudeMa} s={s} min={0} max={fieldMax} disabled={disabled} onChange={(v) => patch({ amplitudeMa: v })} />
            </>
          )}
          <ProfilePreview s={s} ceiling={ceiling} slackMa={slackMa} />
        </div>
          </>
        )}
      </div>

      <p className="plan-sentence">
        <b>This run:</b> {roles.dut !== null ? `${dutName} moves ${motion}. ` : ''}
        {describe(s, dutName, loadName)}
      </p>
      {blocked && !ours && <p className="bench-blocked">Start is off: {blocked}</p>}
      {warning && !ours && <p className="bench-blocked load-warn">⚠ {warning}</p>}
    </section>
  )
}

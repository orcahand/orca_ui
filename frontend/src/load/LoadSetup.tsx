// The load test's setup, below what the test is: the coupling check that
// tells the pulling motor which way to pull, the tendon loop (spool radii,
// pretension), the closed loop's tuning, and the limits that end a run.

import type { ReactNode } from 'react'
import { motorLabel, useBenchStore } from '../bench/benchStore'
import { useAppStore } from '../state/appStore'
import { isOperationActive, useOperationStore } from '../state/operationStore'
import { checkPair, DEFAULT_STEP_DEG } from '../thermal/pairCheck'
import { NumberField } from './loadFields'
import { DEFAULT_SETTINGS, ffGain, internalOf, peakTensionN, type Side, useLoadStore } from './loadStore'

function Section({ title, summary, open, children }: { title: string; summary: string; open?: boolean; children: ReactNode }) {
  return (
    <details className="load-section" open={open}>
      <summary>
        <span className="load-group-title">{title}</span>
        <span className="load-section-summary">{summary}</span>
      </summary>
      <div className="load-group">{children}</div>
    </details>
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
  const motors = useBenchStore((st) => st.motors)
  const control = useAppStore((st) => st.control)
  const operation = useOperationStore((st) => st.operation)

  const active = isOperationActive(operation)
  const disabled = active && operation?.kind === 'motor_load'
  const held = control?.held_motors ?? []
  const label = (id: number) => motorLabel(motors, id)
  const peakN = peakTensionN(s)
  const slackAtN = s.pretensionN > 0 ? 2 * s.pretensionN : null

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
          ? `coupled: ${label(roles.load)} turns the same way as ${label(roles.dut)}`
          : `coupled: ${label(roles.load)} turns the opposite way to ${label(roles.dut)}`,
      )
    } else {
      setChecking(false, result.error ? `${result.message}: ${result.error}` : result.message)
    }
  }

  const gearLine = (side: Side) => {
    const model = side === 'dut' ? s.dutModel : s.loadModel
    const drag = internalOf(s, side)
    const who = side === 'dut' ? 'moving' : 'pulling'
    return (
      <div key={side} className="load-gear">
        <span className={drag ? 'ok' : 'warn'}>
          {who} motor ({model}):{' '}
          {drag
            ? `${drag.up.coulomb.toFixed(1)} / ${drag.down.coulomb.toFixed(1)} mN·m up / down, from id ${drag.motorId} on ${new Date(drag.at).toLocaleDateString()}`
            : 'no no-load run saved for this model'}
        </span>
        {drag && (
          <button
            className="btn btn-secondary"
            disabled={disabled}
            onClick={() => {
              const rest = { ...s.internalDrag }
              delete rest[model]
              patch({ internalDrag: rest })
            }}
          >
            Forget
          </button>
        )}
      </div>
    )
  }
  const gearCount = (internalOf(s, 'dut') ? 1 : 0) + (internalOf(s, 'load') ? 1 : 0)

  const couplingText =
    coupling.sense === null ? 'not checked' : coupling.sense > 0 ? 'same direction' : 'opposite directions'

  return (
    <section className="panel load-setup">
      <div className="panel-header">
        <h2>Setup</h2>
        <span className="panel-hint">once per bench</span>
      </div>

      <div className="load-groups">
        <Section title="coupling" summary={couplingText} open={coupling.sense === null}>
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
                `${couplingText}${coupling.checkedAt ? ` · checked ${new Date(coupling.checkedAt).toLocaleDateString()}` : ''}`}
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
            hint="1 for equal spools; moving spool radius / pulling spool radius otherwise. Used for the slip check."
            onChange={(v) => setCoupling({ ratio: v })}
          />
        </Section>

        <Section
          title="tendon"
          summary={`${s.dutSpoolMm} / ${s.loadSpoolMm} mm spools${s.pretensionN > 0 ? ` · ${s.pretensionN} N pretension` : ''}`}
        >
          <NumberField
            label="moving spool radius"
            unit="mm"
            value={s.dutSpoolMm}
            min={0.5}
            max={200}
            step={0.5}
            disabled={disabled}
            hint="tension = torque / radius"
            onChange={(v) => patch({ dutSpoolMm: v })}
          />
          <NumberField
            label="pulling spool radius"
            unit="mm"
            value={s.loadSpoolMm}
            min={0.5}
            max={200}
            step={0.5}
            disabled={disabled}
            onChange={(v) => patch({ loadSpoolMm: v })}
          />
          <NumberField
            label="pretension"
            unit="N (optional)"
            value={s.pretensionN}
            min={0}
            max={1000}
            step={0.5}
            disabled={disabled}
            hint="the loop's tension at rest, if you know it. A spool raises one strand and lowers the other by half its pull, so past twice the pretension the other strand goes slack; with it set, such a run is refused"
            onChange={(v) => patch({ pretensionN: v })}
          />
          <small className={`load-peak ${slackAtN !== null && peakN !== null && peakN > slackAtN ? 'err' : ''}`}>
            {slackAtN !== null
              ? `the loop stays taut up to ${slackAtN.toFixed(1)} N${peakN !== null ? `; this test peaks at ${peakN.toFixed(1)} N` : ''}`
              : 'pretension not measured: nothing checks that the loop stays taut, so watch the slack side'}
          </small>
        </Section>

        <Section title="gearbox drag" summary={gearCount === 2 ? 'both taken out' : gearCount === 1 ? 'one of two taken out' : 'not taken out'}>
          <small className="load-peak">
            Each motor's own drag from a no-load run (the panel below, "Use as … gearbox drag"), per model. A run takes it
            out of the friction at each leg's speed and shows what is left as the tubes alone.
          </small>
          {gearLine('dut')}
          {gearLine('load')}
        </Section>

        {s.control !== 'open' && (
          <Section title="loop tuning" summary={`kp ${s.kp} · ki ${s.ki}/s · feedforward ${ffGain(s, coupling.ratio).toFixed(2)}`}>
            <small className="load-peak">
              {s.control === 'drag'
                ? 'The pulling motor raises its help until it carries as much as the moving motor; each direction learns its share and keeps it from cycle to cycle. Lower both gains if the pulls swing.'
                : 'Regulates only while the moving motor moves; each direction learns its own correction and keeps it from cycle to cycle. Lower both gains if the tension still swings.'}
            </small>
            <NumberField
              label="kp"
              unit="mA per mA of error"
              value={s.kp}
              min={0}
              max={5}
              step={0.05}
              disabled={disabled}
              hint="proportional gain; raise for a faster response, lower if the tension rings"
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
              hint="integral gain: removes the steady error; too high and the tension overshoots after each turnaround"
              onChange={(v) => patch({ ki: v })}
            />
            <NumberField
              label="PWM limit"
              unit="% (no current control)"
              value={s.pwmLimitPct}
              min={1}
              max={100}
              disabled={disabled}
              hint="only for a pulling motor without current control (e.g. XC430-T240BB), which is driven by PWM"
              onChange={(v) => patch({ pwmLimitPct: v })}
            />
            <button
              className="btn btn-secondary"
              disabled={disabled || (s.kp === DEFAULT_SETTINGS.kp && s.ki === DEFAULT_SETTINGS.ki)}
              onClick={() => patch({ kp: DEFAULT_SETTINGS.kp, ki: DEFAULT_SETTINGS.ki })}
            >
              Reset to kp {DEFAULT_SETTINGS.kp} · ki {DEFAULT_SETTINGS.ki}
            </button>
          </Section>
        )}

        <Section
          title="stop when"
          summary={`${s.dutTempLimitC}/${s.loadTempLimitC} °C · ${s.stallLegs} short legs${s.driftPct > 0 ? ` · +${s.driftPct}% drift` : ''}`}
        >
          <NumberField label="moving motor temp." unit="°C" value={s.dutTempLimitC} min={30} max={70} disabled={disabled} onChange={(v) => patch({ dutTempLimitC: v })} />
          <NumberField label="pulling motor temp." unit="°C" value={s.loadTempLimitC} min={30} max={70} disabled={disabled} onChange={(v) => patch({ loadTempLimitC: v })} />
          <NumberField
            label="legs short in a row"
            unit="legs"
            value={s.stallLegs}
            min={1}
            max={100}
            disabled={disabled}
            hint="a leg is short when the moving motor settles further than the tolerance below from its end"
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
            hint="worst lag of the shaft behind its command during a cycle"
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
            label="pulling shaft slips"
            unit="°"
            value={s.slipDeg}
            min={1}
            max={720}
            disabled={disabled}
            hint="the loop's play is learned in the first cycle; the pulling shaft this far outside it means the tendon let go"
            onChange={(v) => patch({ slipDeg: v })}
          />
        </Section>
      </div>
    </section>
  )
}

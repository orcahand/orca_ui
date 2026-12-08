// No-load drag of one motor with nothing on its shaft: it strokes between its
// ends at a few speeds, and the current it draws at constant speed — turned
// into torque with the datasheet — is what its motor and gearbox take to turn.
// Per direction a line through the speeds splits that into a constant drag
// and a part that grows with speed.

import { useEffect, useState } from 'react'
import { api } from '../api/rest'
import type { NoLoadFit, NoLoadReport } from '../api/types'
import { BENCH_BAUD } from '../bench/BusPanel'
import { MotorCard } from '../bench/MotorCard'
import { motorLabel, useBenchStore } from '../bench/benchStore'
import { useAppStore } from '../state/appStore'
import { isOperationActive, operationLabel, useOperationStore } from '../state/operationStore'
import { NumberField } from './loadFields'
import { type DragLine, useLoadStore } from './loadStore'
import { MOTOR_SPECS, ktAt, specOf, stallNmAt } from './motorSpecs'

const parseSpeeds = (text: string) =>
  [...new Set(text.split(/[\s,;]+/).map(Number).filter((v) => Number.isFinite(v) && v > 0))].sort((a, b) => a - b)

function FitChart({ report, mNm }: { report: Omit<NoLoadReport, 'live'>; mNm: (raw: number) => number }) {
  const w = 300
  const h = 120
  const left = 40
  const bottom = h - 16
  const pts = report.steps.flatMap((s) =>
    (['up', 'down'] as const).flatMap((side) => {
      const bin = s[side]
      return bin ? [{ side, x: s.speed_deg_s, y: mNm(bin.current) }] : []
    }),
  )
  if (pts.length === 0) return null
  const maxX = Math.max(...report.speeds_deg_s) * 1.08
  const maxY = Math.max(1, ...pts.map((p) => p.y)) * 1.15
  const minY = Math.min(0, ...pts.map((p) => p.y))
  const x = (v: number) => left + (v / maxX) * (w - left - 6)
  const y = (v: number) => bottom - ((v - minY) / (maxY - minY)) * (bottom - 6)
  const line = (fit: NoLoadFit | null) =>
    fit && fit.viscous !== null
      ? `${x(0)},${y(mNm(fit.coulomb))} ${x(maxX)},${y(mNm(fit.coulomb + fit.viscous * maxX))}`
      : null
  return (
    <svg className="noload-chart" viewBox={`0 0 ${w} ${h}`} width="100%" aria-label="drag torque over speed">
      <line x1={left} x2={w - 4} y1={y(0)} y2={y(0)} className="zero" />
      {(['up', 'down'] as const).map((side) => {
        const l = line(report.fit[side])
        return l ? <polyline key={side} points={l} className={`fit ${side}`} /> : null
      })}
      {pts.map((p, i) => (
        <circle key={i} cx={x(p.x)} cy={y(p.y)} r={3} className={`pt ${p.side}`} />
      ))}
      <text x={left - 4} y={y(maxY / 1.15) + 3} textAnchor="end" className="label">
        {(maxY / 1.15).toFixed(1)}
      </text>
      <text x={left - 4} y={y(0) + 3} textAnchor="end" className="label">0</text>
      <text x={left - 4} y={10} textAnchor="end" className="label">mN·m</text>
      <text x={w - 6} y={h - 3} textAnchor="end" className="label">{Math.round(maxX / 1.08)} °/s</text>
    </svg>
  )
}

export function NoLoadPanel({ connected }: { connected: boolean }) {
  const s = useLoadStore((st) => st.settings)
  const patch = useLoadStore((st) => st.patchSettings)
  const roles = useLoadStore((st) => st.roles)
  const motors = useBenchStore((st) => st.motors)
  const scan = useBenchStore((st) => st.scan)
  const control = useAppStore((st) => st.control)
  const setError = useAppStore((st) => st.setError)
  const operation = useOperationStore((st) => st.operation)
  const [busy, setBusy] = useState(false)
  const [speedText, setSpeedText] = useState(s.noLoadSpeeds.join(', '))

  // Motors the last bus scan heard that the bench config does not drive yet.
  const offBench = (scan?.motors ?? []).filter((m) => !motors.some((b) => b.id === m.id))
  const fallback = motors.find((m) => m.id !== roles.dut && m.id !== roles.load) ?? null
  const known = (id: number | null) => id !== null && (motors.some((m) => m.id === id) || offBench.some((m) => m.id === id))
  const motorId = known(s.noLoadMotor) ? s.noLoadMotor : (offBench[0]?.id ?? fallback?.id ?? null)
  const motor = motors.find((m) => m.id === motorId) ?? null
  const unadded = motor === null ? (offBench.find((m) => m.id === motorId) ?? null) : null
  const oddBaud = unadded !== null && unadded.baud_rate !== BENCH_BAUD
  const setup = useBenchStore((st) => (motorId !== null ? st.setup[motorId] : undefined))

  useEffect(() => setSpeedText(s.noLoadSpeeds.join(', ')), [s.noLoadSpeeds])
  // A bus scan names the motor's model: take it over when the table knows it.
  useEffect(() => {
    const named = specOf(scan?.motors.find((m) => m.id === motorId)?.model_name)?.model
    if (named && named !== s.noLoadModel) patch({ noLoadModel: named })
  }, [scan, motorId, s.noLoadModel, patch])

  const active = isOperationActive(operation)
  const ours = operation?.kind === 'motor_noload' ? operation : null
  const running = ours !== null && active
  const fresh = (ours ? (ours.result ?? ours.extra) : null) as NoLoadReport | null
  // A finished run is kept in the setup, so a restart still shows it.
  useEffect(() => {
    if (!ours || ours.state !== 'done' || !ours.result || s.noLoadLast?.runId === ours.run_id) return
    const { live: _live, ...result } = ours.result as unknown as NoLoadReport
    void _live
    patch({ noLoadLast: { ...result, runId: ours.run_id, model: s.noLoadModel, at: new Date().toISOString() } })
  }, [ours, s.noLoadLast, s.noLoadModel, patch])
  const last = !fresh && s.noLoadLast ? s.noLoadLast : null
  const report: Omit<NoLoadReport, 'live'> | null = fresh ?? last
  const model = last ? last.model : s.noLoadModel
  const spec = specOf(model)
  const nmPerMa = spec ? ktAt(spec, s.supplyV) / 1000 : null
  const mNm = (ma: number) => (nmPerMa === null ? ma : ma * nmPerMa * 1000)
  const torqueText = (ma: number | null | undefined) => (ma == null || nmPerMa === null ? '—' : `${mNm(ma).toFixed(1)} mN·m`)
  const stallMNm = spec ? stallNmAt(spec, s.supplyV) * 1000 : null
  const held = control?.held_motors ?? []
  const label = (id: number) => motorLabel(motors, id)

  let blocked: string | null = null
  if (!connected) blocked = 'no motor bus'
  else if (active && !ours) blocked = `${operationLabel(operation!.kind)} is running`
  else if (motorId === null) blocked = 'pick a motor'
  else if (unadded) blocked = `add id ${unadded.id} to the bench first`
  else if (!held.includes(motorId)) blocked = `hold ${label(motorId)} first`
  else if (!setup || setup.a === null || setup.b === null) blocked = `set A and B on ${label(motorId)}'s card`
  else if (s.noLoadSpeeds.length === 0) blocked = 'give at least one speed'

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

  // The bench config drives only the motors it lists: add the picked one
  // (lowest free number) and reconnect, as the Bus panel's Apply does.
  const addToBench = () => {
    if (!unadded) return
    if (!window.confirm(`Add id ${unadded.id} (${unadded.model_name}) to the bench? The session reconnects and the motors are released.`)) return
    const taken = new Set(motors.map((m) => m.number))
    let number = 1
    while (taken.has(number)) number++
    return call(async () => {
      await api.benchMotors([...motors.map((m) => ({ id: m.id, number: m.number })), { id: unadded.id, number }])
      useAppStore.getState().setHandInfo(await api.handInfo())
    })
  }

  const start = () => {
    if (blocked || motorId === null || !setup || setup.a === null || setup.b === null) return
    const params = {
      id: motorId,
      from_deg: setup.a,
      to_deg: setup.b,
      speeds_deg_s: s.noLoadSpeeds,
      strokes: s.noLoadStrokes,
      accel_deg_s2: s.noLoadAccel,
    }
    return call(() => api.operationStart('motor_noload', params))
  }

  const fitText = (fit: NoLoadFit | null) => {
    if (!fit) return '—'
    const base = `${torqueText(fit.coulomb)}`
    return fit.viscous === null ? base : `${base} + ${mNm(fit.viscous * 100).toFixed(2)} per 100 °/s`
  }
  const coulombPct = (fit: NoLoadFit | null) =>
    fit && stallMNm ? ` (${((100 * mNm(fit.coulomb)) / stallMNm).toFixed(1)} % of stall)` : ''
  // The drag the load test subtracts for every motor of this model.
  const saved = s.internalDrag[model] ?? null
  const line = (fit: NoLoadFit | null): DragLine | null =>
    fit ? { coulomb: +mNm(fit.coulomb).toFixed(3), viscous: +mNm(fit.viscous ?? 0).toFixed(5) } : null
  const canSave = !running && report !== null && nmPerMa !== null && (report.fit.up !== null || report.fit.down !== null)
  const save = () => {
    if (!report) return
    const up = line(report.fit.up) ?? line(report.fit.down)
    const down = line(report.fit.down) ?? up
    if (!up || !down) return
    patch({
      internalDrag: {
        ...s.internalDrag,
        [model]: { up, down, motorId: report.motor_id, speeds: report.speeds_deg_s, at: new Date().toISOString() },
      },
    })
  }
  const lagging = report?.steps.some((st) =>
    (['up', 'down'] as const).some((side) => {
      const bin = st[side]
      return bin && Math.abs(bin.speed_deg_s) < 0.9 * st.speed_deg_s
    }),
  )

  return (
    <section className="panel noload">
      <div className="panel-header">
        <h2>No-load drag</h2>
        <span className="panel-hint">a motor with nothing on its shaft: what its motor and gearbox take to turn</span>
        <div className="header-spacer" />
        {running ? (
          <button className="btn btn-danger" disabled={busy} onClick={() => void call(() => api.operationStop())}>
            ■ Stop
          </button>
        ) : (
          <button
            className="btn btn-primary bench-start"
            disabled={busy || blocked !== null}
            title={blocked ?? 'stroke between A and B at each speed and measure the current at constant speed'}
            onClick={() => void start()}
          >
            ▶ Start
          </button>
        )}
      </div>

      <div className="noload-body">
        <div className="noload-motor">
          <label className="load-field">
            <span>motor</span>
            <select
              value={motorId ?? ''}
              disabled={running}
              onChange={(e) => patch({ noLoadMotor: e.target.value === '' ? null : Number(e.target.value) })}
            >
              {motors.map((m) => (
                <option key={m.id} value={m.id}>
                  {label(m.id)}
                  {m.id === roles.dut ? ' (moves)' : m.id === roles.load ? ' (pulls)' : ''}
                </option>
              ))}
              {offBench.map((m) => (
                <option key={m.id} value={m.id}>
                  id {m.id} · {m.model_name} (on the bus, not on the bench)
                </option>
              ))}
            </select>
            <small title={scan ? undefined : 'scan the bus (Bus panel) to list motors the bench does not drive yet'}>
              {scan ? '' : 'scan to list all'}
            </small>
          </label>
          {motor ? (
            <MotorCard motor={motor} connected={connected} role="free" />
          ) : unadded ? (
            <div className="plan-note">
              <p>
                id {unadded.id} ({unadded.model_name}) answers on the bus, but the bench does not drive it yet.
                {oddBaud ? ` It answers at ${unadded.baud_rate.toLocaleString()} baud, not the bench's ${BENCH_BAUD.toLocaleString()} — re-program it in the Bus panel first.` : ''}
              </p>
              <button
                className="btn btn-primary"
                disabled={busy || running || active || oddBaud}
                title="add it to the bench config and reconnect; the motors are released"
                onClick={() => void addToBench()}
              >
                Add to the bench
              </button>
            </div>
          ) : (
            <p className="bench-empty">No motor to pick — scan the bus.</p>
          )}
        </div>

        <div className="noload-plan">
          <label className="load-field" title="the datasheet this motor's torque per amp comes from">
            <span>model</span>
            <select value={s.noLoadModel} disabled={running} onChange={(e) => patch({ noLoadModel: e.target.value })}>
              {MOTOR_SPECS.map((m) => (
                <option key={m.model} value={m.model}>
                  {m.model}
                </option>
              ))}
            </select>
            <small>{spec ? `${ktAt(spec, s.supplyV).toFixed(2)} N·m/A at ${s.supplyV} V` : ''}</small>
          </label>
          <label className="load-field" title="each one is run for the strokes below; more speeds give a better line">
            <span>speeds</span>
            <input
              type="text"
              value={speedText}
              disabled={running}
              onChange={(e) => setSpeedText(e.target.value)}
              onBlur={() => patch({ noLoadSpeeds: parseSpeeds(speedText) })}
            />
            <small>°/s</small>
          </label>
          <NumberField
            label="strokes per speed"
            unit="half up, half down"
            value={s.noLoadStrokes}
            min={2}
            max={100}
            disabled={running}
            onChange={(v) => patch({ noLoadStrokes: Math.round(v) })}
          />
          <NumberField
            label="acceleration"
            unit="°/s²"
            value={s.noLoadAccel}
            min={50}
            max={50000}
            step={50}
            disabled={running}
            hint="only the constant-speed middle of each stroke is measured; faster ramps leave more of it"
            onChange={(v) => patch({ noLoadAccel: v })}
          />
          <p className="plan-note">
            Take everything off the shaft (spool and tendon free), set A and B as far apart as it may turn, then Start. Only
            the constant-speed middle of each stroke counts; up and down are kept apart.
          </p>
          {running && fresh && (
            <p className="plan-note">
              {fresh.speeds_deg_s[fresh.step]}°/s · stroke {fresh.stroke + 1}/{fresh.strokes} · now{' '}
              {fresh.live.current?.toFixed(0) ?? '—'} mA
              {fresh.live.cruising ? ' (measuring)' : ''}
            </p>
          )}
        </div>

        <div className="noload-result">
          {last && (
            <p className="noload-meta">
              last run: id {last.motor_id} ({last.model}), {new Date(last.at).toLocaleString()}
            </p>
          )}
          {report && report.steps.length > 0 ? (
            <>
              <table className="noload-table">
                <thead>
                  <tr>
                    <th>°/s</th>
                    <th>up</th>
                    <th>down</th>
                  </tr>
                </thead>
                <tbody>
                  {report.steps.map((st) => (
                    <tr key={st.speed_deg_s}>
                      <td>{st.speed_deg_s}</td>
                      {(['up', 'down'] as const).map((side) => {
                        const bin = st[side]
                        return (
                          <td
                            key={side}
                            title={
                              bin
                                ? `${bin.current.toFixed(1)} ± ${bin.spread.toFixed(1)} mA, ${bin.samples} samples at ${Math.abs(bin.speed_deg_s).toFixed(0)}°/s measured`
                                : 'no constant-speed samples'
                            }
                          >
                            {bin ? (
                              <>
                                {torqueText(bin.current)} <small>{bin.current.toFixed(0)} mA</small>
                              </>
                            ) : (
                              '—'
                            )}
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
              <FitChart report={report} mNm={mNm} />
              <div className="noload-fit">
                <div>
                  <span className="noload-key up">up</span> {fitText(report.fit.up)}
                  {coulombPct(report.fit.up)}
                </div>
                <div>
                  <span className="noload-key down">down</span> {fitText(report.fit.down)}
                  {coulombPct(report.fit.down)}
                </div>
                {report.rest && (
                  <div title="read in the pauses at the ends, shaft still: part of every reading that is not drag">
                    at rest {report.rest.current.toFixed(0)} mA ({torqueText(report.rest.current)} if read as torque)
                  </div>
                )}
                <div className="noload-meta">
                  {report.temp_start_c != null ? `${report.temp_start_c.toFixed(0)} → ${report.temp_c?.toFixed(0) ?? '—'} °C · ` : ''}
                  {report.elapsed_s.toFixed(0)} s
                  {report.stop_reason === 'temp' ? ' · stopped: temperature limit' : ''}
                  {lagging ? ' · the shaft fell short of some speeds (see the table)' : ''}
                  {report.current_sign === -1 ? ' · this motor reports current against its motion; turned over' : ''}
                </div>
                <div className="noload-save">
                  <button
                    className="btn btn-secondary"
                    disabled={!canSave}
                    title="the load test then subtracts this drag, for each of its motors of this model, from the friction it measures"
                    onClick={save}
                  >
                    Use as {model} gearbox drag
                  </button>
                  <span className="noload-meta">
                    {saved
                      ? `saved: ${saved.up.coulomb.toFixed(1)} / ${saved.down.coulomb.toFixed(1)} mN·m up / down, id ${saved.motorId}, ${new Date(saved.at).toLocaleDateString()}`
                      : 'none saved for this model'}
                  </span>
                </div>
              </div>
            </>
          ) : (
            <>
              <p className="bench-empty">{running ? 'measuring the first speed…' : 'No run yet.'}</p>
              {saved && (
                <p className="noload-meta">
                  {model} gearbox drag saved: {saved.up.coulomb.toFixed(1)} / {saved.down.coulomb.toFixed(1)} mN·m up / down, id{' '}
                  {saved.motorId}, {new Date(saved.at).toLocaleDateString()}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  )
}

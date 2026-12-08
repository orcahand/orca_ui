// Hanging-weight endurance run: every ticked motor lifts its own weighed mass
// through a tendon and its tubes, all together — hold, lower, hold, cycle
// after cycle, overnight if need be. The holds give the friction: after the
// lift the motor holds weight + friction, after lowering weight − friction. A
// motor calibration run hangs the weight straight from the spool, no tube, and
// keeps the motor's own friction; a tube run subtracts it to leave the tube's.
// The operator picks tube or calibration, the weight, the speed and how long
// to run; everything else is fixed for the bench.

import { useState } from 'react'
import { api } from '../api/rest'
import type { HangExtra, HangStation, HangStopReason } from '../api/types'
import { NumInput } from '../components/common/NumInput'
import { MotorCard } from '../bench/MotorCard'
import { seriesColors } from '../bench/BenchChart'
import { motorLabel, useBenchStore } from '../bench/benchStore'
import { formatDuration } from '../bench/useMotorLive'
import { NumberField } from '../load/loadFields'
import { DEFAULT_DUT_MODEL, DEFAULT_SUPPLY_V, ktAt, specOf } from '../load/motorSpecs'
import { useAppStore } from '../state/appStore'
import { isOperationActive, operationLabel, useOperationStore } from '../state/operationStore'
import { usePalette } from '../theme/themeStore'
import { HangCalibrationPanel } from './HangCalibrationPanel'
import { HangCharts } from './HangCharts'
import { HangLiveCharts, type HangTrace } from './HangLiveCharts'
import { useHangStore } from './hangStore'

const G = 9.81
const SPOOL_MM = 10
const ACCEL_DEG_S2 = 900
const HOLD_S = 1
const PAUSE_C = 62
const RESUME_C = 56
const LIMIT_C = 65
const LOG_HZ = 10

const REASON_CLASS: Record<HangStopReason, string> = {
  done: 'ok',
  duration: 'ok',
  stopped: '',
  estop: 'err',
  out: 'err',
  fault: 'err',
  error: 'err',
}

const fmt = (v: number | null | undefined, digits: number, unit: string) =>
  v === null || v === undefined ? '—' : `${v.toFixed(digits)}${unit}`

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="bench-stat">
      <span className="bench-stat-value">{value}</span>
      <span className="bench-stat-label">{label}</span>
    </div>
  )
}

function stationState(st: HangStation, pauseC: number): { text: string; cls: string } {
  if (st.state === 'out') return { text: `out: ${st.out_detail ?? st.out_reason}`, cls: 'err' }
  if (st.state === 'resting')
    return { text: `cooling: ${st.temp_c ?? '—'} °C, moves again at ${RESUME_C} °C`, cls: 'warn' }
  return { text: 'lifting', cls: st.temp_c !== null && st.temp_c >= pauseC - 5 ? 'warn' : 'ok' }
}

export function HangPanel({ connected }: { connected: boolean }) {
  const s = useHangStore((st) => st.s)
  const patch = useHangStore((st) => st.patch)
  const motors = useBenchStore((st) => st.motors)
  const setups = useBenchStore((st) => st.setup)
  const control = useAppStore((st) => st.control)
  const setError = useAppStore((st) => st.setError)
  const operation = useOperationStore((st) => st.operation)
  const palette = usePalette()
  const [busy, setBusy] = useState(false)

  const spec = specOf(DEFAULT_DUT_MODEL)
  const nmPerMa = spec ? ktAt(spec, DEFAULT_SUPPLY_V) / 1000 : null
  const holdingMa = nmPerMa ? (s.massKg * G * (SPOOL_MM / 1000)) / nmPerMa : null
  const ceiling = control?.max_current ?? null
  const held = control?.held_motors ?? []
  const byCycles = s.runBy === 'cycles'
  const calibrating = s.runType === 'calibration'

  const active = isOperationActive(operation)
  const ours = operation?.kind === 'motor_hang' ? operation : null
  const running = ours !== null && active
  const report = (ours ? (ours.extra ?? ours.result) : null) as HangExtra | null

  // While a run is up, its stations are the ones that count; otherwise the ticked motors.
  const used = running && report ? report.stations.map((st) => st.motor_id) : motors.map((m) => m.id).filter((id) => !s.skipped.includes(id))
  const colors = seriesColors(palette, motors.length)
  const colorOf = (id: number) => colors[Math.max(0, motors.findIndex((m) => m.id === id))]

  let blocked: string | null = null
  if (!connected) blocked = 'no motor bus'
  else if (active && !ours) blocked = `${operationLabel(operation!.kind)} is running`
  else if (motors.length === 0) blocked = 'no motor on the bench'
  else if (used.length === 0) blocked = 'tick at least one motor'
  else if (nmPerMa === null) blocked = 'no datasheet for the motor'
  else if (ceiling !== null && holdingMa !== null && holdingMa > 0.8 * ceiling)
    blocked = `holding ${s.massKg} kg takes ~${holdingMa.toFixed(0)} mA, over 80 % of the ${ceiling} mA ceiling`
  else {
    for (const id of used) {
      const setup = setups[id]
      if (!held.includes(id)) blocked = `hold ${motorLabel(motors, id)} first`
      else if (!setup || setup.a === null || setup.b === null) blocked = `set A (bottom) and B (top) on ${motorLabel(motors, id)}`
      if (blocked) break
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
    if (blocked || nmPerMa === null) return
    const until = byCycles ? `${s.cycles} cycles` : `${s.durationH} h`
    const who = used.map((id) => motorLabel(motors, id)).join(', ')
    const ask = calibrating
      ? `Motor calibration: take the tubes out, so each weight hangs straight from its spool. Then lift ${s.massKg} kg on ${who} at ${s.speedDegS}°/s for ${until}? Check there is a pad under each weight.`
      : `Lift ${s.massKg} kg on ${who} through the tubes at ${s.speedDegS}°/s for ${until}? Check every weight hangs free and there is a pad under each.`
    if (!window.confirm(ask)) return
    const params = {
      motors: used.map((id) => ({
        id,
        bottom_deg: setups[id]!.a,
        top_deg: setups[id]!.b,
        angle_deg: s.angles[id] ?? 0,
        ...(calibrating ? {} : { ptfe: s.ptfe.includes(id) }),
      })),
      run_type: s.runType,
      mass_kg: s.massKg,
      spool_radius_mm: SPOOL_MM,
      nm_per_ma: nmPerMa,
      speed_deg_s: s.speedDegS,
      accel_deg_s2: ACCEL_DEG_S2,
      hold_s: HOLD_S,
      cycles: byCycles ? s.cycles : 0,
      duration_h: byCycles ? 0 : s.durationH,
      pause_c: PAUSE_C,
      resume_c: RESUME_C,
      temp_limit_c: LIMIT_C,
      log_hz: LOG_HZ,
    }
    return call(() => api.operationStart('motor_hang', params))
  }

  // Hand the cycle to the board: it then runs with no computer attached.
  const board = useAppStore((st) => st.status?.board_run ?? null)
  const unset = used.find((id) => setups[id]?.a == null || setups[id]?.b == null)
  let boardBlocked: string | null = null
  if (!connected) boardBlocked = 'not connected'
  else if (!board?.capable) boardBlocked = 'this board needs the standalone firmware (FW 4) first'
  else if (used.length === 0) boardBlocked = 'tick at least one motor'
  else if (unset !== undefined) boardBlocked = `set A (bottom) and B (top) on ${motorLabel(motors, unset)}`
  const runOnBoard = () => {
    if (boardBlocked) return
    const who = used.map((id) => motorLabel(motors, id)).join(', ')
    const ask =
      `Hand the cycle to the board? It will lift ${who} between A and B at ${s.speedDegS}°/s forever, with no laptop, ` +
      'and start again by itself every time the power comes back.\n\n' +
      'The motors let go now, so every weight sinks to its rest — that is where the board starts from after each power cut. ' +
      'Check each weight can come down freely and there is a pad under it.'
    if (!window.confirm(ask)) return
    return call(() =>
      api.operationStart('board_run', {
        motors: used.map((id) => ({ id, bottom_deg: setups[id]!.a, top_deg: setups[id]!.b })),
        speed_deg_s: s.speedDegS,
        accel_deg_s2: ACCEL_DEG_S2,
        hold_s: HOLD_S,
        pause_temp_c: PAUSE_C,
        resume_temp_c: RESUME_C,
      }),
    )
  }

  const toggle = (id: number) =>
    patch({ skipped: s.skipped.includes(id) ? s.skipped.filter((x) => x !== id) : [...s.skipped, id] })
  const togglePtfe = (id: number) =>
    patch({ ptfe: s.ptfe.includes(id) ? s.ptfe.filter((x) => x !== id) : [...s.ptfe, id] })
  // While running, show what the run was started with.
  const ptfeOf = (id: number) => {
    const st = running ? report?.stations.find((x) => x.motor_id === id) : undefined
    return st ? st.ptfe === true : s.ptfe.includes(id)
  }
  const angleOf = (id: number) => {
    const st = running ? report?.stations.find((x) => x.motor_id === id) : undefined
    return st ? (st.angle_deg ?? 0) : (s.angles[id] ?? 0)
  }

  const tubeRun = report?.run_type === 'tube'

  const remaining =
    report && running
      ? report.cycles
        ? ((report.cycles - report.cycle) * report.elapsed_s) / Math.max(1, report.cycle)
        : report.duration_h
          ? report.duration_h * 3600 - report.elapsed_s
          : null
      : null

  const traces: HangTrace[] = used.map((id) => {
    const setup = setups[id]
    const station = report?.stations.find((st) => st.motor_id === id)
    const a = station?.bottom_deg ?? setup?.a ?? null
    const b = station?.top_deg ?? setup?.b ?? null
    return {
      id,
      label: motorLabel(motors, id),
      color: colorOf(id),
      a,
      b,
      orient: Math.sign((b ?? 1) - (a ?? 0)) * (station?.current_sign ?? 1),
    }
  })

  return (
    <section className="panel hang">
      <div className="panel-header">
        <h2>Hanging weight</h2>
        <span className="panel-hint">
          {calibrating
            ? 'motor calibration: each ticked motor lifts its weight straight from the spool, no tube'
            : 'each ticked motor lifts its own weight through the tubes, all together'}
        </span>
        <div className="header-spacer" />
        {running ? (
          <button className="btn btn-danger" disabled={busy} onClick={() => void call(() => api.operationStop())}>
            ■ Stop
          </button>
        ) : (
          <>
            <button
              className="btn btn-secondary"
              disabled={busy || boardBlocked !== null}
              title={boardBlocked ?? 'store this cycle on the board: it runs between A and B forever with no laptop, and starts again after every power cut'}
              onClick={() => void runOnBoard()}
            >
              ⏻ Run on the board
            </button>
            <button
              className="btn btn-primary bench-start"
              disabled={busy || blocked !== null}
              title={blocked ?? 'lift and lower the weights between A and B'}
              onClick={() => void start()}
            >
              ▶ Start
            </button>
          </>
        )}
      </div>

      <div className="hang-plan">
        <div className="hang-run-type">
          <span>run</span>
          <span className="load-window" role="group" aria-label="run type">
            {(
              [
                ['tube', 'tube test'],
                ['calibration', 'motor calibration (no tube)'],
              ] as const
            ).map(([k, text]) => (
              <button key={k} className={`btn btn-secondary ${s.runType === k ? 'on' : ''}`} disabled={running}
                onClick={() => patch({ runType: k })}>
                {text}
              </button>
            ))}
          </span>
        </div>
        <NumberField label="weight" unit="kg on each motor" value={s.massKg} min={0.01} max={20} step={0.01}
          disabled={running} onChange={(v) => patch({ massKg: v })} />
        <NumberField label="speed" unit="°/s" value={s.speedDegS} min={10} max={1500} step={10}
          disabled={running} onChange={(v) => patch({ speedDegS: v })} />
        <label className="load-field">
          <span>run for</span>
          <NumInput
            value={byCycles ? s.cycles : s.durationH}
            min={byCycles ? 1 : 0.1}
            max={byCycles ? 10_000_000 : 240}
            step={byCycles ? 100 : 0.5}
            disabled={running}
            onChange={(e) => {
              const v = parseFloat(e.target.value)
              if (!Number.isFinite(v) || v <= 0) return
              patch(byCycles ? { cycles: Math.round(v) } : { durationH: Math.min(v, 240) })
            }}
          />
          <span className="load-window" role="group" aria-label="run for">
            {(['cycles', 'hours'] as const).map((k) => (
              <button key={k} className={`btn btn-secondary ${s.runBy === k ? 'on' : ''}`} disabled={running}
                onClick={(e) => {
                  e.preventDefault()
                  patch({ runBy: k })
                }}>
                {k}
              </button>
            ))}
          </span>
        </label>
      </div>
      {holdingMa !== null && (
        <p className="noload-meta">
          each motor holds {(s.massKg * G).toFixed(1)} N with ~{holdingMa.toFixed(0)} mA{ceiling !== null ? ` of ${ceiling} mA` : ''}
          {' '}· a motor at {PAUSE_C} °C rests at the bottom until {RESUME_C} °C, at {LIMIT_C} °C it drops out
        </p>
      )}

      <HangCalibrationPanel
        massKg={s.massKg}
        running={running}
        labelOf={(id) => motorLabel(motors, id)}
        colorOf={colorOf}
      />

      {motors.length === 0 ? (
        <p className="bench-empty">No motor on the bench — scan the bus.</p>
      ) : (
        <div className="bench-motors hang-stations">
          {motors.map((m) => {
            const on = used.includes(m.id)
            return (
              <div key={m.id} className={`hang-station ${on ? '' : 'excluded'}`}>
                <label className="hang-check" style={{ color: on ? colorOf(m.id) : undefined }}>
                  <input type="checkbox" checked={on} disabled={running} onChange={() => toggle(m.id)} />
                  {motorLabel(motors, m.id)} lifts a weight
                </label>
                {calibrating ? (
                  <span className="hang-check hang-tube">no tube (calibration)</span>
                ) : (
                  <label className="hang-check hang-tube">
                    <input type="checkbox" checked={ptfeOf(m.id)} disabled={running || !on} onChange={() => togglePtfe(m.id)} />
                    PTFE inside its tube
                  </label>
                )}
                <label className="hang-check hang-tube">
                  angle motor → bearing
                  <NumInput className="hang-angle" value={angleOf(m.id)} min={0} max={360} step={5} disabled={running || !on}
                    onChange={(e) => {
                      const v = parseFloat(e.target.value)
                      if (Number.isFinite(v) && v >= 0 && v <= 360) patch({ angles: { ...s.angles, [m.id]: v } })
                    }} />
                  °
                </label>
                <MotorCard motor={m} connected={connected} role="hang" />
              </div>
            )
          })}
        </div>
      )}
      <p className="plan-note">
        On each motor: hold it, jog its weight down and <b>Set A</b> (bottom), then up and <b>Set B</b> (top).
      </p>

      <h3 className="hang-section">Status</h3>
      {report ? (
        <div className="hang-status">
          <div className="bench-stats">
            <Stat label="cycles" value={String(report.cycle)} />
            <Stat label="elapsed" value={formatDuration(report.elapsed_s)} />
            {remaining !== null && <Stat label="left" value={formatDuration(remaining)} />}
            <Stat label="lifting" value={`${report.stations.filter((st) => st.state === 'active').length} / ${report.stations.length}`} />
            <Stat label="run" value={report.run_type === 'calibration' ? 'calibration' : 'tube test'} />
          </div>
          <table className="noload-table hang-table">
            <thead>
              <tr>
                <th>motor</th>
                <th>state</th>
                <th>cycles</th>
                <th>temp</th>
                <th title="weight × (hold after lifting − hold after lowering) / (their sum), last cycle — the motor's own friction included">hold friction</th>
                {tubeRun && <th title="hold friction less the motor's own at this weight, from its calibration">tube friction</th>}
                <th className="moving" title="(lifting − lowering current) / 2 while moving, last cycle — unreliable where the motor reads load, not current">friction moving</th>
                <th className="moving" title="friction while moving as a share of the lifting force">lost lifting</th>
                <th className="moving" title="(lifting + lowering force) / 2 against the weight — off from 100 % means the current-to-force conversion is">weight seen</th>
                <th>now</th>
              </tr>
            </thead>
            <tbody>
              {report.stations.map((st) => {
                const state = stationState(st, report.pause_c)
                return (
                  <tr key={st.motor_id}>
                    <td style={{ color: colorOf(st.motor_id) }}>
                      {motorLabel(motors, st.motor_id)}
                      {st.ptfe !== null && <span className="hang-tube-tag">{st.ptfe ? ' · PTFE' : ' · no PTFE'}</span>}
                      {!!st.angle_deg && <span className="hang-tube-tag">{` · ${st.angle_deg}°`}</span>}
                    </td>
                    <td className={state.cls}>{state.text}</td>
                    <td>{st.cycle}</td>
                    <td className={st.temp_c !== null && st.temp_c >= report.pause_c ? 'warn' : ''}>{fmt(st.temp_c, 0, ' °C')}</td>
                    <td>
                      {fmt(st.last?.hold_friction_n, 2, ' N')}
                      {st.last?.hold_friction_pct != null && <small> {st.last.hold_friction_pct.toFixed(1)} %</small>}
                    </td>
                    {tubeRun &&
                      (st.motor_friction_n === null ? (
                        <td className="warn">no calibration for this weight</td>
                      ) : (
                        <td title={`motor's own: ${st.motor_friction_n.toFixed(2)} N`}>{fmt(st.last?.tube_friction_n, 2, ' N')}</td>
                      ))}
                    <td className="moving">{fmt(st.last?.friction_n, 2, ' N')}</td>
                    <td className="moving">{fmt(st.last?.loss_pct, 0, ' %')}</td>
                    <td className="moving">{fmt(st.last?.weight_pct, 0, ' %')}</td>
                    <td>{fmt(st.live.current, 0, ' mA')}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <p className="plan-note">
            {running ? (
              `${report.phase} at ${report.speed_deg_s}°/s`
            ) : (
              <span className={REASON_CLASS[report.stop_reason ?? 'stopped'] ?? ''}>
                ended: {report.stop_detail ?? report.stop_reason ?? '—'}
              </span>
            )}
          </p>
          <p className="noload-meta" title={report.log.dir}>
            log: {report.log.files.join(', ')} · {report.log.rows.toLocaleString()} rows
          </p>
        </div>
      ) : (
        <p className="bench-empty">No run yet.</p>
      )}

      {traces.length > 0 && (
        <>
          <h3 className="hang-section">Live</h3>
          <HangLiveCharts
            traces={traces}
            nmPerMa={nmPerMa}
            radiusM={SPOOL_MM / 1000}
            weightN={s.massKg * G}
            speed={running && report ? report.speed_deg_s : s.speedDegS}
            ceiling={ceiling}
            pauseC={PAUSE_C}
            limitC={LIMIT_C}
          />
        </>
      )}
      <h3 className="hang-section">Per cycle</h3>
      <HangCharts
        runId={ours?.run_id ?? null}
        active={running}
        pauseC={PAUSE_C}
        limitC={LIMIT_C}
        labelOf={(id) => motorLabel(motors, id)}
        colorOf={colorOf}
      />
    </section>
  )
}

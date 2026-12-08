// The card on the bench, laid out like the hanging-weight page: how long a
// run is, how to set the bench up for this card (the 3D view shows the far
// deck at the card's angle and both tubes), each lane's motor with its range,
// how the run is going, and the live and per-cycle charts. Both lanes lift
// together; the first cycles warm the gearbox and the tube up and are left
// out of the result.

import { useEffect, useMemo, useState } from 'react'
import type { HangStation } from '../api/types'
import { MotorCard } from '../bench/MotorCard'
import { motorLabel, useBenchStore } from '../bench/benchStore'
import { formatDuration } from '../bench/useMotorLive'
import { NumInput } from '../components/common/NumInput'
import { HangCharts } from '../hang/HangCharts'
import { HangLiveCharts, type HangTrace } from '../hang/HangLiveCharts'
import { NumberField } from '../load/loadFields'
import { useBendStore } from './bendStore'
import { cardLabel, laneProblem, type BendCampaign, type BendLane, type BendPlan } from './bendTypes'
import { analyse } from './results/bendAnalysis'
import { BendBenchView } from './scene/BendBenchView'
import { tubeLengths } from './scene/bendBench'
import { LIMIT_C, PAUSE_C, RESUME_C, SPOOL_MM, type BendRunState } from './useBendRun'

const G = 9.81

const fmt = (v: number | null | undefined, digits: number, unit = '') =>
  v === null || v === undefined ? '—' : `${v.toFixed(digits)}${unit}`

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="bench-stat">
      <span className="bench-stat-value">{value}</span>
      <span className="bench-stat-label">{label}</span>
    </div>
  )
}

function laneState(st: HangStation): { text: string; cls: string } {
  if (st.state === 'out') return { text: `out: ${st.out_detail ?? st.out_reason}`, cls: 'err' }
  if (st.state === 'resting') return { text: `cooling: ${st.temp_c ?? '—'} °C, back at ${RESUME_C} °C`, cls: 'warn' }
  return { text: 'lifting', cls: 'ok' }
}

/** A step of the bench set-up, ticked off by hand. */
function Step({ done, onToggle, children }: { done: boolean; onToggle: () => void; children: React.ReactNode }) {
  return (
    <li className={done ? 'done' : ''}>
      <label>
        <input type="checkbox" checked={done} onChange={onToggle} />
        <span>{children}</span>
      </label>
    </li>
  )
}

export function BendStation({ connected, campaign, run, laneColor }: {
  connected: boolean
  campaign: BendCampaign
  run: BendRunState
  laneColor: (key: string) => string
}) {
  const { setup, patchSetup, save, runs } = useBendStore()
  const motors = useBenchStore((s) => s.motors)
  const setups = useBenchStore((s) => s.setup)
  const [ticked, setTicked] = useState<number[]>([])
  const { shown, cell, key, lanes, massOf, running, report, live, straight, busy, call } = run

  useEffect(() => setTicked([]), [key])
  const points = useMemo(() => analyse(runs), [runs])

  const { plan } = campaign
  const setPlan = (p: Partial<BendPlan>) => void call(() => save({ plan: { ...plan, ...p } }))
  const setLaneMotor = (lane: BendLane, value: string) =>
    void call(() => save({ lanes: campaign.lanes.map((l) => (l.key === lane.key ? { ...l, motor_id: value === '' ? null : Number(value) } : l)) }))
  const toggleSkip = () =>
    cell && void call(() => save({ skipped: cell.skipped ? campaign.skipped.filter((k) => k !== cell.key) : [...campaign.skipped, cell.key] }))

  const lengths = shown && !straight ? tubeLengths(shown.card.radius_mm, shown.card.angle_deg) : null
  const longerLeft = lengths && lengths.b >= lengths.a ? 'B' : 'A'
  const outer = setup.direction === 'left' ? longerLeft : longerLeft === 'B' ? 'A' : 'B'

  const stationOf = (lane: BendLane) => report?.stations.find((st) => st.motor_id === lane.motor_id)
  const lifting = running && report ? (report.phase === 'lift' || report.phase === 'hold top' ? true : report.phase === 'lower' ? false : null) : null
  const warming = report ? report.cycle < (report.warmup_cycles ?? 0) : false
  const remaining = report && running && report.cycles ? ((report.cycles - report.cycle) * report.elapsed_s) / Math.max(1, report.cycle) : null
  const laneOfMotor = (id: number) => campaign.lanes.find((l) => l.motor_id === id)

  const traces: HangTrace[] = lanes.map((lane) => {
    const s = setups[lane.motor_id]
    const st = stationOf(lane)
    const a = st?.bottom_deg ?? s?.a ?? null
    const b = st?.top_deg ?? s?.b ?? null
    return { id: lane.motor_id, label: `lane ${lane.key}`, color: laneColor(lane.key), a, b, orient: Math.sign((b ?? 1) - (a ?? 0)) * (st?.current_sign ?? 1) }
  })
  const tick = (i: number) => setTicked((t) => (t.includes(i) ? t.filter((x) => x !== i) : [...t, i]))

  if (!shown) return <p className="bench-empty">This campaign's plan has no card — add a radius and an angle under "lanes and plan".</p>

  const steps: React.ReactNode[] = straight
    ? [
        <>Far deck at <b>0°</b>, <b>no card</b> on the column: both tubes run straight.</>,
        <>Tubes seated in both terminals, sled pushed until neither is slack, then clamped.</>,
      ]
    : [
        <>Pivot the far deck to <b>{shown.card.angle_deg}°</b> to the <b>{setup.direction}</b> and let it index.</>,
        <>Fit card <b>R{shown.card.radius_mm} / {shown.card.angle_deg}°</b> on the column, both tubes in its grooves.</>,
        <>
          Tubes seated in both terminals. Lane {outer} is on the outside and needs{' '}
          <b>{lengths ? lengths.diff.toFixed(0) : '—'} mm</b> more tube than the other.
        </>,
        <>Slide the sled until neither tube is slack, then clamp it.</>,
      ]
  steps.push(
    <>Hang {lanes.length ? lanes.map((l) => `${massOf(l)} kg on lane ${l.key}`).join(' and ') : `${shown.massKg} kg on each lane`}, a pad under each weight.</>,
    <>On each motor below: <b>Hold</b>, jog the weight down and <b>Set A</b>, jog it up and <b>Set B</b>.</>,
    <>Press <b>▶ Start</b> at the top.</>,
  )

  return (
    <div className="bend-station">
      <div className="bend-station-head">
        <h3>
          On the bench: {straight ? 'straight run' : `card ${cardLabel(shown.card)}`}
          <small> at {shown.massKg} kg</small>
        </h3>
        {cell && (
          <span className="bend-station-count">
            {cell.skipped ? (
              'left out of this campaign'
            ) : cell.done >= cell.needed && cell.missing.length > 0 ? (
              <span className="warn">lane {cell.missing.join(' and ')} has no result yet — run it again</span>
            ) : (
              `${cell.done} of ${cell.needed} run${cell.needed === 1 ? '' : 's'} done`
            )}
          </span>
        )}
        <div className="header-spacer" />
        {cell && !running && (
          <button className="btn btn-secondary" disabled={busy} onClick={toggleSkip}
            title="a card that is left out does not count as open on the checklist">
            {cell.skipped ? 'put back in' : 'leave this card out'}
          </button>
        )}
      </div>

      <div className="hang-plan bend-run-settings">
        <NumberField label="cycles" unit="in one run" value={plan.cycles} min={10} max={100000} step={10} disabled={running}
          hint="how often each weight is lifted and lowered in one run, the warm-up included" onChange={(v) => setPlan({ cycles: Math.round(v) })} />
        <NumberField label="of which warm-up" unit="left out" value={plan.warmup_cycles} min={0} max={Math.max(0, plan.cycles - 10)} step={5} disabled={running}
          hint="the first cycles of every run are left out of its result: the gearbox and the tube settle in" onChange={(v) => setPlan({ warmup_cycles: Math.round(v) })} />
        <NumberField label="speed" unit="°/s" value={plan.speed_deg_s} min={10} max={1500} step={10} disabled={running}
          onChange={(v) => setPlan({ speed_deg_s: v })} />
      </div>
      <p className="noload-meta">
        a run of {plan.cycles} cycles takes about {Math.max(1, Math.round((plan.cycles * 8) / 60))} min · a motor at {PAUSE_C} °C rests at the bottom until {RESUME_C} °C, at {LIMIT_C} °C it drops out
      </p>

      <div className="bend-station-body">
        <BendBenchView
          radiusMm={shown.card.radius_mm}
          angleDeg={shown.card.angle_deg}
          direction={setup.direction}
          lanes={campaign.lanes.map((l) => ({
            key: l.key,
            label: `${l.key}${l.motor_id === null ? '' : ` · ${motorLabel(motors, l.motor_id)}`}`,
            color: laneColor(l.key),
            lifting: l.motor_id !== null && stationOf(l)?.state === 'active' ? lifting : null,
          }))}
        />
        <div className="bend-prepare">
          <ol className="bend-steps">
            {steps.map((step, i) => (
              <Step key={i} done={ticked.includes(i)} onToggle={() => tick(i)}>{step}</Step>
            ))}
          </ol>
          <div className="bend-record">
            <span className="bend-record-title">recorded with the run</span>
            {!straight && (
              <div className="bend-field">
                <span>pivoted to the</span>
                <span className="load-window" role="group" aria-label="pivot side">
                  {(['left', 'right'] as const).map((d) => (
                    <button key={d} className={`btn btn-secondary ${setup.direction === d ? 'on' : ''}`} disabled={running}
                      onClick={() => patchSetup({ direction: d })}>
                      {d}
                    </button>
                  ))}
                </span>
                <small>seen from the motors</small>
              </div>
            )}
            {lanes.map((lane) => (
              <div key={lane.key} className="bend-field bend-field-lane">
                <span style={{ color: laneColor(lane.key) }}>lane {lane.key}</span>
                <label title="how long this lane's tube is, terminal to terminal">
                  tube
                  <NumInput value={setup.lengths[lane.key] ?? ''} min={1} max={5000} step={1} disabled={running} placeholder="—"
                    onChange={(e) => patchSetup({ lengths: { ...setup.lengths, [lane.key]: e.target.value === '' ? null : Number(e.target.value) } })} />
                  mm
                </label>
                <label title="this lane's weight, when it is not the plan's">
                  weight
                  <NumInput value={massOf(lane)} min={0.01} max={20} step={0.05} disabled={running}
                    onChange={(e) => {
                      const v = Number(e.target.value)
                      patchSetup({ masses: { ...setup.masses, [lane.key]: v === shown.massKg ? null : v } })
                    }} />
                  kg
                </label>
              </div>
            ))}
            <label className="bend-field bend-notes">
              <span>note</span>
              <input type="text" value={setup.notes} disabled={running} placeholder="anything odd about this run"
                onChange={(e) => patchSetup({ notes: e.target.value })} />
            </label>
          </div>
        </div>
      </div>

      <h3 className="hang-section">
        Motors
        <span className="hang-section-hint">hold each one, jog its weight down and Set A (bottom), then up and Set B (top)</span>
      </h3>
      <div className="bench-motors bend-motors">
        {campaign.lanes.map((lane) => {
          const motor = motors.find((m) => m.id === lane.motor_id)
          return (
            <div key={lane.key} className="hang-station">
              <div className="bend-lane-head">
                <label className="hang-check bend-lane-motor" style={{ color: laneColor(lane.key) }}>
                  lane {lane.key}
                  <select value={lane.motor_id ?? ''} disabled={running} onChange={(e) => setLaneMotor(lane, e.target.value)}>
                    <option value="">no motor — lane not used</option>
                    {motors.map((m) => (
                      <option key={m.id} value={m.id} disabled={campaign.lanes.some((l) => l.key !== lane.key && l.motor_id === m.id)}>
                        {motorLabel(motors, m.id)} (id {m.id})
                      </option>
                    ))}
                    {lane.motor_id !== null && !motor && <option value={lane.motor_id}>id {lane.motor_id} (not on the bus)</option>}
                  </select>
                  <span className="hang-tube-tag">{lane.tube}{lane.liner ? ' · PTFE liner' : ''}</span>
                </label>
                {lane.motor_id !== null && (
                  <label className="hang-check bend-lane-in" title="untick to leave this lane out of the next run — to repeat the other lane alone, say after this motor rested to cool and fell short of its cycles; ticked again once the run has ended">
                    <input type="checkbox" checked={!setup.off.includes(lane.key)} disabled={running}
                      onChange={(e) => patchSetup({ off: e.target.checked ? setup.off.filter((k) => k !== lane.key) : [...setup.off, lane.key] })} />
                    in this run
                  </label>
                )}
              </div>
              {motor ? (
                <MotorCard motor={motor} connected={connected} role="hang" />
              ) : (
                <section className="panel panel-empty">
                  {lane.motor_id === null ? `Choose the motor that winds lane ${lane.key}.` : `Motor id ${lane.motor_id} does not answer — scan the bus.`}
                </section>
              )}
            </div>
          )
        })}
      </div>

      <h3 className="hang-section">
        Status
        {report && live && (
          <span className="hang-section-hint">{live.radius_mm === null ? 'straight' : `R${live.radius_mm} · ${live.angle_deg}°`} at {report.mass_kg} kg</span>
        )}
      </h3>
      {report && live ? (
        <div className="hang-status">
          <div className="bench-stats">
            <Stat label={`of ${report.cycles} cycles`} value={String(report.cycle)} />
            <Stat label="phase" value={running ? (warming ? 'warming up' : 'measuring') : 'ended'} />
            <Stat label="elapsed" value={formatDuration(report.elapsed_s)} />
            {remaining !== null && <Stat label="left" value={formatDuration(remaining)} />}
          </div>
          <table className="noload-table hang-table">
            <thead>
              <tr>
                <th>lane</th>
                <th>state</th>
                <th>cycles</th>
                <th>temp</th>
                <th title="(hold after lifting − hold after lowering) / (their sum), last cycle: the share of the weight that friction takes between spool and weight — gearbox, roller, tube and bend together">friction, whole path</th>
                <th title="hold after lifting / hold after lowering, last cycle">hold lift / lower</th>
                <th>now</th>
              </tr>
            </thead>
            <tbody>
              {report.stations.map((st) => {
                const state = laneState(st)
                const lane = laneOfMotor(st.motor_id)
                return (
                  <tr key={st.motor_id}>
                    <td style={{ color: laneColor(lane?.key ?? 'A') }}>
                      {lane ? `lane ${lane.key}` : motorLabel(motors, st.motor_id)} <small>{st.mass_kg} kg</small>
                    </td>
                    <td className={state.cls}>{state.text}</td>
                    <td>{st.cycle}</td>
                    <td className={st.temp_c !== null && st.temp_c >= report.pause_c ? 'warn' : ''}>{fmt(st.temp_c, 0, ' °C')}</td>
                    <td>{fmt(st.last?.hold_friction_pct, 1, ' %')}</td>
                    <td>{fmt(st.last?.hold_top_ma, 0)} / {fmt(st.last?.hold_bottom_ma, 0)}</td>
                    <td>{fmt(st.live.current, 0)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <p className="plan-note">
            {running ? (
              warming ? `warming up: the first ${report.warmup_cycles} cycles are left out of the result` : `${report.phase} at ${report.speed_deg_s}°/s`
            ) : (
              <span className={report.stop_reason === 'done' ? 'ok' : report.stop_reason === 'stopped' ? '' : 'err'}>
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

      {cell && cell.runs.length > 0 && (
        <>
          <h3 className="hang-section">Runs of this card</h3>
          <table className="noload-table hang-table">
            <thead>
              <tr>
                <th>run</th>
                <th>lane</th>
                <th>cycles kept</th>
                <th title="share of the weight that friction takes over the whole path, median after the warm-up">friction, whole path</th>
                {!straight && <th title="what the bend alone takes: the difference to the straight run nearest in time, as a share of the tension going in">lost in the bend</th>}
                <th />
              </tr>
            </thead>
            <tbody>
              {cell.runs.flatMap((r) =>
                r.lanes.map((lane, i) => {
                  const point = points.find((p) => p.run.id === r.id && p.lane.lane === lane.lane)
                  return (
                    <tr key={`${r.id}-${lane.lane}`} className={r.ignored ? 'bend-ignored' : ''}>
                      <td>{i === 0 ? r.started.replace('T', ' ').slice(5, 16) : ''}</td>
                      <td style={{ color: laneColor(lane.lane) }}>{lane.lane}</td>
                      <td>{lane.cycles}</td>
                      <td>{lane.state === 'ok' ? fmt(lane.share_pct, 1, ' %') : '—'}</td>
                      {!straight && (
                        <td className={point?.baseline?.stale ? 'warn' : ''}
                          title={point?.baseline ? `straight run ${point.baseline.age_h.toFixed(1)} h away` : lane.state === 'ok' ? 'no straight run of this lane at this weight yet' : undefined}>
                          {lane.state !== 'ok' ? '—' : point?.loss_pct == null ? 'no straight run yet' : `${point.loss_pct.toFixed(1)} %`}
                        </td>
                      )}
                      <td className={`bend-why ${lane.state === 'ok' && r.valid ? '' : 'warn'}`}>
                        {r.ignored ? 'not counted' : (laneProblem(r, lane) ?? (r.valid ? '' : (r.stop_detail ?? r.stop_reason)))}
                      </td>
                    </tr>
                  )
                }),
              )}
            </tbody>
          </table>
        </>
      )}

      {traces.length > 0 && (
        <>
          <h3 className="hang-section">Live</h3>
          <HangLiveCharts traces={traces} nmPerMa={run.nmPerMa} radiusM={SPOOL_MM / 1000} weightN={shown.massKg * G}
            speed={running && report ? report.speed_deg_s : plan.speed_deg_s} ceiling={run.ceiling} pauseC={PAUSE_C} limitC={LIMIT_C} />
        </>
      )}
      <h3 className="hang-section">Per cycle</h3>
      <HangCharts runId={run.ours?.run_id ?? null} active={running} pauseC={PAUSE_C} limitC={LIMIT_C}
        labelOf={(id) => `lane ${laneOfMotor(id)?.key ?? id}`} colorOf={(id) => laneColor(laneOfMotor(id)?.key ?? 'A')} />
    </div>
  )
}

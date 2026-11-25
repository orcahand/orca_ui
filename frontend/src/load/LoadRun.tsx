// What the load run is doing and what it has measured: cycles and time,
// why it stopped, the latest cycle against the baseline, both motors'
// temperatures, the tendon tension and the loop's efficiency — then the
// wear trends over every cycle so far (current, tension, efficiency,
// tracking error, span shortfall, temperature; one measure per chart) and
// the live current, torque and shaft charts on top.

import { useEffect, useRef } from 'react'
import uPlot from 'uplot'
import 'uplot/dist/uPlot.min.css'
import type { LoadExtra, LoadResult, LoadStopReason } from '../api/types'
import { motorLabel, useBenchStore } from '../bench/benchStore'
import { formatDuration, formatMa, setLiveLoad, useMotorLive } from '../bench/useMotorLive'
import { useOperationStore } from '../state/operationStore'
import { usePalette } from '../theme/themeStore'
import { type Column, loadTraces, onLoadTracesChange, trackLoadOperation } from './loadHistory'
import { LoadLiveCharts } from './LoadLiveCharts'
import { forceUnit, ktDut, useLoadStore } from './loadStore'

/** Mean of a history column over every cycle so far, or null. */
function runMean(column: Column): { mean: number | null; n: number } {
  const values = (loadTraces.rows[column] as (number | null)[]).filter((v): v is number => v !== null)
  return { mean: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null, n: values.length }
}

function Stat({ label, value, hint, className }: { label: string; value: string; hint?: string; className?: string }) {
  return (
    <div className={`bench-stat ${className ?? ''}`} title={hint}>
      <span className="bench-stat-value">{value}</span>
      <span className="bench-stat-label">{label}</span>
    </div>
  )
}

const REASON_CLASS: Record<LoadStopReason, string> = {
  cycles_done: 'ok',
  stopped: '',
  estop: 'err',
  error: 'err',
  dut_temp: 'warn',
  load_temp: 'warn',
  stall: 'err',
  tracking: 'err',
  drift: 'warn',
  slip: 'err',
}

function tempClass(t: number | null | undefined, limit: number | undefined): string {
  if (t === null || t === undefined || limit === undefined) return ''
  return t >= limit ? 'err' : t >= limit - 10 ? 'warn' : ''
}

const fmt = (v: number | null | undefined, digits: number, unit: string) =>
  v === null || v === undefined ? '—' : `${v.toFixed(digits)}${unit}`

const above = (v: number | null | undefined, base: number | null) =>
  v == null || base === null ? '—' : `${v - base >= 0 ? '+' : ''}${(v - base).toFixed(2)}`

interface Trend {
  title: string
  unit: string
  digits: number
  series: { column: Column; label: string; color: 'dut' | 'load' | 'dutDim' }[]
  limits?: { value: number | null; label: string; color: 'dut' | 'load' | 'err' }[]
}

function TrendChart({ trend }: { trend: Trend }) {
  const palette = usePalette()
  const host = useRef<HTMLDivElement>(null)
  const colorOf = (c: 'dut' | 'load' | 'dutDim' | 'err') =>
    c === 'dut' ? palette.accent : c === 'load' ? palette.purple : c === 'err' ? palette.err : palette.muted
  const limits = (trend.limits ?? []).filter((l) => l.value !== null && l.value > 0)
  const limitKey = limits.map((l) => l.value).join(',')

  useEffect(() => {
    const el = host.current
    if (!el) return
    const axis = {
      stroke: palette.chart.axis,
      grid: { stroke: palette.chart.grid, width: 1 },
      ticks: { stroke: palette.chart.ticks },
      font: `9px 'Space Mono'`,
    }
    const plot = new uPlot(
      {
        width: el.clientWidth || 320,
        height: 130,
        padding: [6, 8, 0, 0],
        cursor: { show: true, x: true, y: false },
        legend: { show: false },
        scales: { x: { time: false } },
        axes: [
          { ...axis, size: 22, values: (_u: uPlot, t: number[]) => t.map((v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : `${v}`)) },
          { ...axis, size: 56, values: (_u: uPlot, t: number[]) => t.map((v) => `${v.toFixed(trend.digits)}${trend.unit}`) },
        ],
        series: [
          {},
          ...trend.series.map((s) => ({ label: s.label, stroke: colorOf(s.color), width: 2, points: { show: false }, spanGaps: true })),
          ...limits.map((l) => ({ label: l.label, stroke: colorOf(l.color), width: 1, dash: [4, 4], points: { show: false } })),
        ],
      },
      [[], ...trend.series.map(() => []), ...limits.map(() => [])],
      el,
    )
    const redraw = () => {
      const x = loadTraces.rows.cycle as number[]
      const data: (number | null)[][] = [x]
      for (const s of trend.series) data.push(loadTraces.rows[s.column])
      for (const l of limits) data.push(x.map(() => l.value))
      plot.setData(data as uPlot.AlignedData)
    }
    redraw()
    const unsubscribe = onLoadTracesChange(redraw)
    const resize = () => plot.setSize({ width: el.clientWidth, height: 130 })
    window.addEventListener('resize', resize)
    return () => {
      unsubscribe()
      window.removeEventListener('resize', resize)
      plot.destroy()
    }
    // The trend definition is static per chart; limits and theme re-create it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [palette, limitKey])

  return (
    <div className="load-trend">
      <div className="bench-chart-title">
        {trend.title}
        {(trend.series.length > 1 || limits.length > 0) && (
          <span className="load-trend-legend">
            {trend.series.map((s) => (
              <span key={s.column} style={{ color: colorOf(s.color) }}>
                ━ {s.label}
              </span>
            ))}
            {limits.map((l) => (
              <span key={l.label} style={{ color: colorOf(l.color) }}>
                ┄ {l.label}
              </span>
            ))}
          </span>
        )}
      </div>
      <div ref={host} />
    </div>
  )
}

export function LoadRun() {
  const operation = useOperationStore((s) => s.operation)
  const motors = useBenchStore((s) => s.motors)
  const ours = operation?.kind === 'motor_load' ? operation : null
  const extra = (ours?.extra ?? null) as LoadExtra | null
  const result = (ours?.result ?? null) as LoadResult | null
  const running = ours !== null && ours.state !== 'done' && ours.state !== 'error'

  const roles = useLoadStore((s) => s.roles)
  const loadSettings = useLoadStore((s) => s.settings)
  const patchSettings = useLoadStore((s) => s.patchSettings)
  const closedRun = extra?.control === 'closed'
  const dragRun = extra?.control === 'drag'
  const baseline = loadSettings.frictionBaseline
  const kt = ktDut(loadSettings)
  const force = forceUnit(loadSettings, 'dut')
  const nmOf = (ma: number | null | undefined) =>
    kt !== null && ma != null ? `${(((kt * ma) / 1000) * force.perNm).toFixed(force.digits)} ${force.unit}` : '—'
  const tendon = extra?.tendon ?? null
  // Which gearboxes' no-load drag this run takes out of its friction.
  const gears = tendon?.internal ?? []
  const gearsText =
    gears.length === 2
      ? 'both gearboxes'
      : gears.length === 1
        ? `the ${gears[0] === 'dut' ? 'moving' : 'pulling'} motor's gearbox only`
        : null

  useEffect(() => {
    trackLoadOperation(operation)
  }, [operation])
  useEffect(() => {
    const live = running ? extra?.live : null
    setLiveLoad(
      live
        ? { goal: live.load_goal_ma ?? live.load_goal_pct, target: live.dut_setpoint_ma, effort: live.dut_effort_ma }
        : null,
    )
  }, [running, extra])
  // Install the live recorder so the live charts have data.
  useMotorLive(() => undefined)

  const reason = (result?.stop_reason ?? extra?.stop_reason ?? null) as LoadStopReason | null
  const detail = result?.stop_detail ?? extra?.stop_detail ?? null
  const logFiles = result?.log_files ?? extra?.log?.files ?? []
  const logFile = logFiles.length > 0 ? logFiles[logFiles.length - 1] : null
  const logRows = result?.log_rows ?? extra?.log?.rows ?? 0
  const last = extra?.last_cycle ?? null
  const base = extra?.baseline ?? null

  const headline = !ours
    ? 'no run yet'
    : running
      ? ours.state === 'paused'
        ? 'paused'
        : (ours.detail ?? 'running')
      : reason
        ? `ended: ${detail ?? reason}`
        : ours.state === 'error'
          ? `stopped: ${ours.error ?? 'error'}`
          : 'finished'

  const driftLine = (key: 'dut_peak_ma' | 'track_err_deg') =>
    base && base[key] !== null && extra && extra.drift_pct > 0 ? (base[key] as number) * (1 + extra.drift_pct / 100) : null

  const trends: Trend[] = [
    ...(closedRun
      ? [
          {
            title: 'DUT torque as current, per cycle: target vs achieved',
            unit: '',
            digits: 0,
            series: [
              { column: 'effort_ma' as Column, label: 'achieved mA', color: 'dut' as const },
              { column: 'target_ma' as Column, label: 'target mA', color: 'dutDim' as const },
              { column: 'target_err_ma' as Column, label: 'mean |error| mA', color: 'load' as const },
            ],
          },
          {
            title: 'load at its current limit, per cycle',
            unit: '%',
            digits: 0,
            series: [{ column: 'saturated_pct' as Column, label: 'share of samples', color: 'load' as const }],
          },
        ]
      : []),
    ...(tendon
      ? [
          {
            title: 'tendon tension at each spool, per cycle',
            unit: ' N',
            digits: 1,
            series: [
              { column: 't_dut_n' as Column, label: 'DUT end', color: 'dut' as const },
              { column: 't_load_n' as Column, label: 'load end', color: 'load' as const },
            ],
            limits: [{ value: tendon.pretension_n > 0 ? 2 * tendon.pretension_n : null, label: 'slack', color: 'err' as const }],
          },
          {
            title: 'friction (driving − arriving tension), per cycle',
            unit: ' N',
            digits: 2,
            series: [
              { column: 'friction_ab_n' as Column, label: 'A → B', color: 'dut' as const },
              { column: 'friction_ba_n' as Column, label: 'B → A', color: 'load' as const },
            ],
            limits: baseline
              ? [
                  { value: baseline.abN, label: 'baseline A → B', color: 'dut' as const },
                  { value: baseline.baN, label: 'baseline B → A', color: 'load' as const },
                ]
              : [],
          },
          ...(gearsText
            ? [
                {
                  title: `tubes alone: friction minus ${gearsText} (no-load drag), per cycle`,
                  unit: ' N',
                  digits: 2,
                  series: [
                    { column: 'bowden_ab_n' as Column, label: 'A → B', color: 'dut' as const },
                    { column: 'bowden_ba_n' as Column, label: 'B → A', color: 'load' as const },
                  ],
                },
              ]
            : []),
          {
            title: 'loop efficiency (arriving / driving tension), per cycle',
            unit: '',
            digits: 2,
            series: [
              { column: 'eta_ab' as Column, label: 'A → B', color: 'dut' as const },
              { column: 'eta_ba' as Column, label: 'B → A', color: 'load' as const },
            ],
          },
        ]
      : []),
    {
      title: 'current of the motor under test, per cycle',
      unit: '',
      digits: 0,
      series: [
        { column: 'dut_peak_ma', label: 'peak mA', color: 'dut' },
        { column: 'dut_mean_ma', label: 'mean mA', color: 'dutDim' },
      ],
      limits: [{ value: driftLine('dut_peak_ma'), label: 'drift stop', color: 'err' }],
    },
    {
      title: 'tracking error, per cycle',
      unit: '°',
      digits: 1,
      series: [
        { column: 'track_err_deg', label: 'worst while moving', color: 'dut' },
        { column: 'end_err_deg', label: 'left at the ends', color: 'dutDim' },
      ],
      limits: [
        { value: extra?.track_err_limit_deg ?? null, label: 'limit', color: 'err' },
        { value: driftLine('track_err_deg'), label: 'drift stop', color: 'err' },
      ],
    },
    {
      title: 'span shortfall (commanded − reached), per cycle',
      unit: '°',
      digits: 1,
      series: [{ column: 'shortfall_deg', label: 'shortfall', color: 'dut' }],
    },
    {
      title: 'temperature, per cycle',
      unit: '°',
      digits: 0,
      series: [
        { column: 'dut_temp_c', label: 'under test', color: 'dut' },
        { column: 'load_temp_c', label: 'load', color: 'load' },
      ],
      limits: [
        { value: extra?.dut_temp_limit_c ?? null, label: 'DUT limit', color: 'dut' },
        { value: extra?.load_temp_limit_c ?? null, label: 'load limit', color: 'load' },
      ],
    },
  ]

  // The run's pair while there is one, else the picked roles.
  const pair = extra ? { dut: extra.dut_id, load: extra.load_id } : roles

  return (
    <section className="panel bench-run load-run">
      <div className="panel-header">
        <h2>Run</h2>
        <span className={`panel-hint bench-run-state ${ours?.state ?? ''} ${reason && !running ? REASON_CLASS[reason] : ''}`}>
          {headline}
        </span>
      </div>

      <div className="bench-progress" aria-hidden={extra?.progress == null}>
        <div
          className={`bench-progress-fill ${running ? 'live' : ''}`}
          style={{ width: `${Math.round((extra?.progress ?? 0) * 100)}%` }}
        />
      </div>

      <div className="bench-stats">
        <Stat
          label="cycles"
          value={extra ? `${extra.cycle.toLocaleString()}${extra.cycles !== null ? ` / ${extra.cycles.toLocaleString()}` : ''}` : '—'}
          hint={extra?.cycles_per_min ? `${extra.cycles_per_min} cycles/min` : undefined}
        />
        <Stat label="elapsed" value={formatDuration(extra?.elapsed_s)} />
        <Stat label="left" value={extra?.eta_s != null ? formatDuration(extra.eta_s) : extra?.cycles === null ? '∞' : '—'} />
        <Stat
          label={extra ? `${motorLabel(motors, extra.dut_id)} (DUT)` : 'under test'}
          value={fmt(extra?.dut_temp_c, 0, ' °C')}
          hint={extra ? `stops at ${extra.dut_temp_limit_c} °C; max so far ${fmt(extra.dut_temp_max_c, 0, ' °C')}` : undefined}
          className={tempClass(extra?.dut_temp_c, extra?.dut_temp_limit_c)}
        />
        <Stat
          label={extra ? `${motorLabel(motors, extra.load_id)} (load)` : 'load'}
          value={fmt(extra?.load_temp_c, 0, ' °C')}
          hint={extra ? `stops at ${extra.load_temp_limit_c} °C; max so far ${fmt(extra.load_temp_max_c, 0, ' °C')}` : undefined}
          className={tempClass(extra?.load_temp_c, extra?.load_temp_limit_c)}
        />
        {closedRun && (
          <Stat
            label={
              extra?.sweep
                ? `target, step ${extra.sweep.step + 1}/${extra.sweep.steps}`
                : force.unit === 'N'
                  ? 'tension target at the DUT'
                  : 'DUT torque target'
            }
            value={nmOf(extra?.sweep ? extra.sweep.target_ma : last?.target_ma)}
            hint={extra?.sweep ? `${Math.round(extra.sweep.target_ma)} mA, ${extra.sweep.cycles} cycles per step` : undefined}
          />
        )}
        {closedRun && (
          <Stat
            label="held within, last cycle"
            value={last?.target_err_ma != null ? `± ${nmOf(last.target_err_ma)}` : '—'}
            hint={
              last?.saturated_pct
                ? `mean |target − achieved|; load at its limit ${last.saturated_pct}% of the cycle`
                : 'mean |target − achieved| over the last cycle'
            }
            className={last?.saturated_pct && last.saturated_pct > 10 ? 'warn' : ''}
          />
        )}
        {tendon && (
          <Stat
            label="tension DUT → load, last cycle"
            value={last?.t_dut_n != null ? `${fmt(last.t_dut_n, 1, '')} → ${fmt(last.t_load_n, 1, ' N')}` : '—'}
            hint={`mean tension difference across each spool while moving (${tendon.dut_spool_mm} / ${tendon.load_spool_mm} mm spools)${tendon.pretension_n > 0 ? `; the loop stays taut up to ${2 * tendon.pretension_n} N` : ''}`}
            className={tendon.pretension_n > 0 && last?.t_dut_n != null && Math.abs(last.t_dut_n) > 2 * tendon.pretension_n ? 'err' : ''}
          />
        )}
        {tendon && (
          <Stat
            label="friction A→B / B→A, last cycle"
            value={
              last && (last.friction_ab_n != null || last.friction_ba_n != null)
                ? `${fmt(last.friction_ab_n, 2, '')} / ${fmt(last.friction_ba_n, 2, ' N')}`
                : '—'
            }
            hint={
              dragRun
                ? 'both pulls added: what it takes to draw the tendon through the tubes, gearboxes included'
                : 'tension difference put in at the driving spool minus what arrives at the driven one: both Bowden tubes plus both gearboxes. Compare two routings to isolate a tube.'
            }
          />
        )}
        {tendon && gearsText && (
          <Stat
            label="tubes alone A→B / B→A, last cycle"
            value={
              last && (last.bowden_ab_n != null || last.bowden_ba_n != null)
                ? `${fmt(last.bowden_ab_n, 2, '')} / ${fmt(last.bowden_ba_n, 2, ' N')}`
                : '—'
            }
            hint={`the friction minus ${gearsText}'s drag from a no-load run, at each leg's mean speed (${fmt(last?.internal_ab_n, 2, '')} / ${fmt(last?.internal_ba_n, 2, ' N')} taken out)`}
            className={gears.length < 2 ? 'warn' : ''}
          />
        )}
        {tendon && baseline && !dragRun && (
          <Stat
            label="above baseline A→B / B→A"
            value={
              last && (last.friction_ab_n != null || last.friction_ba_n != null)
                ? `${above(last.friction_ab_n, baseline.abN)} / ${above(last.friction_ba_n, baseline.baN)} N`
                : '—'
            }
            hint={`friction this load adds over moving the tendon alone (baseline ${baseline.abN?.toFixed(2) ?? '—'} / ${baseline.baN?.toFixed(2) ?? '—'} N from a pull-along run)`}
          />
        )}
        {tendon && dragRun && !running && extra && extra.cycle > 0 && (
          <div className="bench-stat">
            <button
              className="btn btn-secondary"
              title="later runs show their friction above this: what the load adds on top of moving the tendon"
              onClick={() => {
                const ab = runMean('friction_ab_n')
                const ba = runMean('friction_ba_n')
                patchSettings({
                  frictionBaseline: {
                    abN: ab.mean === null ? null : +ab.mean.toFixed(3),
                    baN: ba.mean === null ? null : +ba.mean.toFixed(3),
                    cycles: Math.max(ab.n, ba.n),
                    at: new Date().toISOString(),
                  },
                })
              }}
            >
              Use as friction baseline
            </button>
            <span className="bench-stat-label">
              {baseline ? `now ${baseline.abN?.toFixed(2) ?? '—'} / ${baseline.baN?.toFixed(2) ?? '—'} N` : 'none set yet'}
            </span>
          </div>
        )}
        {tendon && (
          <Stat
            label="efficiency A→B / B→A"
            value={last && (last.eta_ab != null || last.eta_ba != null) ? `${fmt(last.eta_ab, 2, '')} / ${fmt(last.eta_ba, 2, '')}` : '—'}
            hint="tension arriving at the driven spool over the tension at the driving one, per leg: what the Bowden tubes and spools let through"
          />
        )}
        <Stat
          label="peak current, last cycle"
          value={formatMa(last?.dut_peak_ma)}
          hint={base?.dut_peak_ma != null ? `baseline (first 20 cycles) ${base.dut_peak_ma.toFixed(0)} mA` : 'baseline after 20 cycles'}
        />
        <Stat
          label="tracking, last cycle"
          value={fmt(last?.track_err_deg, 1, '°')}
          hint={base?.track_err_deg != null ? `baseline ${base.track_err_deg.toFixed(1)}°` : 'baseline after 20 cycles'}
        />
        {logFile && (
          <div
            className={`bench-stat bench-log-file ${running && extra?.log?.on ? 'live' : ''}`}
            title={`${logRows.toLocaleString()} rows — in the model's logs/ folder`}
          >
            <a className="bench-stat-value" href={`/api/bench/logs/${encodeURIComponent(logFile)}`} download={logFile}>
              ⬇ CSV
            </a>
            <span className="bench-stat-label">{logFile}</span>
          </div>
        )}
      </div>

      {pair.dut !== null && pair.load !== null && (
        <LoadLiveCharts
          dutId={pair.dut}
          loadId={pair.load}
          live={running ? (extra?.live ?? null) : null}
          last={last}
          closed={(extra?.control ?? loadSettings.control) === 'closed'}
          pwm={extra?.load_drive === 'pwm'}
        />
      )}

      {result && result.first && result.last && (
        <div className="load-compare">
          <span>first 20 → last 5 cycles:</span>
          <span>peak {fmt(result.first.dut_peak_ma, 0, '')} → {fmt(result.last.dut_peak_ma, 0, ' mA')}</span>
          <span>tracking {fmt(result.first.track_err_deg, 1, '')} → {fmt(result.last.track_err_deg, 1, '°')}</span>
          <span>shortfall {fmt(result.first.shortfall_deg, 1, '')} → {fmt(result.last.shortfall_deg, 1, '°')}</span>
          {result.first.friction_ab_n != null && (
            <span>
              friction A→B {fmt(result.first.friction_ab_n, 2, '')} → {fmt(result.last.friction_ab_n, 2, ' N')}, B→A{' '}
              {fmt(result.first.friction_ba_n, 2, '')} → {fmt(result.last.friction_ba_n, 2, ' N')}
            </span>
          )}
          {result.first.bowden_ab_n != null && (
            <span>
              tubes alone A→B {fmt(result.first.bowden_ab_n, 2, '')} → {fmt(result.last.bowden_ab_n, 2, ' N')}, B→A{' '}
              {fmt(result.first.bowden_ba_n, 2, '')} → {fmt(result.last.bowden_ba_n, 2, ' N')}
            </span>
          )}
          {result.first.eta_ab != null && (
            <span>
              efficiency A→B {fmt(result.first.eta_ab, 2, '')} → {fmt(result.last.eta_ab, 2, '')}, B→A{' '}
              {fmt(result.first.eta_ba, 2, '')} → {fmt(result.last.eta_ba, 2, '')}
            </span>
          )}
        </div>
      )}

      {ours ? (
        <div className="load-trends">
          {trends.map((trend) => (
            <TrendChart key={trend.title} trend={trend} />
          ))}
        </div>
      ) : (
        <p className="bench-empty">Hold both motors, check the coupling, set A and B on the motor under test, then Start.</p>
      )}
    </section>
  )
}

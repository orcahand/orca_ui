// What the load run is doing and what it has measured: cycles and time,
// why it stopped, the latest cycle against the baseline, both motors'
// temperatures — then the wear trends over every cycle so far (current,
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
import { ktDut, useLoadStore } from './loadStore'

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
  const closedRun = extra?.control === 'closed'
  const kt = ktDut(loadSettings)
  const nmOf = (ma: number | null | undefined) => (kt !== null && ma != null ? `${((kt * ma) / 1000).toFixed(3)} N·m` : '—')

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
            label={extra?.sweep ? `target, step ${extra.sweep.step + 1}/${extra.sweep.steps}` : 'DUT torque target'}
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

// The hanging-weight run's trends over the cycles, one line per motor:
// friction from the holds (and the tube's share of it, where the motor is
// calibrated), friction from the moving current, the share of the lifting
// force lost to it, the weight as the motor sees it against the weighed mass,
// lifting / lowering / holding and peak current, temperature and how far
// strokes end from their goal.

import { useEffect, useRef, useState } from 'react'
import uPlot from 'uplot'
import 'uplot/dist/uPlot.min.css'
import { api } from '../api/rest'
import type { HangColumns, HangHistory, HangRow } from '../api/types'
import { usePalette } from '../theme/themeStore'

const POLL_MS = 3000

interface Trend {
  title: string
  unit: string
  digits: number
  col: keyof HangRow
  levels?: { value: number; label: string; tone: 'muted' | 'warn' | 'err' }[]
}

interface Series {
  id: number
  label: string
  color: string
  rows: HangColumns
}

const HOLD_FRICTION: Trend = { title: 'Friction from the holds', unit: ' N', digits: 2, col: 'hold_friction_n' }
const TUBE_FRICTION: Trend = { title: 'Tube friction (hold friction − motor calibration)', unit: ' N', digits: 2, col: 'tube_friction_n' }

const TRENDS: Trend[] = [
  { title: 'Friction from the moving current', unit: ' N', digits: 1, col: 'friction_n' },
  { title: 'Lifting force lost to friction', unit: '%', digits: 0, col: 'loss_pct' },
  { title: 'Weight as the motor sees it', unit: '%', digits: 0, col: 'weight_pct', levels: [{ value: 100, label: 'weighed', tone: 'muted' }] },
  { title: 'Current lifting', unit: ' mA', digits: 0, col: 'up_ma' },
  { title: 'Current lowering', unit: ' mA', digits: 0, col: 'down_ma' },
  { title: 'Current holding at the top', unit: ' mA', digits: 0, col: 'hold_top_ma' },
  { title: 'Peak current', unit: ' mA', digits: 0, col: 'peak_ma' },
  { title: 'End error', unit: '°', digits: 1, col: 'end_err_deg' },
]

/** One x axis (cycle) for every motor; a motor without a row at a cycle gets a gap. */
function align(series: Series[], col: keyof HangRow): (number | null)[][] {
  const xs = [...new Set(series.flatMap((s) => s.rows.cycle as number[]))].sort((a, b) => a - b)
  const at = new Map(xs.map((x, i) => [x, i]))
  const out: (number | null)[][] = [xs]
  for (const s of series) {
    const ys: (number | null)[] = new Array(xs.length).fill(null)
    ;(s.rows.cycle as number[]).forEach((c, i) => (ys[at.get(c)!] = s.rows[col][i] as number | null))
    out.push(ys)
  }
  return out
}

function TrendChart({ trend, series }: { trend: Trend; series: Series[] }) {
  const palette = usePalette()
  const host = useRef<HTMLDivElement>(null)
  const plotRef = useRef<uPlot | null>(null)
  const tone = (t: string) => (t === 'err' ? palette.err : t === 'warn' ? palette.warn : palette.muted)
  const levels = trend.levels ?? []
  const key = series.map((s) => `${s.id}${s.color}`).join('|') + levels.map((l) => l.value).join(',')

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
        height: 140,
        padding: [6, 8, 0, 0],
        cursor: { show: true, x: true, y: false },
        legend: { show: false },
        scales: { x: { time: false } },
        axes: [
          { ...axis, size: 22, values: (_u: uPlot, t: number[]) => t.map((v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : `${v}`)) },
          { ...axis, size: 52, values: (_u: uPlot, t: number[]) => t.map((v) => `${v.toFixed(trend.digits)}${trend.unit}`) },
        ],
        series: [
          {},
          ...series.map((s) => ({ label: s.label, stroke: s.color, width: 2, points: { show: false }, spanGaps: true })),
          ...levels.map((l) => ({ label: l.label, stroke: tone(l.tone), width: 1, dash: [4, 4], points: { show: false } })),
        ],
      },
      [[], ...series.map(() => []), ...levels.map(() => [])],
      el,
    )
    plotRef.current = plot
    const resize = () => plot.setSize({ width: el.clientWidth, height: 140 })
    window.addEventListener('resize', resize)
    return () => {
      window.removeEventListener('resize', resize)
      plot.destroy()
      plotRef.current = null
    }
    // The trend definition is static per chart; motors, levels and the theme re-create it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [palette, key])

  useEffect(() => {
    const data = align(series, trend.col)
    for (const l of levels) data.push(data[0].map(() => l.value))
    plotRef.current?.setData(data as uPlot.AlignedData)
  })

  return (
    <div className="load-trend">
      <div className="bench-chart-title">
        {trend.title}
        <span className="load-trend-legend">
          {levels.map((l) => (
            <span key={l.label} style={{ color: tone(l.tone) }}>
              ┄ {l.label}
            </span>
          ))}
        </span>
      </div>
      <div ref={host} />
    </div>
  )
}

export function HangCharts({
  runId,
  active,
  pauseC,
  limitC,
  labelOf,
  colorOf,
}: {
  runId: string | null
  active: boolean
  pauseC: number
  limitC: number
  labelOf: (id: number) => string
  colorOf: (id: number) => string
}) {
  const [history, setHistory] = useState<HangHistory | null>(null)

  useEffect(() => {
    let stop = false
    const fetchOnce = () =>
      api
        .hangHistory()
        .then((h) => !stop && setHistory(h))
        .catch(() => undefined)
    void fetchOnce()
    if (!active) return () => void (stop = true)
    const timer = window.setInterval(fetchOnce, POLL_MS)
    return () => {
      stop = true
      window.clearInterval(timer)
    }
  }, [runId, active])

  const series: Series[] = Object.entries(history?.motors ?? {}).map(([id, m]) => ({
    id: Number(id),
    label: labelOf(Number(id)),
    color: colorOf(Number(id)),
    rows: m.rows,
  }))
  if (series.every((s) => s.rows.cycle.length === 0)) {
    return <p className="bench-empty">{active ? 'waiting for the first cycle…' : 'No run yet.'}</p>
  }
  const calibrated = series.some((s) => s.rows.tube_friction_n.some((v) => v !== null))
  const trends: Trend[] = [
    HOLD_FRICTION,
    ...(calibrated ? [TUBE_FRICTION] : []),
    ...TRENDS,
    {
      title: 'Temperature',
      unit: '°',
      digits: 0,
      col: 'temp_c',
      levels: [
        { value: pauseC, label: 'rest', tone: 'warn' },
        { value: limitC, label: 'out', tone: 'err' },
      ],
    },
  ]

  return (
    <div className="hang-charts">
      <div className="load-trend-legend hang-legend">
        {series.map((s) => (
          <span key={s.id} style={{ color: s.color }}>
            ━ {s.label}
          </span>
        ))}
      </div>
      <div className="hang-trends">
        {trends.map((t) => (
          <TrendChart key={t.title} trend={t} series={series} />
        ))}
      </div>
    </div>
  )
}

// The results' charts, as inline SVG drawn 1:1: loss against wrap angle per
// lane, µ against radius, and the straight runs over time. Lanes wear their
// colour everywhere; radius is told apart by marker shape.

import { useState, type MouseEvent, type PointerEvent, type ReactNode } from 'react'
import { cardKey, cardLabel, type BendCard, type BendRun } from '../bendTypes'
import { fitMu, fitMuErr, lambdaOfLoss, STALE_H, type BendCell, type BendPoint, type StraightPoint } from './bendAnalysis'
import { modelOf, type LaneView, type Predict } from './bendView'
import { LaneTitle } from './BendMatrix'
import { CellTip } from './CellTip'
import { useTip, useWidth } from './chartHooks'
import { Marker, TipRow } from './chartKit'
import { clock, dayOf, hours, nearest, niceDomain, scale, sessions, sessionX, shapeAt, signed, timeTicks, type Shape, type Spot } from './chartMath'

const rad = (deg: number) => (deg * Math.PI) / 180
const lossOf = (lambda: number) => 100 * (1 - Math.exp(-lambda))
const path = (points: [number, number][]) => points.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('')

interface Pad {
  top: number
  right: number
  bottom: number
  left: number
}

interface Tick {
  at: number // px
  label: string
  sub?: string
}

/** Hairline grid, tick labels and the baseline; marks go in as children. */
function Frame({ width, height, pad, xTicks, yTicks, xTitle, spans, children }: { width: number; height: number; pad: Pad; xTicks: Tick[]; yTicks: Tick[]; xTitle?: string; spans?: [number, number][]; children: ReactNode }) {
  const bottom = height - pad.bottom
  const across = spans ?? [[pad.left, width - pad.right]]
  return (
    <>
      {yTicks.map((t) => (
        <g key={`y${t.at}`}>
          {across.map(([x0, x1]) => (
            <line key={x0} className="grid" x1={x0} x2={x1} y1={t.at} y2={t.at} />
          ))}
          <text className="tick" x={pad.left - 6} y={t.at + 3} textAnchor="end">
            {t.label}
          </text>
        </g>
      ))}
      {across.map(([x0, x1]) => (
        <line key={x0} className="base" x1={x0} x2={x1} y1={bottom} y2={bottom} />
      ))}
      {xTicks.map((t) => (
        <g key={`x${t.at}`}>
          <line className="base" x1={t.at} x2={t.at} y1={bottom} y2={bottom + 3} />
          <text className="tick" x={t.at} y={bottom + 14} textAnchor="middle">
            {t.label}
          </text>
          {t.sub && (
            <text className="tick" x={t.at} y={bottom + 25} textAnchor="middle">
              {t.sub}
            </text>
          )}
        </g>
      ))}
      {xTitle && (
        <text className="tick" x={(pad.left + width - pad.right) / 2} y={height - 4} textAnchor="middle">
          {xTitle}
        </text>
      )}
      {children}
    </>
  )
}

function ErrorBar({ x, y0, y1, color }: { x: number; y0: number; y1: number; color: string }) {
  return <path className="err" stroke={color} d={`M${x},${y0}V${y1}M${x - 3},${y0}h6M${x - 3},${y1}h6`} />
}

/** Legend keys are drawn like their marks, in neutral ink. */
function Key({ children, line, shape, hollow }: { children: ReactNode; line?: 'data' | 'thin' | 'dash' | 'bar'; shape?: Shape; hollow?: boolean }) {
  return (
    <span className="bend-key">
      <svg width={line ? 22 : 12} height="12" aria-hidden="true">
        {line === 'bar' && <path className="err" stroke="currentColor" d="M11,1.5V10.5M8,1.5h6M8,10.5h6" />}
        {line && line !== 'bar' && <line className={`key-${line}`} x1="1" x2="21" y1="6" y2="6" stroke="currentColor" />}
        {shape && <Marker shape={shape} x={line ? 11 : 6} y={6} r={3.6} fill={hollow ? 'none' : 'currentColor'} stroke="currentColor" strokeWidth={hollow ? 1.2 : 0} />}
      </svg>
      {children}
    </span>
  )
}

function useHover<T extends Spot>(spots: T[], body: (spot: T) => ReactNode) {
  const tip = useTip()
  const [hit, setHit] = useState<T | null>(null)
  const find = (e: MouseEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect()
    return nearest(spots, e.clientX - box.left, e.clientY - box.top)
  }
  const onPointerMove = (e: PointerEvent<SVGSVGElement>) => {
    const spot = find(e)
    setHit(spot)
    if (spot) tip.show(e.clientX, e.clientY, body(spot))
    else tip.hide()
  }
  const onPointerLeave = () => {
    setHit(null)
    tip.hide()
  }
  return { hit, find, node: tip.node, handlers: { onPointerMove, onPointerLeave } }
}

// --- loss against wrap angle -----------------------------------------------------

interface LossSpot extends Spot {
  cell: BendCell
  shape: Shape
}

interface LossProps {
  views: LaneView[]
  radii: number[]
  angles: number[]
  mass: number
  runs: Map<string, BendRun>
  predict?: Predict
  onPick?: (card: BendCard, massKg: number) => void
}

const LOSS_H = 260
const LOSS_PAD: Pad = { top: 12, right: 58, bottom: 40, left: 40 }
const DODGE_PX = 9

function LossPanel({ view, radii, angles, mass, runs, predict, onPick, domain }: LossProps & { view: LaneView; domain: ReturnType<typeof niceDomain> }) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const widest = Math.max(...angles)
  const reach = widest * 1.05
  const x = scale(0, reach, LOSS_PAD.left, width - LOSS_PAD.right)
  const y = scale(domain.min, domain.max, LOSS_H - LOSS_PAD.bottom, LOSS_PAD.top)
  const curve = (lossAt: (deg: number) => number | null) => {
    const points: [number, number][] = []
    for (let deg = 0; deg <= reach + 1e-9; deg += reach / 40) {
      const loss = lossAt(deg)
      if (loss !== null) points.push([x(deg), y(loss)])
    }
    return path(points)
  }
  const series = radii.map((r, i) => {
    const dx = (i - (radii.length - 1) / 2) * DODGE_PX
    const cells = angles.map((a) => view.cells.get(cardKey({ radius_mm: r, angle_deg: a }))).filter((c) => c !== undefined && c.lambda_bend !== null) as BendCell[]
    const model = view.weight_n === null ? null : (modelOf(predict, { radius_mm: r, angle_deg: widest }, view.weight_n)?.loss_pct ?? null)
    return { r, shape: shapeAt(i), dx, cells, model }
  })
  const spots: LossSpot[] = series.flatMap((s) => s.cells.map((cell) => ({ x: x(cell.card.angle_deg) + s.dx, y: y(cell.loss_pct!), cell, shape: s.shape })))
  const hover = useHover(spots, (spot) => <CellTip cell={spot.cell} predict={predict} runs={runs} />)
  const fit = view.fit
  const far = [...view.cells.values()].filter((c) => c.stale).length
  return (
    <div className="bend-lane" ref={ref}>
      <LaneTitle view={view} brief>
        {fit ? (
          <span title={`least squares through the origin, λ = µ·θ; residual ${fit.rms.toFixed(3)} rms in λ`}>
            capstan fit <b>µ {fit.mu.toFixed(3)}</b> over {fit.n} cards
            {far > 0 && `, ${far} with a straight run more than ${STALE_H} h away`}
          </span>
        ) : (
          <span>no card with a straight run yet</span>
        )}
      </LaneTitle>
      <svg
        className="bend-chart"
        width={width}
        height={LOSS_H}
        role="img"
        aria-label={`Loss against wrap angle, lane ${view.key}`}
        style={{ cursor: hover.hit && onPick ? 'pointer' : undefined }}
        {...hover.handlers}
        onClick={(e) => {
          const spot = hover.find(e)
          if (spot) onPick?.(spot.cell.card, mass)
        }}
      >
        <Frame
          width={width}
          height={LOSS_H}
          pad={LOSS_PAD}
          xTitle="wrap angle"
          xTicks={[0, ...angles].map((a) => ({ at: x(a), label: `${a}°` }))}
          yTicks={domain.ticks.map((v) => ({ at: y(v), label: `${v} %` }))}
        >
          {view.weight_n !== null &&
            series.map((s) => (
              <path key={`m${s.r}`} className="model" d={curve((deg) => modelOf(predict, { radius_mm: s.r, angle_deg: deg }, view.weight_n!)?.loss_pct ?? null)} />
            ))}
          {fit && (
            <>
              <path className="fit" stroke={view.color} d={curve((deg) => lossOf(fit.mu * rad(deg)))} />
              <text className="end-label" x={x(reach) + 5} y={y(lossOf(fit.mu * rad(reach))) + 3}>
                µ {fit.mu.toFixed(3)}
              </text>
            </>
          )}
          {series.map((s) => (
            <g key={s.r}>
              {s.model !== null && <Marker className="model-mark" shape={s.shape} x={x(widest) + s.dx} y={y(s.model)} r={3.4} />}
              <path className="line" stroke={view.color} d={path(s.cells.map((c) => [x(c.card.angle_deg) + s.dx, y(c.loss_pct!)]))} />
              {s.cells.map((c) => (
                <ErrorBar
                  key={c.card.angle_deg}
                  x={x(c.card.angle_deg) + s.dx}
                  y0={y(lossOf(c.lambda_bend! - (c.err_lambda ?? 0)))}
                  y1={y(lossOf(c.lambda_bend! + (c.err_lambda ?? 0)))}
                  color={view.color}
                />
              ))}
              {s.cells.map((c) => (
                <g key={c.card.angle_deg}>
                  {c.stale && <circle className="mark-far" cx={x(c.card.angle_deg) + s.dx} cy={y(c.loss_pct!)} r={8.5} />}
                  <Marker className="mark" shape={s.shape} x={x(c.card.angle_deg) + s.dx} y={y(c.loss_pct!)} fill={view.color} />
                </g>
              ))}
            </g>
          ))}
          {hover.hit && <Marker className="mark-hover" shape={hover.hit.shape} x={hover.hit.x} y={hover.hit.y} r={7.5} />}
        </Frame>
      </svg>
      {hover.node}
    </div>
  )
}

export function LossVsAngle(props: LossProps) {
  const { views, radii, angles, predict } = props
  const reach = Math.max(...angles)
  let low = 0
  let high = 1
  for (const view of views) {
    for (const c of view.cells.values()) {
      if (c.lambda_bend === null) continue
      low = Math.min(low, lossOf(c.lambda_bend - (c.err_lambda ?? 0)))
      high = Math.max(high, lossOf(c.lambda_bend + (c.err_lambda ?? 0)))
    }
    if (view.fit) high = Math.max(high, lossOf(view.fit.mu * rad(reach)))
    if (view.weight_n !== null) for (const r of radii) high = Math.max(high, modelOf(predict, { radius_mm: r, angle_deg: reach }, view.weight_n)?.loss_pct ?? 0)
  }
  const domain = niceDomain(low, high)
  return (
    <>
      <div className="bend-legend">
        {radii.map((r, i) => (
          <Key key={r} shape={shapeAt(i)}>
            R{r}
          </Key>
        ))}
        <Key line="data">measured</Key>
        <Key line="bar">± error</Key>
        <Key line="thin">capstan fit µ·θ</Key>
        {predict && (
          <Key line="dash" shape="circle" hollow>
            model, per radius
          </Key>
        )}
        {views.some((v) => [...v.cells.values()].some((c) => c.stale)) && (
          <span className="bend-key">
            <svg width="14" height="14" aria-hidden="true">
              <circle className="mark-far" cx="7" cy="7" r="5.5" />
            </svg>
            straight run more than {STALE_H} h away
          </span>
        )}
      </div>
      <div className="bend-lanes">
        {views.map((view) => (
          <LossPanel key={view.key} {...props} view={view} domain={domain} />
        ))}
      </div>
    </>
  )
}

// --- µ against radius -----------------------------------------------------------

interface MuSpot extends Spot {
  view: LaneView
  r: number
  mu: number
  err: number | null
  n: number
}

const MU_H = 280
const MU_PAD: Pad = { top: 12, right: 62, bottom: 40, left: 46 }

/** The model's µ at a radius, fitted over the plan's angles like the measured one. */
function modelMu(predict: Predict | undefined, radius: number, angles: number[], weightN: number): number | null {
  if (!predict) return null
  let sxx = 0
  let sxy = 0
  for (const a of angles) {
    const loss = predict(radius, a, weightN)
    if (loss === null || !Number.isFinite(loss) || loss >= 100) continue
    sxx += rad(a) ** 2
    sxy += rad(a) * lambdaOfLoss(loss)
  }
  return sxx > 0 ? sxy / sxx : null
}

export function MuVsRadius({ views, radii, angles, predict }: { views: LaneView[]; radii: number[]; angles: number[]; predict?: Predict }) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const perLane = views.map((view, i) => {
    const dx = (i - (views.length - 1) / 2) * DODGE_PX
    const points = radii.flatMap((r) => {
      const list = [...view.cells.values()].filter((c) => c.card.radius_mm === r)
      const fit = fitMu(list)
      return fit ? [{ r, mu: fit.mu, err: fitMuErr(list), n: fit.n }] : []
    })
    return { view, dx, points }
  })
  const weightN = views.find((v) => v.weight_n !== null)?.weight_n ?? null
  const model = weightN === null ? [] : radii.map((r) => ({ r, mu: modelMu(predict, r, angles, weightN) })).filter((m) => m.mu !== null)
  const values = [
    ...perLane.flatMap((l) => l.points.flatMap((p) => [p.mu - (p.err ?? 0), p.mu + (p.err ?? 0)])),
    ...views.flatMap((v) => (v.fit ? [v.fit.mu] : [])),
    ...model.map((m) => m.mu!),
  ]
  const domain = niceDomain(Math.min(0, ...values), Math.max(0.01, ...values), 4)
  const reach = Math.max(...radii) * 1.08
  const x = scale(0, reach, MU_PAD.left, width - MU_PAD.right)
  const y = scale(domain.min, domain.max, MU_H - MU_PAD.bottom, MU_PAD.top)
  const spots: MuSpot[] = perLane.flatMap((l) => l.points.map((p) => ({ ...p, view: l.view, x: x(p.r) + l.dx, y: y(p.mu) })))
  const hover = useHover(spots, (spot) => {
    const m = model.find((entry) => entry.r === spot.r)
    return (
      <>
        <div className="bend-tip-title">
          R{spot.r} · lane {spot.view.key}
        </div>
        <TipRow label={`µ over ${spot.n} wrap angle${spot.n > 1 ? 's' : ''}`}>
          {spot.mu.toFixed(3)}
          {spot.err !== null && ` ± ${spot.err.toFixed(3)}`}
        </TipRow>
        {spot.view.fit && <TipRow label={`lane ${spot.view.key} over all radii · this radius ${signed(spot.mu - spot.view.fit.mu, 3)}`}>{spot.view.fit.mu.toFixed(3)}</TipRow>}
        {m && <TipRow label={`model · measured − model ${signed(spot.mu - m.mu!, 3)}`}>{m.mu!.toFixed(3)}</TipRow>}
      </>
    )
  })
  // End labels of the lanes' fits, pushed apart where the lines run close.
  const ends = views.filter((v) => v.fit).map((v) => ({ view: v, y: y(v.fit!.mu) })).sort((a, b) => a.y - b.y)
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 11) ends[i].y = ends[i - 1].y + 11
  return (
    <div className="bend-chart-box" ref={ref}>
      <div className="bend-legend">
        {views.map((v) => (
          <span key={v.key} className="bend-key">
            <span className="bend-swatch" style={{ background: v.color }} />
            lane {v.key}
          </span>
        ))}
        <Key line="thin">all radii</Key>
        {model.length > 0 && <Key line="dash">model</Key>}
      </div>
      <svg className="bend-chart" width={width} height={MU_H} role="img" aria-label="Friction coefficient against bend radius, per lane" {...hover.handlers}>
        <Frame
          width={width}
          height={MU_H}
          pad={MU_PAD}
          xTitle="bend radius, mm"
          xTicks={radii.map((r) => ({ at: x(r), label: `${r}` }))}
          yTicks={domain.ticks.map((v) => ({ at: y(v), label: v.toFixed(2) }))}
        >
          {model.length > 1 && <path className="model" d={path(model.map((m) => [x(m.r), y(m.mu!)]))} />}
          {ends.map(({ view, y: labelY }) => (
            <g key={view.key}>
              <line className="fit" stroke={view.color} x1={x(0)} x2={x(reach)} y1={y(view.fit!.mu)} y2={y(view.fit!.mu)} />
              <text className="end-label" x={x(reach) + 5} y={labelY + 3}>
                {view.key} {view.fit!.mu.toFixed(3)}
              </text>
            </g>
          ))}
          {perLane.map(({ view, dx, points }) => (
            <g key={view.key}>
              <path className="line" stroke={view.color} d={path(points.map((p) => [x(p.r) + dx, y(p.mu)]))} />
              {points.map((p) => p.err !== null && <ErrorBar key={p.r} x={x(p.r) + dx} y0={y(p.mu - p.err)} y1={y(p.mu + p.err)} color={view.color} />)}
              {points.map((p) => (
                <Marker key={p.r} className="mark" shape="circle" x={x(p.r) + dx} y={y(p.mu)} fill={view.color} />
              ))}
            </g>
          ))}
          {hover.hit && <Marker className="mark-hover" shape="circle" x={hover.hit.x} y={hover.hit.y} r={7.5} />}
        </Frame>
      </svg>
      <table className="noload-table bend-mu-table">
        <thead>
          <tr>
            <th>µ at</th>
            {radii.map((r) => (
              <th key={r}>R{r}</th>
            ))}
            <th>all radii</th>
          </tr>
        </thead>
        <tbody>
          {perLane.map(({ view, points }) => (
            <tr key={view.key}>
              <td>
                <span className="bend-swatch" style={{ background: view.color }} /> lane {view.key}
              </td>
              {radii.map((r) => {
                const p = points.find((entry) => entry.r === r)
                return (
                  <td key={r}>
                    {p ? p.mu.toFixed(3) : '—'}
                    {p && p.err !== null && <small> ±{p.err.toFixed(3)}</small>}
                  </td>
                )
              })}
              <td>{view.fit ? view.fit.mu.toFixed(3) : '—'}</td>
            </tr>
          ))}
          {model.length > 0 && (
            <tr>
              <td>model</td>
              {radii.map((r) => (
                <td key={r}>{model.find((m) => m.r === r)?.mu?.toFixed(3) ?? '—'}</td>
              ))}
              <td />
            </tr>
          )}
        </tbody>
      </table>
      {hover.node}
    </div>
  )
}

// --- the straight runs over time -----------------------------------------------

interface TimeSpot extends Spot {
  straight?: StraightPoint
  card?: { run: BendRun; points: BendPoint[] }
}

const TIME_H = 230
const TIME_PAD: Pad = { top: 12, right: 30, bottom: 44, left: 46 }
const MIN_SPAN = 0.04 // λ; keeps run-to-run scatter from filling the plot
const BREAK_PX = 46
const EDGE_PX = 20

export function StraightRuns({ views, straights, points }: { views: LaneView[]; straights: StraightPoint[]; points: BendPoint[] }) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const cards = [...new Map(points.map((p) => [p.run.id, p.run])).values()].map((run) => ({ run, t: Date.parse(run.started), points: points.filter((p) => p.run.id === run.id) }))
  const times = [...straights.map((s) => s.t), ...cards.map((c) => c.t)]
  const last = Math.max(...times)
  const axis = sessions(times, TIME_PAD.left, width - TIME_PAD.right, undefined, BREAK_PX)
  const x = (t: number) => sessionX(axis, t)
  const lambdas = straights.map((s) => s.lambda)
  const mid = (Math.min(...lambdas) + Math.max(...lambdas)) / 2
  const half = Math.max(MIN_SPAN, (Math.max(...lambdas) - Math.min(...lambdas)) * 1.3) / 2
  const domain = niceDomain(mid - half, mid + half, 4)
  const y = scale(domain.min, domain.max, TIME_H - TIME_PAD.bottom, TIME_PAD.top)
  const bottom = TIME_H - TIME_PAD.bottom
  const lanes = views.map((view) => ({ view, runs: straights.filter((s) => s.lane.lane === view.key) })).filter((l) => l.runs.length > 0)
  const spots: TimeSpot[] = [
    ...straights.map((s) => ({ x: x(s.t), y: y(s.lambda), straight: s })),
    ...cards.map((c) => ({ x: x(c.t), y: bottom - 5, card: c })),
  ]
  const hover = useHover(spots, (spot) =>
    spot.straight ? (
      <>
        <div className="bend-tip-title">
          straight · lane {spot.straight.lane.lane} · {dayOf(spot.straight.t)} {clock(spot.straight.t)}
        </div>
        <TipRow label="λ, friction of the path without a bend">{spot.straight.lambda.toFixed(3)}</TipRow>
        <TipRow label="of the tension lost on the way (gearbox, roller, tube)">{lossOf(spot.straight.lambda).toFixed(1)} %</TipRow>
        {spot.straight.lane.drift !== null && <TipRow label="λ drift within the run">{signed(spot.straight.lane.drift, 3)}</TipRow>}
        {spot.straight.lane.temp_c !== null && <TipRow label="motor">{spot.straight.lane.temp_c.toFixed(0)} °C</TipRow>}
        <div className="bend-tip-meta">{spot.straight.run.id}</div>
      </>
    ) : (
      <>
        <div className="bend-tip-title">
          {cardLabel(spot.card!.run.card)} · {dayOf(Date.parse(spot.card!.run.started))} {clock(Date.parse(spot.card!.run.started))}
        </div>
        {spot.card!.points.map((p) =>
          p.baseline ? (
            <TipRow key={p.lane.lane} tone={p.baseline.stale ? 'warn' : undefined} label={`lane ${p.lane.lane}: straight λ it is compared with, nearest run ${hours(p.baseline.age_h)} away`}>
              {p.baseline.lambda.toFixed(3)}
            </TipRow>
          ) : (
            <TipRow key={p.lane.lane} tone="warn" label={`lane ${p.lane.lane}: no straight run to compare with`}>
              —
            </TipRow>
          ),
        )}
        <div className="bend-tip-meta">{spot.card!.run.id}</div>
      </>
    ),
  )
  const ends = lanes.map((l) => ({ ...l, y: y(l.runs[l.runs.length - 1].lambda) })).sort((a, b) => a.y - b.y)
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 11) ends[i].y = ends[i - 1].y + 11
  const flagged = (c: (typeof cards)[number]) => c.points.some((p) => !p.baseline || p.baseline.stale)
  // Tick labels keep clear of the session's edges, where the breaks carry their own.
  let day = ''
  const xTicks = axis.flatMap((session) => {
    const inside = timeTicks(session.start, session.end, Math.max(1, Math.floor((session.x1 - session.x0) / 80))).filter((t) => x(t) >= session.x0 + EDGE_PX && x(t) <= session.x1 - EDGE_PX)
    return (inside.length ? inside : [(session.start + session.end) / 2]).map((t) => {
      const dated = dayOf(t) !== day
      day = dayOf(t)
      return { at: x(t), label: clock(t), sub: dated ? day : undefined }
    })
  })
  return (
    <div className="bend-chart-box" ref={ref}>
      <div className="bend-legend">
        {lanes.map(({ view }) => (
          <span key={view.key} className="bend-key">
            <span className="bend-swatch" style={{ background: view.color }} />
            lane {view.key}
          </span>
        ))}
        {cards.some((c) => c.points.some((p) => p.baseline?.runs.length === 1)) && <Key line="dash">held flat: no straight run on that side</Key>}
        {cards.length > 0 && (
          <span className="bend-key">
            <svg width="8" height="12" aria-hidden="true">
              <path className="rug" d="M4,3V12" />
            </svg>
            card run
          </span>
        )}
        {cards.some(flagged) && (
          <span className="bend-key">
            <svg width="8" height="12" aria-hidden="true">
              <path className="rug far" d="M4,0V12" />
            </svg>
            card run with no straight run within {STALE_H} h
          </span>
        )}
        {axis.length > 1 && <span className="bend-key">// hours without a run, cut out</span>}
      </div>
      <svg className="bend-chart" width={width} height={TIME_H} role="img" aria-label="Friction of the straight runs over time, per lane" {...hover.handlers}>
        <Frame
          width={width}
          height={TIME_H}
          pad={TIME_PAD}
          spans={axis.map((session) => [session.x0, session.x1])}
          xTicks={xTicks}
          yTicks={domain.ticks.map((v) => ({ at: y(v), label: v.toFixed(2) }))}
        >
          {axis.slice(1).map((session, i) => {
            const mid = (axis[i].x1 + session.x0) / 2
            return (
              <g key={session.x0}>
                <path className="base" d={`M${mid - 5},${bottom + 4}l5,-8M${mid + 1},${bottom + 4}l5,-8`} />
                <text className="tick" x={mid} y={bottom + 14} textAnchor="middle">
                  {hours(session.gapH)}
                </text>
              </g>
            )
          })}
          {cards.map((c) => (
            <path key={c.run.id} className={`rug ${flagged(c) ? 'far' : ''}`} d={`M${x(c.t).toFixed(1)},${bottom}v${flagged(c) ? -14 : -8}`} />
          ))}
          {ends.map(({ view, runs, y: labelY }) => {
            const [head, tail] = [runs[0], runs[runs.length - 1]]
            const before = cards.filter((c) => c.t < head.t)
            const after = cards.some((c) => c.t > tail.t)
            return (
              <g key={view.key}>
                {before.length > 0 && <line className="hold" stroke={view.color} x1={x(Math.min(...before.map((c) => c.t)))} x2={x(head.t)} y1={y(head.lambda)} y2={y(head.lambda)} />}
                {after && <line className="hold" stroke={view.color} x1={x(tail.t)} x2={x(last)} y1={y(tail.lambda)} y2={y(tail.lambda)} />}
                <path className="line" stroke={view.color} d={path(runs.map((s) => [x(s.t), y(s.lambda)]))} />
                {runs.map((s) => (
                  <Marker key={s.run.id} className="mark" shape="circle" x={x(s.t)} y={y(s.lambda)} fill={view.color} />
                ))}
                <text className="end-label" x={x(after ? last : tail.t) + 9} y={labelY + 3}>
                  {view.key}
                </text>
              </g>
            )
          })}
          {hover.hit?.straight && <Marker className="mark-hover" shape="circle" x={hover.hit.x} y={hover.hit.y} r={7.5} />}
          {hover.hit?.card && <path className="rug hover" d={`M${hover.hit.x.toFixed(1)},${bottom}v-16`} />}
        </Frame>
      </svg>
      {hover.node}
    </div>
  )
}

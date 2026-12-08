// Model against the bench: every measured bend loss beside what the model
// predicts for it at its own tension (tube straightening), the RMS of the
// difference, and a least-squares fit of the friction parameters to the points.

import { memo, useMemo, useState } from 'react'
import { usePalette } from '../../theme/themeStore'
import { type FitKey, fitModel, lossPct, type MeasuredPoint, rmsOf } from './frictionModel'
import { bendLabel, fmtN, signed } from './format'
import { niceTicks } from './mapCanvas'
import { useBendModelStore } from './modelStore'

interface Row {
  pt: MeasuredPoint
  model: number
  delta: number // measured − model, pp
}

const SIZE = 190
const PAD = { l: 34, r: 8, t: 8, b: 30 }

/** Measured over predicted; a point on the diagonal is one the model gets right. */
function Scatter({ rows, active, onActive }: { rows: Row[]; active: number | null; onActive: (i: number | null) => void }) {
  const palette = usePalette()
  // One scale for both axes, so the diagonal is where measured equals model.
  const low = Math.min(0, ...rows.map((r) => r.pt.lossPct))
  const top = Math.max(5, ...rows.map((r) => Math.max(r.model, r.pt.lossPct))) * 1.08
  const ticks = niceTicks(low, top, 4)
  const span = SIZE - PAD.l - PAD.r
  const x = (v: number) => PAD.l + ((v - low) / (top - low)) * span
  const y = (v: number) => SIZE - PAD.b - ((v - low) / (top - low)) * span
  return (
    <svg className="bm-scatter" width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} role="img"
      aria-label="measured loss over the model's prediction">
      {ticks.map((v) => (
        <g key={v}>
          <line className="grid" x1={x(v)} x2={x(v)} y1={y(low)} y2={y(top)} />
          <line className="grid" x1={x(low)} x2={x(top)} y1={y(v)} y2={y(v)} />
          <text className="tick" x={x(v)} y={y(low) + 11} textAnchor="middle">{v}</text>
          <text className="tick" x={PAD.l - 5} y={y(v) + 3} textAnchor="end">{v}</text>
        </g>
      ))}
      <line className="match" x1={x(low)} y1={y(low)} x2={x(top)} y2={y(top)} />
      <text className="axis" x={PAD.l + span / 2} y={SIZE - 3} textAnchor="middle">model %</text>
      <text className="axis" transform={`translate(9 ${PAD.t + span / 2}) rotate(-90)`} textAnchor="middle">measured %</text>
      {rows.map((r, i) => (
        <g key={i} onPointerEnter={() => onActive(i)} onPointerLeave={() => onActive(null)}>
          <circle cx={x(r.model)} cy={y(r.pt.lossPct)} r={10} fill="transparent" />
          <circle
            cx={x(r.model)}
            cy={y(r.pt.lossPct)}
            r={active === i ? 5 : 3.5}
            fill={r.pt.color ?? palette.accent}
            stroke={active === i ? palette.textBright : palette.bg}
            strokeWidth={active === i ? 1.5 : 1}
          />
          <title>
            {[r.pt.label, bendLabel(r.pt)].filter(Boolean).join(' · ')} at {fmtN(r.pt.forceN)} N: measured{' '}
            {r.pt.lossPct.toFixed(1)} %, model {r.model.toFixed(1)} %
          </title>
        </g>
      ))}
    </svg>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="bench-stat">
      <span className="bench-stat-value">{value}</span>
      <span className="bench-stat-label">{label}</span>
    </div>
  )
}

export const ModelCompare = memo(function ModelCompare({ points }: { points: MeasuredPoint[] }) {
  const params = useBendModelStore((s) => s.params)
  const fitUndo = useBendModelStore((s) => s.fitUndo)
  const applyFit = useBendModelStore((s) => s.applyFit)
  const undoFit = useBendModelStore((s) => s.undoFit)
  const [active, setActive] = useState<number | null>(null)

  const rows = useMemo<Row[]>(
    () =>
      points.map((pt) => {
        const model = lossPct(params, pt.radiusMm, pt.angleDeg, pt.forceN, true)
        return { pt, model, delta: pt.lossPct - model }
      }),
    [points, params],
  )
  const deltas = rows.map((r) => r.delta)
  const mean = deltas.reduce((sum, v) => sum + v, 0) / Math.max(1, deltas.length)
  const labelled = points.some((pt) => pt.label)

  const fit = (free: FitKey[]) => {
    const result = fitModel(points, params, free)
    if (result) applyFit(result.params)
  }
  const fitButton = (text: string, free: FitKey[]) => (
    <button
      type="button"
      className="btn btn-primary"
      disabled={points.length < free.length}
      title={
        points.length < free.length
          ? `needs at least ${free.length} points`
          : 'least squares over all points, each at its own tension; the other parameters stay'
      }
      onClick={() => fit(free)}
    >
      {text}
    </button>
  )

  return (
    <figure className="bm-card bm-compare">
      <figcaption>
        <h3>Model vs. measured</h3>
        <p className="bm-sub">
          Each point against the straightening model at its own tension. Δ = measured − model. For a bend held rigid,
          set f_min to 1.
        </p>
      </figcaption>
      <div className="bm-compare-body">
        <Scatter rows={rows} active={active} onActive={setActive} />
        <div className="bm-compare-stats">
          <Stat label="RMS error" value={`${rmsOf(deltas).toFixed(2)} pp`} />
          <Stat label="mean Δ" value={`${signed(mean)} pp`} />
          <Stat label={points.length === 1 ? 'point' : 'points'} value={String(points.length)} />
        </div>
        <div className="bm-compare-detail">
          <div className="bm-fit">
            {fitButton('Fit μ₀', ['mu0'])}
            {fitButton('Fit μ₀ and k', ['mu0', 'k'])}
            <button type="button" className="btn btn-secondary" disabled={!fitUndo} onClick={undoFit}>
              Undo fit
            </button>
            <span className="bm-fit-now">
              μ₀ {fmtN(params.mu0)} · k {fmtN(params.k)}
              {fitUndo && <small> before the fit: μ₀ {fmtN(fitUndo.mu0)} · k {fmtN(fitUndo.k)}</small>}
            </span>
          </div>
          <div className="bm-compare-table">
            <table className="noload-table">
              <thead>
                <tr>
                  {labelled && <th>point</th>}
                  <th className="bend">bend</th>
                  <th title="tension the point was measured at">F N</th>
                  <th title="measured loss, % of the tension going in">meas. %</th>
                  <th>model %</th>
                  <th title="measured − model, percentage points">Δ pp</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i} className={active === i ? 'on' : ''} onPointerEnter={() => setActive(i)} onPointerLeave={() => setActive(null)}>
                    {labelled && (
                      <td>
                        <i style={{ background: r.pt.color }} />
                        {r.pt.label}
                      </td>
                    )}
                    <td className="bend">
                      {!labelled && <i style={{ background: r.pt.color }} />}
                      {bendLabel(r.pt)}
                    </td>
                    <td>{fmtN(r.pt.forceN)}</td>
                    <td>{r.pt.lossPct.toFixed(1)}</td>
                    <td>{r.model.toFixed(1)}</td>
                    <td>{signed(r.delta)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </figure>
  )
})

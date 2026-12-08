// Lane against lane: the fitted µ of each, their ratio, and card by card the
// two values on one scale with their difference.

import { cardKey, cardLabel, type BendCard } from '../bendTypes'
import { errOf, metricDef, valueOf, type LaneView, type Metric } from './bendView'
import { niceMax, signed } from './chartMath'

function Stat({ label, value, color, title }: { label: string; value: string; color?: string; title?: string }) {
  return (
    <div className="bench-stat" title={title}>
      <span className="bench-stat-value">{value}</span>
      <span className="bench-stat-label">
        {color && <span className="bend-swatch" style={{ background: color }} />}
        {label}
      </span>
    </div>
  )
}

interface CompareProps {
  views: LaneView[]
  radii: number[]
  angles: number[]
  mass: number
  metric: Metric
  onPick?: (card: BendCard, massKg: number) => void
}

export function LaneCompare({ views, radii, angles, mass, metric, onPick }: CompareProps) {
  const [a, b] = views
  const def = metricDef(metric)
  const rows = radii
    .flatMap((radius_mm) => angles.map((angle_deg) => ({ radius_mm, angle_deg })))
    .map((card) => {
      const [ca, cb] = [a.cells.get(cardKey(card)), b.cells.get(cardKey(card))]
      const [va, vb] = [ca ? valueOf(metric, ca) : null, cb ? valueOf(metric, cb) : null]
      const err = ca && cb ? Math.hypot(errOf(metric, ca) ?? 0, errOf(metric, cb) ?? 0) : null
      return { card, va, vb, diff: va !== null && vb !== null ? vb - va : null, err }
    })
    .filter((row) => row.va !== null || row.vb !== null)
  const both = rows.filter((row) => row.diff !== null)
  const max = niceMax(Math.max(0, ...rows.flatMap((row) => [row.va ?? 0, row.vb ?? 0])))
  const at = (v: number) => `${Math.min(100, Math.max(0, (v / max) * 100))}%`
  const meanDiff = both.length ? both.reduce((sum, row) => sum + row.diff!, 0) / both.length : null
  return (
    <div className="bend-compare">
      <div className="bench-stats">
        {[a, b].map((v) => (
          <Stat
            key={v.key}
            color={v.color}
            label={`µ lane ${v.key}${v.fit ? ` · ${v.fit.n} cards` : ''}`}
            value={v.fit ? v.fit.mu.toFixed(3) : '—'}
            title={v.fit ? `capstan fit over ${v.fit.n} cards, residual ${v.fit.rms.toFixed(3)} rms in λ` : 'no card with a straight run yet'}
          />
        ))}
        <Stat
          label={`µ ${b.key} ÷ µ ${a.key}`}
          value={a.fit && b.fit && a.fit.mu > 0 ? `${(b.fit.mu / a.fit.mu).toFixed(2)}×` : '—'}
          title={`how much more friction lane ${b.key}'s bend has than lane ${a.key}'s`}
        />
        <Stat
          label={`mean ${b.key} − ${a.key}, ${def.label}`}
          value={meanDiff === null ? '—' : `${signed(meanDiff, def.digits)}${def.unit}`}
          title={`over the ${both.length} cards both lanes have`}
        />
      </div>
      {rows.length > 0 && (
        <table className="noload-table bend-compare-table">
          <thead>
            <tr>
              <th>card</th>
              <th>{a.key}</th>
              <th>{b.key}</th>
              <th title="shown faint where it is no larger than the two cells' error">
                {b.key} − {a.key}
              </th>
              <th title={def.title}>
                <div className="bend-pair-head">
                  <span>0</span>
                  <span>
                    {max}
                    {def.unit}
                  </span>
                </div>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ card, va, vb, diff, err }) => (
              <tr key={cardKey(card)} onClick={() => onPick?.(card, mass)} className={onPick ? 'pick' : ''}>
                <td>{cardLabel(card)}</td>
                <td>{va === null ? '—' : va.toFixed(def.digits)}</td>
                <td>{vb === null ? '—' : vb.toFixed(def.digits)}</td>
                <td
                  className={diff !== null && err !== null && Math.abs(diff) <= err ? 'within' : ''}
                  title={diff !== null && err !== null ? `± ${err.toFixed(def.digits)}${Math.abs(diff) <= err ? ' — within the error' : ''}` : undefined}
                >
                  {diff === null ? '—' : signed(diff, def.digits)}
                </td>
                <td>
                  <div className="bend-pair">
                    {va !== null && vb !== null && <i className="link" style={{ left: at(Math.min(va, vb)), width: `calc(${at(Math.max(va, vb))} - ${at(Math.min(va, vb))})` }} />}
                    {va !== null && <i className="dot" style={{ left: at(va), background: a.color }} />}
                    {vb !== null && <i className="dot" style={{ left: at(vb), background: b.color }} />}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

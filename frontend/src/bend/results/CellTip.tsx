// The tooltip of one card on one lane: everything behind the number.

import { cardLabel, type BendRun } from '../bendTypes'
import { STALE_H, type BendCell, type BendPoint } from './bendAnalysis'
import { errOf, modelOf, weightOf, type Predict } from './bendView'
import { TipRow } from './chartKit'
import { clock, dayOf, hours, signed } from './chartMath'

const when = (iso: string) => `${dayOf(Date.parse(iso))} ${clock(Date.parse(iso))}`

function RunLine({ point, runs }: { point: BendPoint; runs: Map<string, BendRun> }) {
  const base = point.baseline
  // A straight run of another day is named with its date.
  const from = base?.runs
    .map((id) => runs.get(id)?.started)
    .map((iso, i) => (iso === undefined ? base.runs[i] : dayOf(Date.parse(iso)) === dayOf(Date.parse(point.run.started)) ? clock(Date.parse(iso)) : when(iso)))
    .join(' and ')
  return (
    <tr className={base?.stale ? 'warn' : ''}>
      <td>{when(point.run.started)}</td>
      <td>{point.lane.lambda!.toFixed(3)}</td>
      <td>{base ? base.lambda.toFixed(3) : '—'}</td>
      <td>
        {base
          ? `${base.runs.length === 2 ? 'between' : 'only'} ${from}, ${hours(base.age_h)} away`
          : 'no straight run'}
      </td>
    </tr>
  )
}

/** Everything behind one number: the runs, their straight runs, the error and the model. */
export function CellTip({ cell, predict, runs }: { cell: BendCell; predict?: Predict; runs: Map<string, BendRun> }) {
  const model = modelOf(predict, cell.card, weightOf(cell))
  const errLoss = errOf('loss', cell)
  const errMu = errOf('mu', cell)
  return (
    <>
      <div className="bend-tip-title">
        {cardLabel(cell.card)} · lane {cell.lane} · {cell.mass_kg} kg
      </div>
      {cell.loss_pct !== null && cell.lambda_bend !== null ? (
        <>
          <TipRow label="of the tension lost in the bend">
            {cell.loss_pct.toFixed(1)} %{errLoss !== null && ` ± ${errLoss.toFixed(1)}`}
          </TipRow>
          {cell.mu !== null && (
            <TipRow label="µ, friction per radian of wrap">
              {cell.mu.toFixed(3)}
              {errMu !== null && ` ± ${errMu.toFixed(3)}`}
            </TipRow>
          )}
          {cell.force_n !== null && <TipRow label={`extra pull to lift ${weightOf(cell).toFixed(1)} N`}>{signed(cell.force_n, 2)} N</TipRow>}
          {model?.loss_pct != null && (
            <TipRow label={`model · measured − model ${signed(cell.loss_pct - model.loss_pct, 1)}`}>{model.loss_pct.toFixed(1)} %</TipRow>
          )}
          <TipRow label={`λ of the bend = λ card − λ straight${cell.n > 1 ? `, mean of ${cell.n} runs` : ''}`}>
            {cell.lambda_bend.toFixed(3)} ± {(cell.err_lambda ?? 0).toFixed(3)}
          </TipRow>
        </>
      ) : (
        <div className="bend-tip-flag">No straight run to compare with: run the straight setup at {cell.mass_kg} kg and the same speed.</div>
      )}
      <table className="bend-tip-runs">
        <thead>
          <tr>
            <th>run</th>
            <th>λ card</th>
            <th>λ straight</th>
            <th>straight run</th>
          </tr>
        </thead>
        <tbody>
          {cell.points.map((p) => (
            <RunLine key={p.run.id} point={p} runs={runs} />
          ))}
        </tbody>
      </table>
      {cell.stale && <div className="bend-tip-flag">Straight run more than {STALE_H} h away: the baseline may have drifted since.</div>}
    </>
  )
}

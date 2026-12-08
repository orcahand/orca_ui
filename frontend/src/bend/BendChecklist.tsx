// The campaign as a checklist: radius down, wrap angle across, the straight
// runs on top. Each box is one card at one weight and says how far it is —
// to do, done, going, left out, or run but not counted. Picking a box sets
// the bench up for it below.

import { cellComplete, nextCell, type BendCell, type BendCellPick } from './bendStore'
import { cellKey, isStraight, type BendCampaign } from './bendTypes'

function stateOf(cell: BendCell, runningKey: string | null): { cls: string; mark: string; text: string } {
  if (cell.key === runningKey) return { cls: 'going', mark: '●', text: 'running now' }
  if (cell.skipped) return { cls: 'skipped', mark: '–', text: 'left out' }
  if (cell.done >= cell.needed && cell.missing.length > 0)
    return { cls: 'gap', mark: '✓', text: `run, but lane ${cell.missing.join(' and ')} has no result — run it again` }
  if (cell.done >= cell.needed) return { cls: 'done', mark: '✓', text: `done${cell.needed > 1 ? ` (${cell.done} runs)` : ''}` }
  if (cell.done > 0) return { cls: 'part', mark: `${cell.done}/${cell.needed}`, text: `${cell.done} of ${cell.needed} runs` }
  if (cell.runs.length > 0) return { cls: 'failed', mark: '!', text: 'run, but nothing that counts — see Files' }
  return { cls: 'todo', mark: '○', text: 'to do' }
}

export function BendChecklist({ campaign, cells, pick, runningKey, onPick }: {
  campaign: BendCampaign
  cells: BendCell[]
  pick: BendCellPick | null
  runningKey: string | null
  onPick: (pick: BendCellPick) => void
}) {
  const { plan } = campaign
  const byKey = new Map(cells.map((c) => [c.key, c]))
  const pickKey = pick ? cellKey(pick.card, pick.massKg) : null
  const next = nextCell(cells)
  const counted = cells.filter((c) => !c.skipped)
  const done = counted.filter(cellComplete).length
  const several = plan.masses_kg.length > 1

  const box = (cell: BendCell | undefined) => {
    if (!cell) return null
    const state = stateOf(cell, runningKey)
    const last = cell.runs.at(-1)
    return (
      <button key={cell.key}
        className={`bend-box ${state.cls} ${cell.key === pickKey ? 'picked' : ''} ${next?.key === cell.key ? 'next' : ''}`}
        title={`${isStraight(cell.card) ? 'straight' : `R${cell.card.radius_mm} · ${cell.card.angle_deg}°`} at ${cell.massKg} kg — ${state.text}${last ? ` · last run ${last.started.replace('T', ' ').slice(0, 16)}` : ''}`}
        onClick={() => onPick({ card: cell.card, massKg: cell.massKg })}>
        <span className="bend-box-mark">{state.mark}</span>
        {state.cls === 'gap' && <span className="bend-box-gap">no lane {cell.missing.join(', ')}</span>}
        {several && <span className="bend-box-mass">{cell.massKg} kg</span>}
      </button>
    )
  }

  return (
    <div className="bend-checklist">
      <div className="bend-progress">
        <span className="bend-progress-count">{done} of {counted.length} done</span>
        <span className="bend-progress-bar"><i style={{ width: `${counted.length ? (100 * done) / counted.length : 0}%` }} /></span>
        {next ? (
          <button className="btn btn-secondary" onClick={() => onPick({ card: next.card, massKg: next.massKg })}>
            next: {isStraight(next.card) ? 'straight' : `R${next.card.radius_mm} · ${next.card.angle_deg}°`}
            {several ? ` at ${next.massKg} kg` : ''} →
          </button>
        ) : (
          <span className="ok">every card is done</span>
        )}
      </div>
      <table className="bend-matrix">
        <thead>
          <tr>
            <th />
            {plan.angles_deg.map((a) => <th key={a}>{a}°</th>)}
          </tr>
        </thead>
        <tbody>
          <tr className="bend-straight-row">
            <th title="no card, far deck at 0°: what the tube, roller and gearbox cost without a bend. Every card is compared with the straight run nearest in time.">
              straight
            </th>
            <td colSpan={Math.max(1, plan.angles_deg.length)}>
              <span className="bend-boxes">{plan.masses_kg.map((m) => box(byKey.get(cellKey({ radius_mm: null, angle_deg: 0 }, m))))}</span>
              <small>first and last of every session</small>
            </td>
          </tr>
          {plan.radii_mm.map((r) => (
            <tr key={r}>
              <th>R {r} mm</th>
              {plan.angles_deg.map((a) => (
                <td key={a}>
                  <span className="bend-boxes">{plan.masses_kg.map((m) => box(byKey.get(cellKey({ radius_mm: r, angle_deg: a }, m))))}</span>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="bend-legend">
        <span><b className="bend-box-mark todo">○</b> to do</span>
        <span><b className="bend-box-mark done">✓</b> done</span>
        <span><b className="bend-box-mark going">●</b> running</span>
        <span><b className="bend-box-mark failed">!</b> run, nothing counts</span>
        <span><b className="bend-box-gap">no lane B</b> one lane has no result</span>
        <span><b className="bend-box-mark skipped">–</b> left out</span>
      </p>
    </div>
  )
}

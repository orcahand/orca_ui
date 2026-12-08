// One matrix per lane, radius down and wrap angle across: each cell is what
// that card costs on that lane, as a number on a shade both lanes share.

import type { FocusEvent, PointerEvent, ReactNode } from 'react'
import { cardKey, cardLabel, cellKey, type BendCard, type BendRun } from '../bendTypes'
import type { Palette } from '../../theme/palette'
import { STALE_H } from './bendAnalysis'
import { metricDef, valueOf, type LaneView, type Metric, type Predict } from './bendView'
import { CellTip } from './CellTip'
import { useTip } from './chartHooks'
import { luminance, mixHex, rgb } from './chartMath'

const INK_DARK: [number, number, number] = [16, 15, 11]
const INK_LIGHT: [number, number, number] = [255, 255, 255]

// Low sits one step off the surface, high near full ink — in either theme.
const RAMP = [0.07, 0.86]

function shade(palette: Palette, t: number) {
  const fill = mixHex(palette.bg, palette.text, RAMP[0] + (RAMP[1] - RAMP[0]) * Math.min(1, Math.max(0, t)))
  const l = luminance(fill)
  const withLight = 1.05 / (l + 0.05)
  const withDark = (l + 0.05) / (luminance(INK_DARK) + 0.05)
  return { background: rgb(fill), color: rgb(withLight > withDark ? INK_LIGHT : INK_DARK) }
}

export function StaleIcon() {
  return (
    <svg className="bend-icon" viewBox="0 0 12 12" aria-hidden="true">
      <circle cx="6" cy="6" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M6 3.4V6l1.9 1.3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

export function MissingIcon() {
  return (
    <svg className="bend-icon" viewBox="0 0 12 12" aria-hidden="true">
      <circle cx="6" cy="6" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M2.8 9.2 9.2 2.8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

export function LaneTitle({ view, brief, children }: { view: LaneView; brief?: boolean; children?: ReactNode }) {
  const lane = view.lane
  return (
    <div className="bend-lane-head">
      <span className="bend-swatch" style={{ background: view.color }} />
      <b>lane {view.key}</b>
      {lane && !brief && (
        <span title={lane.notes || undefined}>
          {[lane.tube, lane.liner ? 'PTFE liner' : 'no liner', lane.tendon].filter(Boolean).join(' · ')}
        </span>
      )}
      {children}
    </div>
  )
}

interface MatrixProps {
  views: LaneView[]
  radii: number[]
  angles: number[]
  mass: number
  metric: Metric
  max: number // the shade's full value, shared by every lane and weight
  skipped: Set<string>
  runs: Map<string, BendRun>
  palette: Palette
  predict?: Predict
  onPick?: (card: BendCard, massKg: number) => void
}

export function BendMatrix({ views, radii, angles, mass, metric, max, skipped, runs, palette, predict, onPick }: MatrixProps) {
  const tip = useTip()
  const def = metricDef(metric)

  function cell(view: LaneView, card: BendCard) {
    const key = cardKey(card)
    const data = view.cells.get(key)
    const failed = view.failed.get(key)
    const value = data ? valueOf(metric, data) : null
    let body: ReactNode
    let cls = 'empty'
    let style: { background?: string; color?: string } = {}
    let label = `${cardLabel(card)}, lane ${view.key}: `
    let hint: ReactNode
    if (data && value !== null) {
      cls = 'value'
      style = shade(palette, value / max)
      label += `${value.toFixed(def.digits)}${def.unit}${data.stale ? ', straight run far away' : ''}`
      hint = <CellTip cell={data} predict={predict} runs={runs} />
      body = (
        <>
          {value.toFixed(def.digits)}
          {data.stale && <StaleIcon />}
          {data.n > 1 && <small>×{data.n}</small>}
        </>
      )
    } else if (data) {
      cls = 'nobase'
      label += 'no straight run to compare with'
      hint = <CellTip cell={data} predict={predict} runs={runs} />
      body = (
        <>
          —<MissingIcon />
        </>
      )
    } else if (failed) {
      cls = 'failed'
      const state = failed.some((l) => l.state === 'out') ? 'out' : failed.some((l) => l.state === 'unread') ? 'unread' : failed.some((l) => l.state === 'short') ? 'short' : 'no result'
      label += state
      hint = (
        <>
          <div className="bend-tip-title">
            {cardLabel(card)} · lane {view.key}
          </div>
          <div className="bend-tip-flag">
            {state === 'out'
              ? `The lane dropped out of the run${failed.find((l) => l.out_detail)?.out_detail ? `: ${failed.find((l) => l.out_detail)!.out_detail}` : ''}.`
              : state === 'unread'
                ? `No reading: ${failed.find((l) => l.state === 'unread')!.out_detail ?? 'the holds carried no load'}.`
                : state === 'short'
                  ? 'Too few cycles with both holds read.'
                : 'The run gave no result on this lane.'}{' '}
            Run the card again.
          </div>
        </>
      )
      body = state
    } else if (skipped.has(cellKey(card, mass))) {
      cls = 'skipped'
      label += 'left out of the plan'
      hint = <div className="bend-tip-title">{cardLabel(card)}: left out of the plan</div>
      body = 'skipped'
    } else {
      label += 'not run yet'
      hint = <div className="bend-tip-title">{cardLabel(card)}: not run yet</div>
    }
    const over = (e: PointerEvent) => tip.show(e.clientX, e.clientY, hint)
    const focus = (e: FocusEvent) => {
      const box = e.currentTarget.getBoundingClientRect()
      tip.show(box.right - 14, box.bottom - 14, hint)
    }
    return (
      <td key={key}>
        <button
          type="button"
          className={`bend-cell ${cls}`}
          style={style}
          aria-label={label}
          onPointerEnter={over}
          onPointerMove={over}
          onPointerLeave={tip.hide}
          onFocus={focus}
          onBlur={tip.hide}
          onClick={() => onPick?.(card, mass)}
        >
          {body}
        </button>
      </td>
    )
  }

  const onShow = views.flatMap((v) => [...v.cells.values()])
  return (
    <div className="bend-matrices">
      <div className="bend-lanes">
        {views.map((view) => (
          <div key={view.key} className="bend-lane">
            <LaneTitle view={view}>
              {view.mass_kg !== null && !view.otherMasses.length && view.mass_kg !== mass && <span>carries {view.mass_kg} kg</span>}
              {view.otherMasses.length > 0 && (
                <span className="warn">
                  showing {view.mass_kg} kg; runs with {view.otherMasses.join(', ')} kg left out
                </span>
              )}
            </LaneTitle>
            <table className="bend-matrix">
              <thead>
                <tr>
                  <th className="corner" title="rows: bend radius in mm · columns: wrap angle">
                    R \ θ
                  </th>
                  {angles.map((a) => (
                    <th key={a} scope="col">
                      {a}°
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {radii.map((r) => (
                  <tr key={r}>
                    <th scope="row">R{r}</th>
                    {angles.map((a) => cell(view, { radius_mm: r, angle_deg: a }))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      </div>
      <div className="bend-legend">
        {onShow.some((c) => !c.no_baseline) && (
          <span className="bend-ramp-key" title={def.title}>
            0
            <i style={{ background: `linear-gradient(to right, ${shade(palette, 0).background}, ${shade(palette, 1).background})` }} />
            {max.toFixed(Math.max(0, def.digits - 1))}
            {def.unit} {metric === 'loss' ? 'lost in the bend' : metric === 'mu' ? 'µ' : 'extra pull'}
          </span>
        )}
        {onShow.some((c) => c.n > 1 && !c.no_baseline) && <span>×n mean of n runs</span>}
        {onShow.some((c) => c.stale) && (
          <span>
            <StaleIcon /> straight run more than {STALE_H} h away
          </span>
        )}
        {onShow.some((c) => c.no_baseline) && (
          <span>
            <MissingIcon /> no straight run to compare with
          </span>
        )}
        <span className="bend-empty-key">
          <i /> not run yet
        </span>
      </div>
      {tip.node}
    </div>
  )
}

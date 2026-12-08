// What the results views share: the three ways to state a bend's cost and
// each lane's cells at the weight on show.

import { cardKey, counts, isStraight, type BendCampaign, type BendCard, type BendLane, type BendLaneResult, type BendRun } from '../bendTypes'
import { cells, derive, fitMu, lambdaOfLoss, type BendCell, type BendPoint } from './bendAnalysis'

export type Metric = 'loss' | 'mu' | 'force'

export interface MetricDef {
  key: Metric
  label: string
  unit: string
  digits: number
  title: string
}

export const METRICS: MetricDef[] = [
  { key: 'loss', label: 'loss %', unit: ' %', digits: 1, title: 'share of the tendon tension lost in the bend' },
  { key: 'mu', label: 'µ', unit: '', digits: 3, title: 'friction coefficient: the bend’s friction per radian of wrap' },
  { key: 'force', label: 'extra force N', unit: ' N', digits: 2, title: 'extra pull at the motor to lift the weight through the bend' },
]

export const metricDef = (metric: Metric) => METRICS.find((m) => m.key === metric)!

export interface Values {
  loss_pct: number | null
  mu: number | null
  force_n: number | null
}

export type Predict = (radiusMm: number, angleDeg: number, forceN: number) => number | null

export const valueOf = (metric: Metric, v: Values) => (metric === 'loss' ? v.loss_pct : metric === 'mu' ? v.mu : v.force_n)

export const sameMass = (a: number, b: number) => Math.abs(a - b) <= 0.001 + 1e-9

const rad = (deg: number) => (deg * Math.PI) / 180
export const weightOf = (cell: BendCell) => cell.points[0].lane.weight_n

/** A cell's err_lambda in the metric's own unit. */
export function errOf(metric: Metric, cell: BendCell): number | null {
  if (cell.lambda_bend === null || cell.err_lambda === null) return null
  if (metric === 'loss') return 100 * Math.exp(-cell.lambda_bend) * cell.err_lambda
  if (metric === 'mu') return cell.card.angle_deg > 0 ? cell.err_lambda / rad(cell.card.angle_deg) : null
  return weightOf(cell) * Math.exp(cell.lambda_bend) * cell.err_lambda
}

/** The model's loss for a card, restated in every metric. */
export function modelOf(predict: Predict | undefined, card: BendCard, weightN: number): Values | null {
  if (!predict || card.radius_mm === null) return null
  const loss = predict(card.radius_mm, card.angle_deg, weightN)
  if (loss === null || !Number.isFinite(loss) || loss >= 100) return null
  return derive(lambdaOfLoss(loss), card.angle_deg, weightN)
}

export interface LaneView {
  key: string
  lane: BendLane | null
  color: string
  mass_kg: number | null // what the lane carried under the weight on show
  weight_n: number | null
  otherMasses: number[] // further masses the lane carried under this weight, left out
  cells: Map<string, BendCell> // by cardKey
  failed: Map<string, BendLaneResult[]> // by cardKey: runs where the lane gave no result
  fit: { mu: number; n: number; rms: number } | null
}

/** Each lane's cells for one plan weight; a lane that carried several masses shows the most-run one. */
export function laneViews(campaign: BendCampaign, runs: BendRun[], points: BendPoint[], mass: number, laneColor: (key: string) => string): LaneView[] {
  const shown = runs.filter((r) => counts(r) && sameMass(r.mass_kg, mass))
  const shownCells = cells(points.filter((p) => sameMass(p.run.mass_kg, mass)))
  const keys = [...new Set([...campaign.lanes.map((l) => l.key), ...shown.flatMap((r) => r.lanes.map((l) => l.lane))])]
  return keys.map((key) => {
    const mine = shownCells.filter((c) => c.lane === key)
    const byMass = new Map<number, number>()
    for (const c of mine) byMass.set(c.mass_kg, (byMass.get(c.mass_kg) ?? 0) + c.points.length)
    const masses = [...byMass.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m)
    const kept = mine.filter((c) => c.mass_kg === masses[0])
    const failed = new Map<string, BendLaneResult[]>()
    for (const run of shown) {
      if (isStraight(run.card)) continue
      const lost = run.lanes.filter((l) => l.lane === key && (l.state !== 'ok' || l.lambda === null))
      if (lost.length) failed.set(cardKey(run.card), [...(failed.get(cardKey(run.card)) ?? []), ...lost])
    }
    return {
      key,
      lane: campaign.lanes.find((l) => l.key === key) ?? null,
      color: laneColor(key),
      mass_kg: masses[0] ?? null,
      weight_n: kept.length ? weightOf(kept[0]) : null,
      otherMasses: masses.slice(1),
      cells: new Map(kept.map((c) => [cardKey(c.card), c])),
      failed,
      fit: fitMu(kept),
    }
  })
}

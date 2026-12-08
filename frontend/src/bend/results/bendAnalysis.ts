// What a bend costs, from finished runs. A run's λ is the friction of the
// whole path; the bend's own share is the difference to straight runs of the
// same lane, weight and speed, taken either side of the card run in time.

import { cardKey, counts, isStraight, type BendCard, type BendLaneResult, type BendRun } from '../bendTypes'

export const STALE_H = 8 // a baseline further than this from the card run is flagged

const MASS_TOL_KG = 0.001
const SPEED_TOL_DEG_S = 1
const HOUR_MS = 3_600_000
const EPS = 1e-9

export interface BendBaseline {
  lambda: number // λ of the straight path at the card run's start
  spread: number | null // half the gap between the two straight runs; null with only one
  age_h: number // hours to the nearest straight run used
  stale: boolean
  runs: string[] // ids of the straight runs used, earlier first
}

export interface BendPoint {
  run: BendRun
  lane: BendLaneResult
  baseline: BendBaseline | null
  lambda_bend: number | null
  loss_pct: number | null
  mu: number | null
  force_n: number | null
  err_lambda: number | null
}

export interface BendCell {
  lane: string
  card: BendCard
  mass_kg: number
  n: number // runs averaged; with no baseline at all, the runs in the cell
  points: BendPoint[]
  lambda_bend: number | null
  loss_pct: number | null
  mu: number | null
  force_n: number | null
  err_lambda: number | null
  stale: boolean
  no_baseline: boolean
}

/** One lane of one counted straight run that can serve as a baseline. */
export interface StraightPoint {
  run: BendRun
  lane: BendLaneResult
  lambda: number
  t: number // ms, the run's start
}

const rad = (deg: number) => (deg * Math.PI) / 180
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length

/** λ of a bend as share of tension lost, as µ over its wrap, and as extra pull at the motor. */
export function derive(lambdaBend: number, angleDeg: number, weightN: number) {
  return {
    loss_pct: 100 * (1 - Math.exp(-lambdaBend)),
    mu: angleDeg > 0 ? lambdaBend / rad(angleDeg) : null,
    force_n: weightN * (Math.exp(lambdaBend) - 1),
  }
}

export const lambdaOfLoss = (lossPct: number) => -Math.log(1 - lossPct / 100)

export function straightPoints(runs: BendRun[]): StraightPoint[] {
  const out: StraightPoint[] = []
  for (const run of runs) {
    if (!counts(run) || !isStraight(run.card)) continue
    const t = Date.parse(run.started)
    if (!Number.isFinite(t)) continue
    for (const lane of run.lanes) {
      if (lane.state === 'ok' && lane.lambda !== null) out.push({ run, lane, lambda: lane.lambda, t })
    }
  }
  return out.sort((a, b) => a.t - b.t)
}

const sameSetup = (s: StraightPoint, run: BendRun, lane: BendLaneResult) =>
  s.lane.lane === lane.lane &&
  s.lane.motor_id === lane.motor_id &&
  Math.abs(s.lane.mass_kg - lane.mass_kg) <= MASS_TOL_KG + EPS &&
  Math.abs(s.run.speed_deg_s - run.speed_deg_s) <= SPEED_TOL_DEG_S + EPS

// Candidates come sorted by time.
function baselineAt(t: number, candidates: StraightPoint[]): BendBaseline | null {
  if (!Number.isFinite(t)) return null
  let before: StraightPoint | null = null
  let after: StraightPoint | null = null
  for (const s of candidates) {
    if (s.t <= t) before = s
    else if (after === null) after = s
  }
  const nearest = [before, after].filter((s) => s !== null).map((s) => Math.abs(t - s.t) / HOUR_MS)
  if (nearest.length === 0) return null
  const age_h = Math.min(...nearest)
  const stale = age_h > STALE_H
  if (before && after) {
    const lambda = before.lambda + ((after.lambda - before.lambda) * (t - before.t)) / (after.t - before.t)
    return { lambda, spread: Math.abs(after.lambda - before.lambda) / 2, age_h, stale, runs: [before.run.id, after.run.id] }
  }
  const only = (before ?? after)!
  return { lambda: only.lambda, spread: null, age_h, stale, runs: [only.run.id] }
}

/** One point per card run and lane that gave a result, set against its straight runs. */
export function analyse(runs: BendRun[]): BendPoint[] {
  const straights = straightPoints(runs)
  const points: BendPoint[] = []
  for (const run of runs) {
    if (!counts(run) || isStraight(run.card)) continue
    const t = Date.parse(run.started)
    for (const lane of run.lanes) {
      if (lane.state !== 'ok' || lane.lambda === null) continue
      const baseline = baselineAt(t, straights.filter((s) => sameSetup(s, run, lane)))
      if (baseline === null) {
        points.push({ run, lane, baseline, lambda_bend: null, loss_pct: null, mu: null, force_n: null, err_lambda: null })
        continue
      }
      const lambda_bend = lane.lambda - baseline.lambda
      points.push({
        run,
        lane,
        baseline,
        lambda_bend,
        ...derive(lambda_bend, run.card.angle_deg, lane.weight_n),
        err_lambda: Math.hypot(baseline.spread ?? 0, Math.abs(lane.drift ?? 0) / 2),
      })
    }
  }
  return points.sort((a, b) => Date.parse(a.run.started) - Date.parse(b.run.started) || a.lane.lane.localeCompare(b.lane.lane))
}

/** Repeats of one card on one lane at one weight, averaged in λ. */
export function cells(points: BendPoint[]): BendCell[] {
  const groups = new Map<string, BendPoint[]>()
  for (const p of points) {
    const key = `${p.lane.lane}|${cardKey(p.run.card)}|${Math.round(p.lane.mass_kg * 1000)}`
    groups.set(key, [...(groups.get(key) ?? []), p])
  }
  return [...groups.values()].map((group) => {
    const { lane, run } = group[0]
    const head = { lane: lane.lane, card: run.card, mass_kg: lane.mass_kg, points: group }
    const based = group.filter((p) => p.lambda_bend !== null)
    if (based.length === 0) {
      return { ...head, n: group.length, lambda_bend: null, loss_pct: null, mu: null, force_n: null, err_lambda: null, stale: false, no_baseline: true }
    }
    const lambdas = based.map((p) => p.lambda_bend!)
    const lambda_bend = mean(lambdas)
    const halfRange = (Math.max(...lambdas) - Math.min(...lambdas)) / 2
    return {
      ...head,
      n: based.length,
      lambda_bend,
      ...derive(lambda_bend, run.card.angle_deg, mean(based.map((p) => p.lane.weight_n))),
      err_lambda: Math.max(halfRange, mean(based.map((p) => p.err_lambda!))),
      stale: based.some((p) => p.baseline!.stale),
      no_baseline: false,
    }
  })
}

const fitted = (list: BendCell[]) => list.filter((c) => c.lambda_bend !== null && c.card.angle_deg > 0)

/** Least squares through the origin, λ_bend = µ·θ. */
export function fitMu(cells: BendCell[]): { mu: number; n: number; rms: number } | null {
  const used = fitted(cells)
  if (used.length === 0) return null
  const sxx = used.reduce((a, c) => a + rad(c.card.angle_deg) ** 2, 0)
  const sxy = used.reduce((a, c) => a + rad(c.card.angle_deg) * c.lambda_bend!, 0)
  const mu = sxy / sxx
  const rms = Math.sqrt(mean(used.map((c) => (c.lambda_bend! - mu * rad(c.card.angle_deg)) ** 2)))
  return { mu, n: used.length, rms }
}

/** The fitted µ's error, carried over from the cells' err_lambda. */
export function fitMuErr(cells: BendCell[]): number | null {
  const used = fitted(cells)
  if (used.length === 0) return null
  const sxx = used.reduce((a, c) => a + rad(c.card.angle_deg) ** 2, 0)
  return Math.sqrt(used.reduce((a, c) => a + (rad(c.card.angle_deg) * (c.err_lambda ?? 0)) ** 2, 0)) / sxx
}

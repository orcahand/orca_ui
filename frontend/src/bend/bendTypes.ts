// The bend bench's data, as the backend keeps it (orca_ui/hand/operations/bend.py):
// a campaign is one pair of lanes (tube, liner, tendon per lane) taken through
// a plan of bend cards and weights; each run is one card at one weight, both
// lanes lifting together. A run's summary sits beside its CSV.

import type { HangStopReason } from '../api/types'

export interface BendLane {
  key: string // 'A' | 'B'
  motor_id: number | null
  tube: string
  liner: boolean // PTFE liner inside the tube
  tendon: string
  notes: string
}

export interface BendPlan {
  radii_mm: number[]
  angles_deg: number[]
  masses_kg: number[]
  repeats: number // runs per card and weight
  baselines: number // straight runs per weight (2 = one opening, one closing)
  cycles: number // cycles per run, warm-up included
  warmup_cycles: number // first cycles left out of the result
  speed_deg_s: number
}

export interface BendCampaign {
  id: string
  name: string
  created: string // ISO
  notes: string
  lanes: BendLane[]
  plan: BendPlan
  skipped: string[] // cell keys left out on purpose
  dir: string // absolute folder
}

// A campaign in the list: how many runs it has, and how many count.
export interface BendCampaignInfo extends BendCampaign {
  runs: number
  counted: number
  last_run: string | null
}

// One card: straight is radius null, angle 0.
export interface BendCard {
  radius_mm: number | null
  angle_deg: number
}

// One lane of one run. Hold readings are the motor's standstill effort (0.1 %
// load units): after the lift it carries weight + friction, after lowering
// weight − friction. lambda = ½·ln(lift / lower) is the friction of the whole
// path in capstan terms (µ·θ summed over everything between spool and weight).
export interface BendLaneResult {
  lane: string
  motor_id: number
  mass_kg: number
  weight_n: number
  tube: string
  liner: boolean
  tendon: string
  tube_length_mm: number | null
  cycles: number // cycles with both holds read, warm-up left out
  hold_lift: number | null // median
  hold_lower: number | null // median
  share_pct: number | null // median 100·(lift − lower)/(lift + lower)
  lambda: number | null // median over the kept cycles
  lambda_iqr: number | null
  drift: number | null // lambda, last third − first third of the kept cycles
  temp_c: number | null // median
  state: 'ok' | 'short' | 'unread' | 'out' // short: too few cycles; unread: the holds carried no load; out: dropped out
  out_detail: string | null // why there is no result
  series: { cycle: number[]; lambda: (number | null)[]; temp_c: (number | null)[] } // every cycle, warm-up included
}

export interface BendRun {
  id: string // the files' base name, bend-YYYYMMDD-HHMMSS
  campaign: string
  cell: string // cellKey(card, mass_kg)
  card: BendCard
  mass_kg: number // the plan's weight; a lane may carry its own
  started: string // ISO
  ended: string // ISO
  speed_deg_s: number
  cycles_planned: number
  cycles_done: number
  warmup_cycles: number
  stop_reason: HangStopReason | null
  stop_detail: string | null
  direction: 'left' | 'right' | null // which way the far deck is pivoted
  notes: string
  lanes: BendLaneResult[]
  files: string[] // CSV parts, in the campaign's runs folder
  ignored: boolean // kept on disk, left out of the results
  valid: boolean // ended normally and at least one lane is 'ok'
}

export const STRAIGHT: BendCard = { radius_mm: null, angle_deg: 0 }

export const isStraight = (card: BendCard) => card.radius_mm === null

export const cardKey = (card: BendCard) => (isStraight(card) ? 'S' : `R${card.radius_mm}-T${card.angle_deg}`)

export const cellKey = (card: BendCard, massKg: number) => `${cardKey(card)}@${massKg}`

export const cardLabel = (card: BendCard) =>
  isStraight(card) ? 'straight' : `R${card.radius_mm} · ${card.angle_deg}°`

// A run that counts toward its cell and the results.
export const counts = (run: BendRun) => run.valid && !run.ignored

const MIN_KEPT_CYCLES = 10

/** Why a lane of a run has no result; null when it has one. */
export function laneProblem(run: BendRun, lane: BendLaneResult): string | null {
  if (lane.state === 'ok') return null
  if (lane.state === 'out') return `dropped out: ${lane.out_detail ?? ''}`
  // Enough cycles ran, yet too few had a hold current to read.
  const ran = lane.series.cycle.filter((c) => c > run.warmup_cycles).length
  if (lane.state === 'unread' || ran >= MIN_KEPT_CYCLES)
    return `no reading — ${lane.out_detail ?? `holding ${lane.mass_kg} kg took about 0 mA: the weight is too light for the motor to feel, or it was not hanging on the tendon`}`
  return 'too few cycles'
}

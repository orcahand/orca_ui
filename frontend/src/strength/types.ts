// Shapes of the strength campaign (orca_ui/hand/operations/strength.py).

export type AnglePreset = 'custom' | 'rom_min' | 'rom_max' | 'zero' | 'neutral'
export type PoseMode = 'rest' | 'target' | 'rom_min' | 'rom_max' | 'zero' | 'neutral'

export interface StrengthTest {
  key: string
  label: string
  fingers: string[]
  // Single-joint tests set joint + from_deg + to_deg; whole-hand tests set motion.
  joint?: string
  motion?: Record<string, [number, number]>
  // Per-finger replacements of motion / additions to posture; "{f}" is the card's finger.
  by_finger?: Record<string, { motion?: Record<string, [number, number]>; posture?: Record<string, number | 'neutral'> }>
  posture: Record<string, number | 'neutral'>
  // A squeeze with nothing hanging: the verdict is whether the object gave way,
  // or with reading_unit the operator enters what the scale showed.
  no_weight?: boolean
  reading_unit?: 'g' | null
  // The hold lasts until the operator opens the hand; the reading is the weight it slipped at.
  until_release?: boolean
  from_deg: number
  to_deg: number
  from_preset?: AnglePreset
  to_preset?: AnglePreset
  setup: string
}

export interface StrengthPlan {
  tests: StrengthTest[]
  currents_ma: number[]
  hold_s: number
  dwell_s?: number
  speed_deg_s: number
  levers_mm: Record<string, number>
  tip_levers_mm?: Record<string, number>
}

export interface ManualEntry {
  value: number | null
  current_ma: number | null
  note: string
  at: string
}

export interface StrengthCampaign {
  id: string
  name: string
  created: string
  hand: { id: string; nickname: string | null; model: string | null } | null
  plan: StrengthPlan
  manual: Record<string, ManualEntry>
  marked: Record<string, 'done' | 'skipped'>
  notes: string
}

export type Verdict = 'pass' | 'fail'

export interface LoggedServoPid {
  kp: number | null
  ki: number | null
  kd: number | null
}

export interface MotorSummaryEntry {
  joint: string
  motor: number
  from_deg: number
  to_deg: number
  start_deg: number | null
  reached_deg: number | null
  hold_mean_deg: number | null
  motor_hold_deg: number | null
  hold_current_ma: number | null
  peak_current_ma: number | null
  start_temp_c: number | null
  end_temp_c: number | null
  servo_gains?: LoggedServoPid | null
}

export interface StrengthAttempt {
  id: string
  at: string
  run_id: string
  card: string
  test: string
  finger: string
  joint: string
  motor: number
  is_multi?: boolean
  current_ma: number
  // false: the tested motor has no current register and ran at full output.
  current_limited?: boolean
  weight_g: number
  force_n?: number | null
  reps?: number
  reps_completed?: number
  from_deg: number
  to_deg: number
  hold_s: number
  dwell_s?: number
  verdict: Verdict | null
  override: Verdict | null
  // Scale reading in grams and the force it stands for.
  measured_g?: number | null
  measured_n?: number | null
  // How long the hold lasted, and whether a hot motor ended it instead of a slip.
  held_s?: number | null
  heat_fail?: boolean
  confirmed?: boolean
  start_deg?: number | null
  reached_deg: number | null
  hold_min_deg: number | null
  hold_mean_deg: number | null
  motor_start_deg?: number | null
  motor_hold_deg?: number | null
  hold_current_ma: number | null
  peak_current_ma?: number | null
  start_temp_c: number | null
  end_temp_c?: number | null
  servo_gains?: LoggedServoPid | Record<string, LoggedServoPid> | null
  motors_summary?: MotorSummaryEntry[]
  angle_source?: 'encoders' | 'motors'
  excluded?: boolean
  repeated?: boolean
  repeat_of?: string | null
  note: string
  trace: string
}

export type CardState = 'todo' | 'part' | 'done' | 'skipped'

export interface StrengthCard {
  key: string
  test: string
  finger: string
  current_ma: number
  state: CardState
  is_multi?: boolean
  no_weight?: boolean
  // Set on scale-reading cards: reading_g / force_n are the highest reading entered.
  reading_unit?: 'g' | null
  reading_g?: number | null
  until_release?: boolean
  // The highest reading was held until a hot motor ended the hold; it is not a slip weight.
  heat_limited?: boolean
  heat_after_s?: number | null
  // Verdict of a no-weight card: passed once, or only failed.
  result?: Verdict | null
  attempts: number
  unjudged?: number
  max_pass_g: number | null
  min_fail_g: number | null
  last_weight_g?: number | null
  best_current_ma?: number | null
  best_peak_current_ma?: number | null
  best_temp_c?: number | null
  weight_force_n?: number | null
  force_n: number | null
  torque_nm: number | null
  lever_mm: number | null
  tip_lever_mm?: number | null
}

export interface ManualTest {
  key: string
  label: string
  unit: string
}

/** Thumb-to-finger pinch derived from the joint results (strength_pinch.py). */
export interface PinchCalcRow {
  finger: string
  current_ma: number
  // Largest tip force each side's joint torques allow, and the joint that limits it.
  finger_n: number | null
  finger_limit: string | null
  thumb_n: number | null
  thumb_limit: string | null
  // The thumb side uses the fingers' average torque for a thumb joint not measured yet.
  thumb_assumed: boolean
  missing: string[]
  // The weaker side.
  pinch_n: number | null
  // Median of the measured thumb-index readings, and this finger scaled to it.
  check_n: number | null
  check_count: number
  scaled_n: number | null
}

export interface StrengthView {
  campaign: StrengthCampaign
  attempts: StrengthAttempt[]
  cards: Record<string, StrengthCard>
  pinch_calc?: PinchCalcRow[]
  manual_tests: ManualTest[]
}

export interface StrengthLive {
  phase: 'posture' | 'lift' | 'hold' | 'lower' | 'dwell' | 'rest'
  joint: string
  motor: number
  is_multi?: boolean
  rep?: number
  reps?: number
  target_deg: number
  angle_deg: number | null
  motor_deg?: number | null
  live_current_ma?: number | null
  peak_current_ma?: number | null
  temp_c?: number | null
  hold_remaining_s?: number | null
  current_ma: number
  weight_g: number
}

export const G = 9.81

export function calcMechanics(
  weightG: number | null | undefined,
  leverMm?: number | null,
  tipLeverMm?: number | null,
): { weightN: number | null; torqueNm: number | null; tipN: number | null; displayN: number | null } {
  if (weightG === null || weightG === undefined || !Number.isFinite(weightG)) {
    return { weightN: null, torqueNm: null, tipN: null, displayN: null }
  }
  const weightN = (weightG / 1000) * G
  const hasLever = leverMm !== null && leverMm !== undefined && leverMm > 0
  const torqueNm = hasLever ? weightN * (leverMm / 1000) : null
  const hasTip = torqueNm !== null && tipLeverMm !== null && tipLeverMm !== undefined && tipLeverMm > 0
  const tipN = hasTip ? torqueNm / (tipLeverMm / 1000) : null
  return {
    weightN,
    torqueNm,
    tipN,
    displayN: tipN ?? weightN,
  }
}

export const verdictOf = (a: StrengthAttempt): Verdict | null => {
  if (a.excluded) return null
  const v = a.override ?? a.verdict
  return v === 'pass' || v === 'fail' ? v : null
}

export const verdictWords = (noWeight: boolean) =>
  noWeight
    ? { pass: 'Crushed', fail: 'Not crushed', ask: 'Did the object give way?' }
    : { pass: 'Lifted', fail: 'Not lifted', ask: 'Did it lift the weight?' }

/** Wording of a reading test: a scale the hand squeezes, or the weight a held bar slipped at. */
export const readingWords = (untilRelease: boolean) =>
  untilRelease
    ? {
        run: 'Grip & Hold',
        load: 'Hold',
        column: 'slipped at',
        ask: 'At what weight did the bar slip?',
        got: 'slipped at',
        best: 'slipped at',
        placeholder: 'weight',
        note: 'note (which bar, how it slipped, …)',
        missing: 'without a slip weight',
      }
    : {
        run: 'Pinch & Hold',
        load: 'Pinch',
        column: 'scale reading',
        ask: 'What did the scale read?',
        got: 'on the scale:',
        best: 'best reading:',
        placeholder: 'scale',
        note: 'note (where the scale sat, …)',
        missing: 'without a reading',
      }

/** The joints a multi-joint card moves, as [rest, grasp], with "{f}" resolved. */
export function motionOf(test: StrengthTest | undefined, finger: string): Record<string, [number, number]> | null {
  const raw = test?.by_finger?.[finger]?.motion ?? test?.motion
  if (!raw) return null
  return Object.fromEntries(Object.entries(raw).map(([j, v]) => [j.replace('{f}', finger), v]))
}

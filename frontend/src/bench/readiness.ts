// Where the hand stands on the way to a test: one entry per setup stage, in
// order, and whether the strength tests may run. Strength needs a
// calibration taken after the last recorded tensioning — tensioning moves the
// stops. Slack test, tensioning and ranges can also be marked done by hand;
// the calibration cannot, since the joints are driven on it.

import type { HandInfo } from '../api/types'
import type { ConfirmableStage } from './confirmations'

export type StageState = 'done' | 'next' | 'todo' | 'warn'

export interface Stage {
  key: 'motors' | 'slack' | 'tension' | 'calibrate' | 'range'
  title: string
  state: StageState
  detail: string
  when: string | null
  // Marked done by the operator rather than recorded by a run.
  manual: boolean
  confirmable: boolean
}

export interface Readiness {
  stages: Stage[]
  strength: boolean
  blocker: string | null
  // Not blocking, but worth knowing before a campaign.
  caveat: string | null
}

const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN)

export function readiness(
  info: HandInfo | null,
  confirmed: Partial<Record<ConfirmableStage, string>> = {},
): Readiness {
  if (!info) return { stages: [], strength: false, blocker: 'no hand connected', caveat: null }

  const mapped = info.joints.filter((j) => j.motor_id !== null)
  const absent = info.absent_motors ?? []
  const motors: Stage = {
    key: 'motors',
    title: 'Motors',
    state: absent.length > 0 ? 'warn' : mapped.length > 0 ? 'done' : 'todo',
    detail:
      absent.length > 0
        ? `motor ${absent.join(', ')} did not answer`
        : `${mapped.length} joints on a motor`,
    when: null,
    manual: false,
    confirmable: false,
  }

  const slackTest = info.slack_test ?? null
  const slack: Stage = {
    key: 'slack',
    title: 'Slack test',
    state: !slackTest ? 'next' : slackTest.blocked ? 'warn' : 'done',
    detail: !slackTest
      ? 'not run on this hand'
      : slackTest.blocked
        ? (slackTest.block ?? 'too much slack')
        : 'slack within half a turn',
    when: slackTest?.recorded_at ?? null,
    manual: false,
    confirmable: true,
  }

  const last = info.last_tension ?? null
  const progress = info.tension_progress ?? null
  const tensioned = last !== null && (progress === null || progress.updated_at <= last.completed_at)
  const tension: Stage = {
    key: 'tension',
    title: 'Tension',
    state: tensioned ? 'done' : progress ? 'warn' : 'next',
    detail: tensioned
      ? last?.mode === 'hold'
        ? 'held and ratcheted'
        : `${last?.rounds ?? '?'} rounds`
      : progress
        ? 'started, not finished'
        : 'not tensioned',
    when: last?.completed_at ?? null,
    manual: false,
    confirmable: true,
  }

  const calibration = info.calibration
  const calibratedAt = info.hand?.calibration.calibrated_at ?? null
  const calibrated = calibration?.motors === true && calibration.missing_anchors.length === 0
  const stale = calibrated && tensioned && time(calibratedAt) < time(last?.completed_at)
  const calibrate: Stage = {
    key: 'calibrate',
    title: 'Calibrate',
    state: !calibrated ? (tensioned ? 'next' : 'todo') : stale ? 'warn' : 'done',
    detail: !calibrated
      ? calibration?.missing_anchors.length
        ? `${calibration.missing_anchors.length} joints without an anchor`
        : 'not calibrated'
      : stale
        ? 'older than the last tensioning'
        : 'stops recorded',
    when: calibratedAt,
    manual: false,
    confirmable: false,
  }

  const ranges = info.hand?.joint_ranges ?? null
  const range: Stage = {
    key: 'range',
    title: 'Ranges',
    state: ranges?.source === 'measured' ? 'done' : calibrated ? 'next' : 'todo',
    detail: ranges?.source === 'measured' ? 'measured on this hand' : "the model's ranges",
    when: ranges?.measured_at ?? null,
    manual: false,
    confirmable: true,
  }

  // A manual mark fills in a stage the hand has no good record of. A slack
  // test that failed is a measured problem, not a missing record: it stays.
  if (slackTest?.blocked) slack.confirmable = false
  for (const stage of [slack, tension, range]) {
    const at = confirmed[stage.key as ConfirmableStage]
    if (at && stage.confirmable && stage.state !== 'done') {
      stage.state = 'done'
      stage.detail = 'marked done by you'
      stage.when = at
      stage.manual = true
    }
  }
  if (!calibrated) calibrate.state = tension.state === 'done' ? 'next' : 'todo'

  const blocker = absent.length
    ? `motor ${absent.join(', ')} did not answer`
    : !calibrated
      ? 'calibrate the hand first'
      : stale
        ? 'calibrate again: the calibration is older than the last tensioning'
        : null
  const caveat = !tensioned && !tension.manual
    ? 'no finished tensioning on record for this hand'
    : !calibratedAt
      ? 'the calibration in force is not from this computer'
      : null
  return { stages: [motors, slack, tension, calibrate, range], strength: blocker === null, blocker, caveat }
}

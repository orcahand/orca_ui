// Where the hand stands on the way to a test: one entry per setup stage, in
// order, and whether the strength tests may run. Strength needs a
// calibration taken after the last tensioning — tensioning moves the stops.

import type { HandInfo } from '../api/types'

export type StageState = 'done' | 'next' | 'todo' | 'warn'

export interface Stage {
  key: 'motors' | 'slack' | 'tension' | 'calibrate' | 'range'
  title: string
  state: StageState
  detail: string
  when: string | null
}

export interface Readiness {
  stages: Stage[]
  strength: boolean
  blocker: string | null
  // Not blocking, but worth knowing before a campaign.
  caveat: string | null
}

const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN)

export function readiness(info: HandInfo | null): Readiness {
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
  }

  const ranges = info.hand?.joint_ranges ?? null
  const range: Stage = {
    key: 'range',
    title: 'Ranges',
    state: ranges?.source === 'measured' ? 'done' : calibrated ? 'next' : 'todo',
    detail: ranges?.source === 'measured' ? 'measured on this hand' : "the model's ranges",
    when: ranges?.measured_at ?? null,
  }

  const blocker = absent.length
    ? `motor ${absent.join(', ')} did not answer`
    : !calibrated
      ? 'calibrate the hand first'
      : stale
        ? 'calibrate again: the calibration is older than the last tensioning'
        : null
  const caveat = !tensioned
    ? 'no finished tensioning on record for this hand'
    : !calibratedAt
      ? 'the calibration in force is not from this computer'
      : null
  return { stages: [motors, slack, tension, calibrate, range], strength: blocker === null, blocker, caveat }
}

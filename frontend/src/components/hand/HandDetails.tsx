// What the console knows about the connected physical hand from its own folder
// in orca_core's hand store: who it is (serial, else board ID) and its
// nickname, and per unit (motor calibration, touch zero, joint ranges) which version is in force:
// this computer's or its board's, whichever was chosen later.
// Shown in the header's hand menu and in Setup's Calibrate step.

import { useState } from 'react'
import { api } from '../../api/rest'
import type { HandStoreInfo, HandUnit, UnitVersion, UnitVersions } from '../../api/types'
import { useOperationActive } from '../../state/operationStore'
import { handFailed, refreshHandInfo } from './handStore'
import { shortDate } from '../setup/setupUtils'

function NicknameField({ hand }: { hand: HandStoreInfo }) {
  const [draft, setDraft] = useState<string | null>(null)
  const save = () => {
    if (draft === null) return
    const value = draft.trim() || null
    setDraft(null)
    if (value === (hand.nickname ?? null)) return
    api
      .setHandNickname(value)
      .then(() => refreshHandInfo())
      .catch(handFailed('save the nickname'))
  }
  if (draft !== null) {
    return (
      <input
        className="hand-nickname-input"
        autoFocus
        maxLength={64}
        value={draft}
        placeholder="nickname"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === 'Enter') save()
          if (e.key === 'Escape') setDraft(null)
        }}
      />
    )
  }
  return (
    <button
      className="hand-link"
      title="A name for this hand, shown only in this console"
      onClick={() => setDraft(hand.nickname ?? '')}
    >
      {hand.nickname ? `“${hand.nickname}” · rename` : 'add a nickname'}
    </button>
  )
}

function RestorePrevious({ hand }: { hand: HandStoreInfo }) {
  const busy = useOperationActive()
  const [asking, setAsking] = useState(false)
  const [working, setWorking] = useState(false)
  const { previous_at: previousAt } = hand.calibration
  if (!hand.calibration.previous_available) return null
  const restore = () => {
    setWorking(true)
    api
      .restorePreviousCalibration()
      .then(() => refreshHandInfo())
      .catch(handFailed('restore the previous calibration'))
      .finally(() => {
        setWorking(false)
        setAsking(false)
      })
  }
  if (asking) {
    return (
      <span className="hand-confirm">
        put back the calibration{previousAt ? ` from ${shortDate(previousAt)}` : ''}? The hand
        reconnects.
        <button className="hand-link" disabled={working || busy} onClick={restore}>
          restore
        </button>
        <button className="hand-link" onClick={() => setAsking(false)}>
          cancel
        </button>
      </span>
    )
  }
  return (
    <button
      className="hand-link"
      disabled={busy}
      title={busy ? 'An operation is running — stop it first.' : undefined}
      onClick={() => setAsking(true)}
    >
      restore previous calibration
    </button>
  )
}

const WHOSE = { computer: "this computer's", board: "the board's" } as const

export function versionDates(v: UnitVersion | null): string {
  if (!v) return 'none'
  const measured = v.measured_at ? `measured ${shortDate(v.measured_at)}` : 'undated'
  const chosen = v.chosen_at && v.chosen_at !== v.measured_at ? `, chosen ${shortDate(v.chosen_at)}` : ''
  return measured + chosen + (v.how && v.how !== 'measured' ? ` (${v.how})` : '')
}

// Which version of a unit is in force (the one chosen later, this computer's or the board's), and
// "use the other one": it is chosen now, the hand reconnects on it (the board's is never copied).
export function UnitChoice({ unit, versions }: { unit: HandUnit; versions: UnitVersions }) {
  const busy = useOperationActive()
  const [working, setWorking] = useState(false)
  const { in_force: inForce } = versions
  if (!inForce) return null
  const other = inForce === 'computer' ? 'board' : 'computer'
  const known =
    versions.board_source === 'unreadable'
      ? " The board's store could not be read at connect: its version is the copy last read."
      : versions.board_source === 'copy'
        ? " The board's version is the copy last read."
        : ''
  const title =
    `In force: ${WHOSE[inForce]} (${versionDates(versions[inForce])}). ` +
    `${WHOSE[other][0].toUpperCase()}${WHOSE[other].slice(1)}: ${versionDates(versions[other])}. ` +
    'At connect the version chosen later is in force; a tie goes to this computer.' +
    known
  const use = () => {
    setWorking(true)
    api
      .chooseUnitVersion(unit, other)
      .then(() => refreshHandInfo())
      .catch(handFailed(`use ${WHOSE[other]} version`))
      .finally(() => setWorking(false))
  }
  return (
    <>
      <span className="hand-key" title={title}>
        · {inForce === 'board' ? 'from its board' : 'on this computer'}
      </span>
      {versions[other] && (
        <button
          className="hand-link"
          disabled={working || busy}
          title={busy ? 'An operation is running — stop it first.' : `${title} The hand reconnects.`}
          onClick={use}
        >
          use {WHOSE[other]}
        </button>
      )}
    </>
  )
}

export function HandDetails({ hand }: { hand: HandStoreInfo }) {
  const { calibration, joint_ranges: ranges } = hand
  return (
    <div className="hand-details">
      <div className="hand-line">
        <span className="hand-key">hand</span>
        <code
          title={
            hand.folder
              ? `The calibration and setup files for this specific hand are saved under ${hand.folder}`
              : undefined
          }
        >
          {hand.id}
        </code>
        <NicknameField hand={hand} />
      </div>
      <div className="hand-line">
        <span className="hand-key">calibration</span>
        <span title={calibration.stored_on === 'board' ? "Read from the hand's board: nothing copied" : calibration.path ?? undefined}>
          {calibration.calibrated_at
            ? `calibrated ${shortDate(calibration.calibrated_at)}`
            : calibration.stored_on
              ? 'calibrated (undated)'
              : 'none on this computer or its board yet'}
        </span>
        <UnitChoice unit="motor" versions={hand.units.motor} />
        <RestorePrevious hand={hand} />
      </div>
      {hand.units.touch.in_force && (
        <div className="hand-line">
          <span className="hand-key">touch zero</span>
          <span>{versionDates(hand.units.touch[hand.units.touch.in_force])}</span>
          <UnitChoice unit="touch" versions={hand.units.touch} />
        </div>
      )}
      <div className="hand-line">
        <span className="hand-key">joint ranges</span>
        <span
          title={
            ranges.stored_on === 'board'
              ? `Read from the hand's board (chosen after this computer's ${ranges.path ?? 'joint_ranges.yaml'}): nothing copied`
              : ranges.path
                ? `Joint ranges on this hand are read from ${ranges.path}`
                : undefined
          }
        >
          {ranges.source === 'measured'
            ? `measured on this hand${ranges.measured_at ? ` (${shortDate(ranges.measured_at)})` : ''}` +
              `, ${ranges.joints.length} joints`
            : 'model defaults'}
        </span>
        <UnitChoice unit="ranges" versions={hand.units.ranges} />
      </div>
    </div>
  )
}

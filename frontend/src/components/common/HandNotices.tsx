// Notices about the connected hand's files, as banners that never block: a unit in
// force from the hand's board (chosen after this computer's version), and per-hand
// files from before the hand store that were found and are not used.

import { useState } from 'react'
import { api } from '../../api/rest'
import { useAppStore } from '../../state/appStore'
import { useOperationActive } from '../../state/operationStore'
import { handFailed, refreshHandInfo } from '../hand/handStore'
import { versionDates } from '../hand/HandDetails'

const LABELS = { motor: 'motor calibration', touch: 'touch zero', ranges: 'joint ranges' } as const

function BoardInForceNotice() {
  const hand = useAppStore((s) => s.handInfo?.hand ?? null)
  const busy = useOperationActive()
  const [working, setWorking] = useState(false)
  const units = hand?.board_in_force ?? []
  if (!hand || units.length === 0) return null
  const run = (call: () => Promise<unknown>, what: string) => {
    setWorking(true)
    call()
      .then(() => refreshHandInfo())
      .catch(handFailed(what))
      .finally(() => setWorking(false))
  }
  return (
    <div className="hand-notice">
      <span>
        In force from the hand's board, chosen after this computer's:{' '}
        {units
          .map((u) => `${LABELS[u]} (${versionDates(hand.units[u].board)}; this computer's: ${versionDates(hand.units[u].computer)})`)
          .join(', ')}
        .
      </span>
      {units.map((u) => (
        <button
          key={u}
          className="btn btn-secondary btn-sm"
          disabled={working || busy}
          title={busy ? 'An operation is running — stop it first.' : "Chosen now, so it stays in force. The hand reconnects."}
          onClick={() => run(() => api.chooseUnitVersion(u, 'computer'), `use this computer's ${LABELS[u]}`)}
        >
          use this computer's {LABELS[u]}
        </button>
      ))}
      <button
        className="hand-link"
        disabled={working}
        title="Hidden until you disconnect or another hand connects."
        onClick={() => run(() => api.acknowledgeBoardInForce(), 'hide the notice')}
      >
        OK
      </button>
    </div>
  )
}

function LegacyFilesNotice() {
  const files = useAppStore((s) => s.handInfo?.hand?.legacy_files) ?? []
  const calibrated = useAppStore((s) => Boolean(s.handInfo?.hand?.calibration.calibrated_at))
  if (files.length === 0) return null
  const dismiss = () =>
    void api
      .dismissLegacyFiles()
      .then(() => refreshHandInfo())
      .catch(handFailed('dismiss the notice'))
  return (
    <div className="hand-notice">
      <span title={files.join('\n')}>
        Older calibration and setup files from before this version were found and are
        intentionally not used (files are now kept per hand)
        {calibrated ? '.' : '; please calibrate.'}
      </span>
      <button className="btn btn-secondary btn-sm" onClick={dismiss}>
        Dismiss
      </button>
    </div>
  )
}

export function HandNotices() {
  return (
    <>
      <BoardInForceNotice />
      <LegacyFilesNotice />
    </>
  )
}

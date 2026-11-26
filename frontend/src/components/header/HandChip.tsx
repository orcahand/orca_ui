// The connected hand as one header chip: its state as a dot and a word, which hand it is, and a
// pop-over with what used to be separate chips (model, hardware version, board, the orca_core
// build, disconnect / reconnect, the hand's own details, what's new). Not modal: a click away or
// Escape folds it up.

import { useEffect, useRef, useState } from 'react'
import type { HandState } from '../../api/types'
import { useAppStore } from '../../state/appStore'
import { hasUnseenChangelog, useChangelogStore } from '../../state/changelogStore'
import { HandDetails } from '../hand/HandDetails'
import { BoardPicker } from './BoardPicker'
import { HardwareVersionBadge } from './HardwareVersion'
import { LinkControls } from './LinkControls'
import { ModelPicker } from './ModelPicker'

type Tone = 'ok' | 'warn' | 'err' | 'run'

const STATE: Record<HandState, { word: string; tone: Tone }> = {
  connected: { word: 'Connected', tone: 'ok' },
  degraded: { word: 'Degraded', tone: 'warn' },
  detecting: { word: 'Detecting…', tone: 'warn' },
  connecting: { word: 'Connecting…', tone: 'warn' },
  reconnecting: { word: 'Reconnecting…', tone: 'warn' },
  maintenance: { word: 'Maintenance', tone: 'run' },
  disconnected: { word: 'Disconnected', tone: 'err' },
}

export function HandChip() {
  const status = useAppStore((s) => s.status)
  const handInfo = useAppStore((s) => s.handInfo)
  const wsConnected = useAppStore((s) => s.wsConnected)
  const unseen = useChangelogStore(hasUnseenChangelog)
  const openChangelog = useChangelogStore((s) => s.open)
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onDown)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onDown)
    }
  }, [open])

  const state: HandState = !wsConnected ? 'disconnected' : (status?.state ?? 'detecting')
  const shown = !wsConnected
    ? { word: 'Backend offline', tone: 'err' as Tone }
    : status?.leaving_maintenance
      ? { word: 'Leaving maintenance…', tone: 'run' as Tone }
      : (STATE[state] ?? { word: state, tone: 'warn' as Tone })
  const hand = status?.bare ? null : (handInfo?.hand ?? null)
  const side = handInfo?.side === 'left' ? 'Left hand' : 'Right hand'
  const core = handInfo?.core
  const who =
    status?.bare ? 'Motors only' : hand && state === 'connected' ? side : shown.word

  return (
    <div className="hand-chip" ref={ref}>
      <button
        type="button"
        className="hand-chip-button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        title={`${shown.word}: the hand, its model, board and link`}
      >
        <span className={`hand-chip-dot ${shown.tone}`} aria-hidden="true" />
        <span className="hand-chip-who">{who}</span>
        {hand && state === 'connected' && <span className="hand-chip-id">{hand.nickname ?? hand.id}</span>}
        {unseen && <span className="hand-chip-new" title="What's new: unread release notes" />}
        <span className="hand-chip-caret" aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="hand-chip-pop" role="region" aria-label="Connected hand">
          <dl className="hand-chip-facts">
            <dt>Link</dt>
            <dd>
              <span className={`hand-chip-dot ${shown.tone}`} aria-hidden="true" /> {shown.word}
              <LinkControls />
            </dd>
            <dt>Model</dt>
            <dd>
              <ModelPicker />
            </dd>
            {!status?.bare && (
              <>
                <dt>Hardware</dt>
                <dd>
                  <HardwareVersionBadge />
                </dd>
              </>
            )}
            <dt>Board</dt>
            <dd>
              <BoardPicker />
              {!status?.board_pinned && <span className="hand-chip-muted">picked automatically</span>}
            </dd>
            {core?.development && (
              <>
                <dt>Core</dt>
                <dd>
                  <span className="capability-badge dev-build" title={core.summary}>
                    DEV CORE
                    {core.branch ? ` · ${core.branch}` : ''}
                    {core.dirty ? ' *' : ''}
                  </span>
                </dd>
              </>
            )}
          </dl>
          {hand && <HandDetails hand={hand} />}
          <div className="hand-chip-row">
            <button
              type="button"
              className={`btn btn-secondary btn-sm${unseen ? ' unseen' : ''}`}
              onClick={() => {
                setOpen(false)
                openChangelog()
              }}
            >
              What’s new{unseen ? ' ●' : ''}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// Glide every joint back to the hand's neutral resting position, and optionally
// configure / save a custom neutral pose for the connected hand.

import { useEffect, useRef, useState } from 'react'
import { api } from '../../api/rest'
import { useAppStore } from '../../state/appStore'
import { goNeutral } from '../../state/commandBus'
import { useControlGate, useOperationActive } from '../../state/operationStore'

export function NeutralButton({
  label = '⌂ Neutral',
  showConfigure = false,
}: {
  label?: string
  showConfigure?: boolean
}) {
  const wsConnected = useAppStore((s) => s.wsConnected)
  const state = useAppStore((s) => s.status?.state ?? 'detecting')
  const hasMotors = useAppStore((s) => s.status?.capabilities?.motors ?? false)
  const handInfo = useAppStore((s) => s.handInfo)
  const setHandInfo = useAppStore((s) => s.setHandInfo)
  const calibrated = handInfo?.calibration.motors ?? null
  const torqueOn = useAppStore(
    (s) => s.control?.torque_enabled ?? s.status?.torque_enabled ?? false,
  )
  const directArmed = useAppStore((s) => s.control?.direct_motor_mode ?? false)
  const setError = useAppStore((s) => s.setError)
  const gate = useControlGate()
  const opActive = useOperationActive()
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  const [flash, setFlash] = useState<string | null>(null)
  const [draft, setDraft] = useState<Record<string, number>>({})
  const wrapRef = useRef<HTMLDivElement | null>(null)

  const connected =
    wsConnected && (state === 'connected' || state === 'degraded') && hasMotors
  const moveReason = !connected
    ? 'the hand is not connected'
    : calibrated === null
      ? 'loading hand…'
      : !calibrated
        ? 'calibrate the hand first'
        : !gate.manualAllowed
          ? (gate.reason ?? 'manual control unavailable')
          : opActive
            ? 'an operation is running — stop it first'
            : directArmed
              ? 'direct motor mode is armed'
              : !torqueOn
                ? 'torque is off — enable it first'
                : null

  const configReason = !connected
    ? 'the hand is not connected'
    : opActive
      ? 'an operation is running — stop it first'
      : null

  useEffect(() => {
    if (!open || !handInfo) return
    const next: Record<string, number> = {}
    for (const j of handInfo.joints) next[j.id] = j.neutral
    setDraft(next)
  }, [open, handInfo])

  useEffect(() => {
    if (!open) return
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [open])

  useEffect(() => {
    if (!flash) return
    const t = window.setTimeout(() => setFlash(null), 2200)
    return () => window.clearTimeout(t)
  }, [flash])

  const onMoveNeutral = async () => {
    setBusy(true)
    try {
      await goNeutral()
    } catch (error) {
      setError(String((error as Error).message ?? error))
    } finally {
      setBusy(false)
    }
  }

  const runSave = async (fn: () => Promise<typeof handInfo>, okMsg: string) => {
    setBusy(true)
    try {
      const updated = await fn()
      if (updated) setHandInfo(updated)
      setError(null)
      setFlash(okMsg)
    } catch (error) {
      setError(String((error as Error).message ?? error))
    } finally {
      setBusy(false)
    }
  }

  const saveCurrent = () =>
    void runSave(() => api.saveJointsNeutral(), '✓ Saved current pose')

  const saveAllZero = () => {
    if (!handInfo) return
    const zeros: Record<string, number> = {}
    for (const j of handInfo.joints) {
      zeros[j.id] = Math.max(j.rom[0], Math.min(j.rom[1], 0))
    }
    void runSave(() => api.saveJointsNeutral(zeros), '✓ Saved 0° neutral')
  }

  const saveDraft = () =>
    void runSave(() => api.saveJointsNeutral(draft), '✓ Saved neutral angles')

  const resetDefault = () =>
    void runSave(() => api.resetJointsNeutral(), '✓ Restored default')

  const moveBtn = (
    <button
      type="button"
      className="btn btn-secondary"
      disabled={busy || moveReason !== null}
      title={moveReason ?? 'move every joint back to its saved neutral position'}
      onClick={() => void onMoveNeutral()}
    >
      {label}
    </button>
  )

  if (!showConfigure) return moveBtn

  return (
    <div ref={wrapRef} style={{ position: 'relative', display: 'inline-flex', gap: 6, alignItems: 'center' }}>
      {moveBtn}
      <button
        type="button"
        className="btn btn-secondary"
        disabled={busy || configReason !== null}
        title={configReason ?? 'set or edit this hand’s saved neutral position'}
        onClick={() => setOpen((v) => !v)}
      >
        Set neutral {open ? '▴' : '▾'}
      </button>
      {flash && <span style={{ fontSize: 11, color: 'var(--ok)' }}>{flash}</span>}

      {open && handInfo && (
        <div
          className="panel"
          style={{
            position: 'absolute',
            top: 'calc(100% + 6px)',
            left: 0,
            zIndex: 60,
            minWidth: 330,
            maxWidth: 420,
            padding: 12,
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.35)',
            border: '1px solid var(--panel-border-strong)',
            display: 'grid',
            gap: 10,
          }}
        >
          <div style={{ fontSize: 12, color: 'var(--text-bright)', fontWeight: 600 }}>
            Neutral position
            {handInfo.neutral_customized && (
              <span style={{ marginLeft: 8, fontSize: 11, color: 'var(--accent)', fontWeight: 400 }}>
                customized
              </span>
            )}
          </div>
          <div style={{ fontSize: 11, color: 'var(--dim)', lineHeight: 1.4 }}>
            Pose the hand with sliders (torque on) or by hand (torque off), then capture it — or set exact joint angles below.
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || calibrated !== true}
              title={calibrated !== true ? 'calibrate the hand first to read its current pose' : 'save where the hand is right now as Neutral'}
              onClick={saveCurrent}
            >
              Save current pose
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              title="set every joint’s neutral angle to 0° (clamped to ROM)"
              onClick={saveAllZero}
            >
              Set all 0°
            </button>
            {handInfo.neutral_customized && (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy}
                title="restore the model’s factory default neutral position"
                onClick={resetDefault}
              >
                Reset default
              </button>
            )}
          </div>

          <details style={{ fontSize: 11 }}>
            <summary style={{ cursor: 'pointer', color: 'var(--dim)' }}>
              Edit per-joint angles ({handInfo.joints.length} joints)
            </summary>
            <div
              style={{
                marginTop: 8,
                maxHeight: 240,
                overflowY: 'auto',
                display: 'grid',
                gridTemplateColumns: '1fr auto auto',
                gap: '4px 8px',
                alignItems: 'center',
              }}
            >
              {handInfo.joints.map((j) => (
                <div key={j.id} style={{ display: 'contents' }}>
                  <span style={{ color: 'var(--text)' }}>{j.id}</span>
                  <input
                    type="number"
                    min={j.rom[0]}
                    max={j.rom[1]}
                    step={1}
                    value={draft[j.id] ?? j.neutral}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, [j.id]: Number(e.target.value) }))
                    }
                    style={{ width: 64 }}
                  />
                  <span style={{ color: 'var(--dimmer)', fontSize: 10 }}>
                    {j.rom[0]}..{j.rom[1]}°
                  </span>
                </div>
              ))}
            </div>
            <div style={{ marginTop: 8, display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={saveDraft}
              >
                Save angles
              </button>
            </div>
          </details>
        </div>
      )}
    </div>
  )
}

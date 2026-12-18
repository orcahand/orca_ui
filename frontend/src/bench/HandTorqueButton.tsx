// Torque on / off for the whole hand, next to the E-stop in the page header,
// which stays in view while the page scrolls.

import { useState } from 'react'
import { api } from '../api/rest'
import { useAppStore } from '../state/appStore'
import { useOperationActive } from '../state/operationStore'

export function HandTorqueButton() {
  const control = useAppStore((s) => s.control)
  const torque = useAppStore((s) => s.control?.torque_enabled ?? s.status?.torque_enabled ?? false)
  const state = useAppStore((s) => s.status?.state ?? 'detecting')
  const motors = useAppStore((s) => s.status?.capabilities?.motors ?? false)
  const setError = useAppStore((s) => s.setError)
  const opActive = useOperationActive()
  const [busy, setBusy] = useState(false)

  const connected = (state === 'connected' || state === 'degraded') && motors
  const owned = control !== null && control !== undefined && control.control_source !== 'manual'
  const why = !connected
    ? 'the hand is not connected'
    : opActive
      ? 'a run is in progress — stop it first'
      : owned
        ? 'something else is driving the hand'
        : null

  const toggle = async () => {
    setBusy(true)
    try {
      if (torque) await api.torqueDisable()
      else await api.torqueEnable()
      setError(null)
    } catch (error) {
      setError(String((error as Error).message ?? error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <button
      className={`btn-estop ${torque ? '' : 'hand-torque-arm'}`}
      disabled={busy || why !== null}
      title={why ?? (torque ? 'torque off: the hand goes limp' : 'torque on: the hand holds its pose and can be moved')}
      onClick={() => void toggle()}
    >
      {torque ? '◼ Disable torque' : '⏻ Enable torque'}
    </button>
  )
}

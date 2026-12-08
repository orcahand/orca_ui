// Which motor is under test and which one is the load, picked above the two
// motor cards. Picking the other role's motor, or Swap, trades them.

import type { LoadExtra } from '../api/types'
import { useBenchStore } from '../bench/benchStore'
import { isOperationActive, useOperationStore } from '../state/operationStore'
import { type LoadRoles as Roles, useLoadStore } from './loadStore'

const ROLES: { key: keyof Roles; label: string }[] = [
  { key: 'dut', label: 'Moves (under test)' },
  { key: 'load', label: 'Pulls (load)' },
]

export function LoadRoles() {
  const roles = useLoadStore((s) => s.roles)
  const pickRole = useLoadStore((s) => s.pickRole)
  const setRoles = useLoadStore((s) => s.setRoles)
  const motors = useBenchStore((s) => s.motors)
  const running = useOperationStore(
    (s) => isOperationActive(s.operation) && s.operation?.kind === 'motor_load',
  )
  const extra = useOperationStore((s) =>
    s.operation?.kind === 'motor_load' ? (s.operation.extra as LoadExtra | null) : null,
  )
  // During a run the roles are the run's, whatever was picked since.
  const shown: Roles = running && extra ? { dut: extra.dut_id, load: extra.load_id } : roles

  return (
    <section className="panel load-roles">
      {ROLES.map(({ key, label }, i) => (
        <div key={key} className="load-roles-pick">
          {i === 1 && (
            <button
              className="btn btn-secondary"
              disabled={running || shown.dut === null || shown.load === null}
              title="swap the two roles"
              onClick={() => setRoles({ dut: roles.load, load: roles.dut })}
            >
              ⇄ Swap
            </button>
          )}
          <span className={`load-role-badge ${key}`}>{label}</span>
          <select
            value={shown[key] ?? ''}
            disabled={running}
            onChange={(e) => pickRole(key, e.target.value === '' ? null : parseInt(e.target.value, 10))}
          >
            <option value="">— pick a motor —</option>
            {motors.map((m) => (
              <option key={m.id} value={m.id}>
                motor {m.number} (id {m.id})
              </option>
            ))}
          </select>
        </div>
      ))}
      {motors.length < 2 && <span className="bench-blocked">the bus shows {motors.length} motor(s); a load test needs two</span>}
    </section>
  )
}

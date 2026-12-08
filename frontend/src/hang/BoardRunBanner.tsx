// The program the board runs by itself (Weight tab, "Run on the board"):
// what it is doing, its counters, and the way to end it. Shown whenever the
// board has one stored, since it starts again at every power-up until it is
// stopped here.
import { useState } from 'react'
import { api } from '../api/rest'
import { motorLabel, useBenchStore } from '../bench/benchStore'
import { formatDuration } from '../bench/useMotorLive'
import { useAppStore } from '../state/appStore'

export function BoardRunBanner() {
  const run = useAppStore((st) => st.status?.board_run ?? null)
  const setError = useAppStore((st) => st.setError)
  const setStatus = useAppStore((st) => st.setStatus)
  const motors = useBenchStore((st) => st.motors)
  const [busy, setBusy] = useState(false)
  if (!run || run.state === 'none') return null

  const alone = run.state === 'active' || run.state === 'grace'
  const out = run.motors.filter((m) => m.out)
  const headline =
    run.state === 'active'
      ? `The board is running the weight cycle by itself — up ${formatDuration(run.up_s)}, power-up no. ${run.starts}`
      : run.state === 'grace'
        ? 'The board has just powered up and starts its weight cycle in a few seconds'
        : run.state === 'ended'
          ? 'The board gave up on its weight cycle — it tries again at the next power-up'
          : 'A weight cycle is stored on the board — it starts by itself at the next power-up'

  const stop = async () => {
    const ask = alone
      ? 'Stop the board\'s own cycle and erase it? The motors let go and the weights sink to their rest; the bench then reconnects.'
      : 'Erase the cycle stored on the board? The motors are released while the bench reconnects.'
    if (!window.confirm(ask)) return
    setBusy(true)
    try {
      const r = await api.boardRunStop()
      setStatus(r.status)
      setError(null)
    } catch (error) {
      setError(String((error as Error).message ?? error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className={`panel board-run ${run.state === 'ended' ? 'err' : alone ? 'on' : ''}`}>
      <div className="panel-header">
        <h2>Running on the board</h2>
        <span className="panel-hint">{headline}</span>
        <div className="header-spacer" />
        <button className="btn btn-danger" disabled={busy} onClick={() => void stop()}>
          ■ {alone ? 'Stop and take over' : 'Erase the program'}
        </button>
      </div>
      {run.motors.length > 0 && (
        <table className="bench-table hang-table board-run-table">
          <thead>
            <tr>
              <th>motor</th>
              <th>now</th>
              <th>cycles</th>
              <th>faults</th>
              <th>last fault</th>
              <th>°C</th>
            </tr>
          </thead>
          <tbody>
            {run.motors.map((m) => (
              <tr key={m.id}>
                <td>{motorLabel(motors, m.id)}</td>
                <td className={m.out ? 'err' : ''}>{alone || run.state === 'ended' ? m.state : '—'}</td>
                <td>{m.cycles.toLocaleString()}</td>
                <td className={m.faults ? 'warn' : ''}>{m.faults}</td>
                <td>{m.last_fault || '—'}{m.hw_error ? ` (motor error 0x${m.hw_error.toString(16)})` : ''}</td>
                <td>{m.temp_c ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="panel-hint">
        {alone
          ? 'The laptop can be unplugged. The bench stays off the motor bus until you stop the cycle here.'
          : out.length > 0
            ? 'Five failed attempts in a row leave a motor out until the power is cycled.'
            : 'Cycles are saved on the board every 100; a firmware upload erases the program and its counters.'}
      </p>
    </section>
  )
}

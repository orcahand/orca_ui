// The run's per-cycle history, for the trend charts: fetched once per run
// (so a reload or a page opened mid-run sees every cycle so far), then
// appended from the operation snapshot's `history_last` in lockstep with the
// backend's row count. A jump of more than one row, or fewer rows than we
// hold (the backend averaged pairs), means a refetch.

import { api } from '../api/rest'
import type { LoadCycleRow, LoadExtra, OperationSnapshot } from '../api/types'

export type Column = keyof LoadCycleRow

export interface LoadTraces {
  runId: string | null
  rows: Record<Column, (number | null)[]>
  points: number
}

const COLUMNS: Column[] = [
  'cycle', 't_s', 'dut_peak_ma', 'dut_mean_ma', 'dut_rms_ma', 'load_mean_ma',
  'target_ma', 'effort_ma', 'target_err_ma', 'saturated_pct',
  'track_err_deg', 'end_err_deg', 'span_deg', 'shortfall_deg', 'hold_from_ma',
  'hold_to_ma', 'cycle_s', 'dut_temp_c', 'load_temp_c',
  't_dut_n', 't_load_n', 'friction_ab_n', 'friction_ba_n', 'eta_ab', 'eta_ba',
  'internal_ab_n', 'internal_ba_n', 'bowden_ab_n', 'bowden_ba_n',
]

function emptyRows(): Record<Column, (number | null)[]> {
  return Object.fromEntries(COLUMNS.map((c) => [c, []])) as unknown as Record<Column, (number | null)[]>
}

export const loadTraces: LoadTraces = { runId: null, rows: emptyRows(), points: 0 }

let fetching: string | null = null
const listeners = new Set<() => void>()

export function onLoadTracesChange(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

function notify() {
  listeners.forEach((cb) => cb())
}

async function refetch(runId: string) {
  if (fetching === runId) return
  fetching = runId
  try {
    const h = await api.loadHistory()
    if (h.run_id !== runId) return
    loadTraces.runId = runId
    loadTraces.rows = { ...emptyRows(), ...(h.rows as Record<Column, (number | null)[]>) }
    loadTraces.points = h.rows.cycle.length
    notify()
  } catch {
    /* next snapshot retries */
  } finally {
    fetching = null
  }
}

/** Feed every operation snapshot; keeps the traces current for the charts. */
export function trackLoadOperation(op: OperationSnapshot | null): void {
  if (!op || op.kind !== 'motor_load') return
  const extra = op.extra as LoadExtra | null
  if (!extra) return
  const points = extra.history_points
  if (loadTraces.runId !== op.run_id || points < loadTraces.points) {
    void refetch(op.run_id)
    return
  }
  if (points === loadTraces.points) return
  if (points > loadTraces.points + 1 || !extra.history_last) {
    void refetch(op.run_id)
    return
  }
  const row = extra.history_last
  for (const c of COLUMNS) loadTraces.rows[c].push(row[c] ?? null)
  loadTraces.points = points
  notify()
}

// The run of the card on the bench: which card that is (the one picked on the
// checklist, else the next one due, else whatever is running), what still
// keeps it from starting, and Start and Stop.

import { useMemo, useState } from 'react'
import { api } from '../api/rest'
import type { HangExtra } from '../api/types'
import { motorLabel, useBenchStore } from '../bench/benchStore'
import { DEFAULT_DUT_MODEL, DEFAULT_SUPPLY_V, ktAt, specOf } from '../load/motorSpecs'
import { useAppStore } from '../state/appStore'
import { isOperationActive, operationLabel, useOperationStore } from '../state/operationStore'
import { nextCell, useBendStore, type BendCell, type BendCellPick } from './bendStore'
import { cardLabel, cellKey, isStraight, type BendCampaign, type BendLane } from './bendTypes'

const G = 9.81
export const SPOOL_MM = 10.5
export const PAUSE_C = 62
export const RESUME_C = 56
export const LIMIT_C = 65
const ACCEL_DEG_S2 = 900
const HOLD_S = 1
const LOG_HZ = 10
// What an XC430's gearbox takes to turn: a weight that holds with less hangs on the gearbox alone.
const DRAG_MA = 25

export type UsedLane = BendLane & { motor_id: number }

export function useBendRun(connected: boolean, campaign: BendCampaign | null, cells: BendCell[]) {
  const pick = useBendStore((s) => s.pick)
  const setup = useBendStore((s) => s.setup)
  const motors = useBenchStore((s) => s.motors)
  const setups = useBenchStore((s) => s.setup)
  const control = useAppStore((s) => s.control)
  const setError = useAppStore((s) => s.setError)
  const operation = useOperationStore((s) => s.operation)
  const [busy, setBusy] = useState(false)

  const active = isOperationActive(operation)
  const ours = operation?.kind === 'motor_bend' ? operation : null
  const running = ours !== null && active
  const report = (ours ? (ours.extra ?? ours.result) : null) as HangExtra | null
  const live = campaign && report?.bend && report.bend.campaign === campaign.id ? report.bend : null

  const due = useMemo(() => nextCell(cells) ?? cells[0] ?? null, [cells])
  // A run in progress is the card on the bench, whatever is picked.
  const shown: BendCellPick | null =
    running && live && report
      ? { card: { radius_mm: live.radius_mm, angle_deg: live.angle_deg }, massKg: report.mass_kg }
      : (pick ?? (due ? { card: due.card, massKg: due.massKg } : null))
  const key = shown ? cellKey(shown.card, shown.massKg) : null
  const cell = cells.find((c) => c.key === key) ?? null

  // A lane can sit a run out, to repeat the other one alone.
  const wired = (campaign?.lanes ?? []).filter((l): l is UsedLane => l.motor_id !== null)
  // While a run is going, the lanes are the ones it was started with.
  const lanes = running && live ? wired.filter((l) => String(l.motor_id) in live.lanes) : wired.filter((l) => !setup.off.includes(l.key))
  const out = wired.filter((l) => !lanes.includes(l))
  const massOf = (lane: BendLane) => setup.masses[lane.key] ?? shown?.massKg ?? campaign?.plan.masses_kg[0] ?? 1
  const spec = specOf(DEFAULT_DUT_MODEL)
  const nmPerMa = spec ? ktAt(spec, DEFAULT_SUPPLY_V) / 1000 : null
  const ceiling = control?.max_current ?? null
  const held = control?.held_motors ?? []
  const heaviest = Math.max(0, ...lanes.map(massOf))
  const holdingMa = nmPerMa ? (heaviest * G * (SPOOL_MM / 1000)) / nmPerMa : null

  // A stroke needs a stretch at constant speed between its ramps, as the run checks.
  const speed = campaign?.plan.speed_deg_s ?? 180
  const minSpan = (speed * speed) / ACCEL_DEG_S2 + 0.25 * speed

  let blocked: string | null = null
  if (!connected) blocked = 'no motor bus'
  else if (active && !ours) blocked = `${operationLabel(operation!.kind)} is running`
  else if (!campaign || !shown) blocked = 'no campaign'
  else if (wired.length === 0) blocked = 'choose the motor of lane A and lane B (on the motor cards below)'
  else if (lanes.length === 0) blocked = 'every lane is left out — tick “in this run” on a motor card below'
  else if (nmPerMa === null) blocked = 'no datasheet for the motor'
  else if (ceiling !== null && holdingMa !== null && holdingMa > 0.8 * ceiling)
    blocked = `holding ${heaviest} kg takes ~${holdingMa.toFixed(0)} mA, over 80 % of the ${ceiling} mA ceiling — raise max current`
  else
    for (const lane of lanes) {
      const s = setups[lane.motor_id]
      const name = `${motorLabel(motors, lane.motor_id)} (lane ${lane.key})`
      if (!motors.some((m) => m.id === lane.motor_id)) blocked = `lane ${lane.key}: motor id ${lane.motor_id} is not on the bus`
      else if (!held.includes(lane.motor_id)) blocked = `press Hold on ${name}`
      else if (!s || s.a === null || s.b === null) blocked = `set the range on ${name}: jog the weight down, Set A — up, Set B`
      else if (Math.abs(s.b - s.a) < minSpan)
        blocked = `the range on ${name} is only ${Math.abs(s.b - s.a).toFixed(0)}° — at ${speed}°/s a stroke needs ${Math.ceil(minSpan)}°: lift higher before Set B, or slow down`
      if (blocked) break
    }

  // A weight the gearbox carries by itself leaves no hold current to read.
  const light = nmPerMa === null ? [] : lanes.filter((l) => (massOf(l) * G * (SPOOL_MM / 1000)) / nmPerMa < DRAG_MA)
  const warning =
    light.length === 0 || nmPerMa === null
      ? null
      : `${light.map((l) => `${massOf(l)} kg on lane ${l.key}`).join(' and ')} is too light to read — holding it takes about ${((massOf(light[0]) * G * (SPOOL_MM / 1000)) / nmPerMa).toFixed(0)} mA, less than the motor's own drag (~${DRAG_MA} mA), so this run gives no friction number. Use ${((DRAG_MA * nmPerMa) / (G * (SPOOL_MM / 1000))).toFixed(1)} kg or more.`

  const call = async (action: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await action()
      setError(null)
    } catch (error) {
      setError(String((error as Error).message ?? error))
    } finally {
      setBusy(false)
    }
  }

  const straight = shown ? isStraight(shown.card) : true
  const only = out.length && lanes.length ? `lane ${lanes.map((l) => l.key).join(' and ')} only` : ''
  const title = !shown ? '' : `${straight ? 'straight run' : `card ${cardLabel(shown.card)}`}${only ? ` · ${only}` : ''}`

  const start = () => {
    if (blocked || !campaign || !shown || nmPerMa === null) return
    const { plan } = campaign
    const weights = lanes.map((l) => `lane ${l.key} ${massOf(l)} kg`).join(', ')
    const what = straight ? 'the straight run (no card, far deck at 0°)' : `card ${cardLabel(shown.card)}`
    const left = out.length ? ` Lane ${out.map((l) => l.key).join(' and ')} is left out of this run.` : ''
    const check = warning ? `${left}\n\n${warning}\nStart anyway?` : `${left} Check ${lanes.length > 1 ? 'both weights hang free and there is a pad under each' : 'the weight hangs free and there is a pad under it'}.`
    if (!window.confirm(`Start ${what}: ${weights}, ${plan.cycles} cycles at ${plan.speed_deg_s}°/s?${check}`)) return
    return call(() =>
      api.operationStart('motor_bend', {
        motors: lanes.map((l) => ({ id: l.motor_id, bottom_deg: setups[l.motor_id]!.a, top_deg: setups[l.motor_id]!.b, mass_kg: massOf(l) })),
        mass_kg: shown.massKg,
        spool_radius_mm: SPOOL_MM,
        nm_per_ma: nmPerMa,
        speed_deg_s: plan.speed_deg_s,
        accel_deg_s2: ACCEL_DEG_S2,
        hold_s: HOLD_S,
        cycles: plan.cycles,
        warmup_cycles: plan.warmup_cycles,
        pause_c: PAUSE_C,
        resume_c: RESUME_C,
        temp_limit_c: LIMIT_C,
        log_hz: LOG_HZ,
        bend: {
          campaign: campaign.id,
          radius_mm: shown.card.radius_mm,
          angle_deg: shown.card.angle_deg,
          direction: straight ? null : setup.direction,
          tube_length_mm: setup.lengths,
          notes: setup.notes,
        },
      }),
    )
  }
  const stop = () => call(() => api.operationStop())

  return { ours, running, report, live, shown, cell, key, lanes, massOf, nmPerMa, ceiling, blocked, warning, busy, straight, title, call, start, stop }
}

export type BendRunState = ReturnType<typeof useBendRun>

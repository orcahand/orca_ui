// Load mode state that is the operator's: which motor is under test and
// which one loads it, how their shafts are coupled, the load and the limits.
// Kept by the backend beside the bench config (GET/PUT /api/load/setup), so
// it follows the bench, not the browser. The DUT's range and cycle settings
// are the Cycle mode's per-motor setup (bench store), captured on its card.

import { create } from 'zustand'
import { api } from '../api/rest'
import type { LoadControl, LoadDirection, LoadKind, LoadSetupStored, LoadWaveform, NoLoadReport } from '../api/types'
import type { BenchMotor, MotorSetup } from '../bench/benchStore'
import {
  DEFAULT_DUT_MODEL,
  DEFAULT_LOAD_MODEL,
  DEFAULT_SUPPLY_V,
  ktAt,
  specOf,
} from './motorSpecs'

export interface LoadSettings {
  // closed: loadMa / offsetMa / amplitudeMa are the DUT's target current
  // (its torque); open: the load's own Goal Current.
  control: LoadControl
  // How targets are typed and torques shown; always stored in mA. N is the
  // tendon tension: torque over the spool radius.
  targetUnit: TargetUnit
  sweep: boolean
  sweepFromMa: number
  sweepToMa: number
  sweepSteps: number
  sweepCycles: number
  kp: number
  ki: number
  loadKind: LoadKind
  direction: LoadDirection
  waveform: LoadWaveform
  loadMa: number
  amplitudeMa: number
  offsetMa: number
  dutTempLimitC: number
  loadTempLimitC: number
  stallTolDeg: number
  stallLegs: number
  trackErrDeg: number // 0 = off
  driftPct: number // 0 = off
  slipDeg: number
  logCsv: boolean
  logHz: number
  logPartMb: number
  slack: boolean
  // Datasheet models and supply voltage the torque charts convert with.
  dutModel: string
  loadModel: string
  supplyV: number
  // Tendon bench: spool radii, and the loop's pretension (0: not known).
  dutSpoolMm: number
  loadSpoolMm: number
  pretensionN: number
  // Friction a pull-along run measured, per leg: what moving the tendon
  // costs before any load is added.
  frictionBaseline: FrictionBaseline | null
  // Saved no-load runs by datasheet model: what a motor and its gearbox take
  // to turn, subtracted from the load test's friction.
  internalDrag: Record<string, InternalDrag>
  // No-load run: the motor spun free, its model (for Kt), the speeds (°/s)
  // and strokes per speed.
  noLoadMotor: number | null
  noLoadModel: string
  noLoadSpeeds: number[]
  noLoadStrokes: number
  noLoadAccel: number
  // The last finished no-load run, kept so a restart still shows it.
  noLoadLast: SavedNoLoad | null
}

export type SavedNoLoad = Omit<NoLoadReport, 'live'> & { runId: string; model: string; at: string }

export interface FrictionBaseline {
  abN: number | null
  baN: number | null
  cycles: number
  at: string
}

export interface DragLine {
  coulomb: number // mN·m
  viscous: number // mN·m per °/s
}

export interface InternalDrag {
  // Per direction of the shaft: up is toward higher degrees.
  up: DragLine
  down: DragLine
  motorId: number
  speeds: number[]
  at: string
}

export type TargetUnit = 'n' | 'nm' | 'ma'
export type Side = 'dut' | 'load'

export interface LoadRoles {
  dut: number | null
  load: number | null
}

export interface LoadCoupling {
  // +1: the load shaft turns the way the DUT's does; null: not checked yet.
  sense: 1 | -1 | null
  // Load shaft degrees per DUT shaft degree.
  ratio: number
  checkedAt: string | null
}

export const DEFAULT_SETTINGS: LoadSettings = {
  control: 'closed',
  targetUnit: 'n',
  sweep: false,
  sweepFromMa: 50,
  sweepToMa: 250,
  sweepSteps: 5,
  sweepCycles: 50,
  kp: 0.05,
  ki: 1.5,
  loadKind: 'constant',
  direction: 'oppose',
  waveform: 'sine',
  loadMa: 50,
  amplitudeMa: 50,
  offsetMa: 0,
  dutTempLimitC: 65,
  loadTempLimitC: 65,
  stallTolDeg: 5,
  stallLegs: 3,
  trackErrDeg: 0,
  driftPct: 50,
  slipDeg: 30,
  logCsv: true,
  logHz: 5,
  logPartMb: 50,
  slack: true,
  dutModel: DEFAULT_DUT_MODEL,
  loadModel: DEFAULT_LOAD_MODEL,
  supplyV: DEFAULT_SUPPLY_V,
  dutSpoolMm: 10,
  loadSpoolMm: 10,
  pretensionN: 0,
  frictionBaseline: null,
  internalDrag: {},
  noLoadMotor: null,
  noLoadModel: DEFAULT_DUT_MODEL,
  noLoadSpeeds: [30, 60, 120, 240],
  noLoadStrokes: 6,
  noLoadAccel: 1500,
  noLoadLast: null,
}

/** Stored settings over the defaults: keys no longer known are dropped and a
 *  model the spec table no longer lists falls back to the default. */
function storedSettings(raw: Record<string, unknown> | null): LoadSettings {
  const known = Object.fromEntries(Object.entries(raw ?? {}).filter(([k]) => k in DEFAULT_SETTINGS))
  const out = { ...DEFAULT_SETTINGS, ...(known as Partial<LoadSettings>) }
  if (!specOf(out.dutModel)) out.dutModel = DEFAULT_DUT_MODEL
  if (!specOf(out.loadModel)) out.loadModel = DEFAULT_LOAD_MODEL
  if (!specOf(out.noLoadModel)) out.noLoadModel = DEFAULT_DUT_MODEL
  return out
}

const DEFAULT_COUPLING: LoadCoupling = { sense: null, ratio: 1, checkedAt: null }

let saveTimer: number | null = null
let saveBody: Partial<LoadSetupStored> = {}
// Nothing is written before the stored setup is read: a write of the
// defaults would replace it. Settings changed before then are kept here.
let loaded = false
let early: Partial<LoadSettings> = {}

// Writes are coalesced: a slider drag is one PUT, not fifty.
function save(patch: Partial<LoadSetupStored>): void {
  if (!loaded) return
  saveBody = { ...saveBody, ...patch }
  if (saveTimer !== null) window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => void flush(), 300)
}

/** Sends a coalesced write now, so a read that follows sees it. */
async function flush(): Promise<void> {
  if (saveTimer !== null) window.clearTimeout(saveTimer)
  saveTimer = null
  const body = saveBody
  saveBody = {}
  if (Object.keys(body).length > 0) await api.saveLoadSetup(body).catch(() => undefined)
}

interface LoadState {
  model: string | null
  settings: LoadSettings
  roles: LoadRoles
  coupling: LoadCoupling
  slackConfigured: boolean
  checking: boolean
  checkMessage: string | null

  adopt(model: string, motors: BenchMotor[]): Promise<void>
  patchSettings(patch: Partial<LoadSettings>): void
  setRoles(roles: LoadRoles): void
  // Picking the other role's motor swaps the two.
  pickRole(which: keyof LoadRoles, id: number | null): void
  setCoupling(patch: Partial<LoadCoupling>): void
  setChecking(checking: boolean, message?: string | null): void
}

export const useLoadStore = create<LoadState>((set, get) => ({
  model: null,
  settings: DEFAULT_SETTINGS,
  roles: { dut: null, load: null },
  coupling: DEFAULT_COUPLING,
  slackConfigured: false,
  checking: false,
  checkMessage: null,

  adopt: async (model, motors) => {
    set({ model })
    await flush()
    const had = loaded
    loaded = false
    let stored: LoadSetupStored
    try {
      stored = await api.loadSetup()
    } catch {
      // Backend gone: keep what we have; never read, nothing may be written.
      loaded = had
      if (had && Object.keys(early).length > 0) save({ settings: get().settings as unknown as Record<string, unknown> })
      if (had) early = {}
      return
    }
    const ids = new Set(motors.map((m) => m.id))
    const keep = (v: unknown) => (typeof v === 'number' && ids.has(v) ? v : null)
    const storedRoles = (stored.roles ?? {}) as Partial<LoadRoles>
    let roles: LoadRoles = { dut: keep(storedRoles.dut), load: keep(storedRoles.load) }
    // A bench never set up with exactly two motors: the lower number is the
    // one under test. Swap on the page if the bench is the other way round.
    if (roles.dut === null && roles.load === null && motors.length === 2) {
      roles = { dut: motors[0].id, load: motors[1].id }
    }
    const coupling = { ...DEFAULT_COUPLING, ...((stored.coupling ?? {}) as Partial<LoadCoupling>) }
    set({
      settings: storedSettings({ ...(stored.settings ?? {}), ...early }),
      roles,
      coupling,
      slackConfigured: stored.slack === true,
    })
    loaded = true
    if (Object.keys(early).length > 0) save({ settings: get().settings as unknown as Record<string, unknown> })
    early = {}
  },

  patchSettings: (patch) => {
    const next = { ...get().settings, ...patch }
    set({ settings: next })
    if (!loaded) early = { ...early, ...patch }
    save({ settings: next as unknown as Record<string, unknown> })
  },

  setRoles: (roles) => {
    const { coupling } = get()
    // A coupling check belongs to the two motors it was run on.
    const reset = { ...coupling, sense: null, checkedAt: null }
    set({ roles, coupling: reset, checkMessage: null })
    save({
      roles: roles as unknown as Record<string, unknown>,
      coupling: reset as unknown as Record<string, unknown>,
    })
  },

  pickRole: (which, id) => {
    const { roles, setRoles } = get()
    const other = which === 'dut' ? roles.load : roles.dut
    if (id !== null && id === other) setRoles({ dut: roles.load, load: roles.dut })
    else setRoles({ ...roles, [which]: id })
  },

  setCoupling: (patch) => {
    const next = { ...get().coupling, ...patch }
    set({ coupling: next })
    save({ coupling: next as unknown as Record<string, unknown> })
  },

  setChecking: (checking, message) =>
    set(message === undefined ? { checking } : { checking, checkMessage: message }),
}))

export interface LoadRunParams {
  dut: {
    id: number
    from_deg: number
    to_deg: number
    speed_deg_s: number
    hold_s: number
    cycles: number
    loop: boolean
    mode: string
    accel_deg_s2: number
    start_at: 'from' | 'to'
  }
  load_id: number
  sense: 1 | -1
  ratio: number
  control: LoadControl
  sweep: { from_ma: number; to_ma: number; steps: number; cycles: number } | null
  kp: number
  ki: number
  ff_gain: number
  load_kind: LoadKind
  direction: LoadDirection
  waveform: LoadWaveform
  load_ma: number
  amplitude_ma: number
  offset_ma: number
  dut_temp_limit_c: number
  load_temp_limit_c: number
  stall_tol_deg: number
  stall_legs: number
  track_err_deg: number
  drift_pct: number
  slip_deg: number
  log: boolean
  log_hz: number
  log_part_mb: number
  slack: boolean
  tendon: {
    dut_spool_mm: number
    load_spool_mm: number
    dut_nm_per_ma: number
    load_nm_per_ma: number
    pretension_n: number
    internal: Record<Side, { up: [number, number]; down: [number, number] } | null>
  } | null
}

export function runParams(
  roles: { dut: number; load: number },
  coupling: LoadCoupling & { sense: 1 | -1 },
  setup: MotorSetup & { a: number; b: number },
  s: LoadSettings,
  slackConfigured: boolean,
): LoadRunParams {
  return {
    dut: {
      id: roles.dut,
      from_deg: setup.a,
      to_deg: setup.b,
      speed_deg_s: setup.speedDegS,
      hold_s: setup.holdS,
      cycles: setup.cycles,
      loop: setup.loop,
      mode: setup.mode,
      accel_deg_s2: setup.accelDegS2,
      start_at: setup.startAt === 'b' ? 'to' : 'from',
    },
    load_id: roles.load,
    sense: coupling.sense,
    ratio: coupling.ratio,
    control: s.control,
    sweep: sweepOn(s)
      ? { from_ma: s.sweepFromMa, to_ma: s.sweepToMa, steps: s.sweepSteps, cycles: s.sweepCycles }
      : null,
    kp: s.kp,
    ki: s.ki,
    ff_gain: ffGain(s, coupling.ratio),
    load_kind: s.loadKind,
    direction: s.direction,
    waveform: s.waveform,
    load_ma: s.loadMa,
    amplitude_ma: s.amplitudeMa,
    offset_ma: s.offsetMa,
    dut_temp_limit_c: s.dutTempLimitC,
    load_temp_limit_c: s.loadTempLimitC,
    stall_tol_deg: s.stallTolDeg,
    stall_legs: s.stallLegs,
    track_err_deg: s.trackErrDeg,
    drift_pct: s.driftPct,
    slip_deg: s.slipDeg,
    log: s.logCsv,
    log_hz: s.logHz,
    log_part_mb: s.logPartMb,
    slack: s.slack && slackConfigured,
    tendon: tendonParams(s),
  }
}

function tendonParams(s: LoadSettings): LoadRunParams['tendon'] {
  const dut = nmPerMa(s, 'dut')
  const load = nmPerMa(s, 'load')
  if (dut === null || load === null) return null
  return {
    dut_spool_mm: s.dutSpoolMm,
    load_spool_mm: s.loadSpoolMm,
    dut_nm_per_ma: dut,
    load_nm_per_ma: load,
    pretension_n: s.pretensionN,
    internal: { dut: dragParam(internalOf(s, 'dut')), load: dragParam(internalOf(s, 'load')) },
  }
}

/** The saved no-load drag of a side's model, or null when none was run. */
export function internalOf(s: LoadSettings, side: Side): InternalDrag | null {
  return s.internalDrag[side === 'dut' ? s.dutModel : s.loadModel] ?? null
}

function dragParam(d: InternalDrag | null): { up: [number, number]; down: [number, number] } | null {
  if (!d) return null
  const line = (l: DragLine): [number, number] => [l.coulomb / 1000, l.viscous / 1000]
  return { up: line(d.up), down: line(d.down) }
}

/** N·m per mA of a motor's current, from its datasheet Kt. */
export function nmPerMa(s: LoadSettings, side: Side): number | null {
  const spec = specOf(side === 'dut' ? s.dutModel : s.loadModel)
  return spec ? ktAt(spec, s.supplyV) / 1000 : null
}

/** Tendon tension per mA of a motor's current: its torque over its spool radius. */
export function newtonsPerMa(s: LoadSettings, side: Side): number | null {
  const nm = nmPerMa(s, side)
  const mm = side === 'dut' ? s.dutSpoolMm : s.loadSpoolMm
  return nm === null || mm <= 0 ? null : (nm * 1000) / mm
}

/** How torques on a motor's shaft are shown: N on its tendon, or N·m. */
export function forceUnit(s: LoadSettings, side: Side): { unit: string; perNm: number; digits: number } {
  const mm = side === 'dut' ? s.dutSpoolMm : s.loadSpoolMm
  return s.targetUnit === 'n' && mm > 0 ? { unit: 'N', perNm: 1000 / mm, digits: 1 } : { unit: 'N·m', perNm: 1, digits: 3 }
}

export const UNITS: Record<TargetUnit, { label: string; step: number; digits: number }> = {
  n: { label: 'N', step: 0.5, digits: 1 },
  nm: { label: 'N·m', step: 0.01, digits: 3 },
  ma: { label: 'mA', step: 5, digits: 0 },
}

/** Per mA of a side's current, in a unit; null when its model is unknown. */
export function perMa(s: LoadSettings, side: Side, unit: TargetUnit): number | null {
  if (unit === 'ma') return 1
  return unit === 'n' ? newtonsPerMa(s, side) : nmPerMa(s, side)
}

/** The side whose value the operator sets: the DUT's (closed) or the load's (open). */
export function setSide(s: LoadSettings): Side {
  return s.control === 'open' ? 'load' : 'dut'
}

/** A current of the set side, written in the operator's unit. */
export function formatAmount(s: LoadSettings, ma: number, signed = false): string {
  const side = setSide(s)
  const factor = perMa(s, side, s.targetUnit)
  const unit = factor === null ? 'ma' : s.targetUnit
  const v = ma * (factor ?? 1)
  const text = v.toFixed(UNITS[unit].digits)
  return `${signed && v > 0 ? '+' : ''}${text} ${UNITS[unit].label}`
}

export type LoadShape = 'constant' | 'profile' | 'sweep'

export function shapeOf(s: LoadSettings): LoadShape {
  return sweepOn(s) ? 'sweep' : s.loadKind
}

export function shapePatch(shape: LoadShape): Partial<LoadSettings> {
  if (shape === 'sweep') return { loadKind: 'constant', sweep: true }
  return { loadKind: shape, sweep: false }
}

/** The tension the set load peaks at, on the side it is set for. */
export function peakTensionN(s: LoadSettings): number | null {
  if (s.control === 'drag') return null
  const perMa = newtonsPerMa(s, setSide(s))
  return perMa === null ? null : peakMa(s) * perMa
}

export function sweepOn(s: LoadSettings): boolean {
  return s.control === 'closed' && s.loadKind === 'constant' && s.sweep
}

/** The DUT's torque per amp at the bench's supply (N·m/A), or null. */
export function ktDut(s: LoadSettings): number | null {
  const spec = specOf(s.dutModel)
  return spec ? ktAt(spec, s.supplyV) : null
}

/** Load current per DUT current that balances the torques (feedforward). */
export function ffGain(s: LoadSettings, ratio: number): number {
  const dut = specOf(s.dutModel)
  const load = specOf(s.loadModel)
  if (!dut || !load || ratio <= 0) return 0.84
  return Math.min(5, ktAt(dut, s.supplyV) / (ktAt(load, s.supplyV) * ratio))
}

/** What the ceiling has to allow. */
export function peakMa(s: LoadSettings): number {
  if (s.control === 'drag') return 0
  if (sweepOn(s)) return Math.max(Math.abs(s.sweepFromMa), Math.abs(s.sweepToMa))
  return s.loadKind === 'constant' ? Math.abs(s.loadMa) : Math.abs(s.offsetMa) + s.amplitudeMa
}

/** Closed control: the DUT's target effort at phase p (positive pushes
 *  against the load). Mirrors the backend's shape, without a sweep. */
export function targetAt(s: LoadSettings, p: number): number {
  if (s.loadKind === 'constant') return s.loadMa
  if (s.waveform === 'sine') return s.offsetMa + s.amplitudeMa * Math.sin(2 * Math.PI * p)
  if (s.waveform === 'square') return s.offsetMa + (p < 0.5 ? s.amplitudeMa : -s.amplitudeMa)
  return s.offsetMa + s.amplitudeMa * (p < 0.5 ? 2 * p : 2 * (1 - p))
}

/** Load the DUT feels at cycle phase p (A→B is 0..0.5, B→A 0.5..1):
 *  positive brakes its motion, negative helps it. Mirrors the backend. */
export function feltAt(s: LoadSettings, p: number): number {
  let value: number
  if (s.loadKind === 'constant') value = s.loadMa
  else if (s.waveform === 'sine') value = s.offsetMa + s.amplitudeMa * Math.sin(2 * Math.PI * p)
  else if (s.waveform === 'square') value = s.offsetMa + (p < 0.5 ? s.amplitudeMa : -s.amplitudeMa)
  else value = s.offsetMa + s.amplitudeMa * (p < 0.5 ? 2 * p : 2 * (1 - p))
  // The backend's value resists A→B; "oppose" flips it on the return so it
  // brakes both ways. On the return leg braking means resisting B→A.
  const resistsAtoB = s.direction === 'oppose' && p >= 0.5 ? -value : value
  return p < 0.5 ? resistsAtoB : -resistsAtoB
}

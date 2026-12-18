// The backend contract. Mirrors orca_ui/api/schemas.py + the topic payloads
// assembled in orca_ui/hand/service.py and orca_ui/hand/telemetry.py.

export type Finger = 'thumb' | 'index' | 'middle' | 'ring' | 'pinky'
export const FINGERS: Finger[] = ['thumb', 'index', 'middle', 'ring', 'pinky']

export type Vec3 = [number, number, number]

export type HandState =
  | 'disconnected'
  | 'detecting'
  | 'connecting'
  | 'connected'
  | 'degraded'
  | 'reconnecting'
  | 'maintenance'

export interface Capabilities {
  motors: boolean
  tactile: boolean
  encoders: boolean
  feedback_loop: boolean
  declared: Record<string, boolean>
  degraded: boolean
}

// The program the board runs by itself, as the backend last read it.
export interface BoardRunMotor {
  id: number
  state: string
  out: boolean
  cycles: number
  faults: number
  temp_c: number | null
  last_fault: string
  hw_error: number
}

export interface BoardRun {
  port: string
  fw: number
  // False on firmware that cannot run alone.
  capable: boolean
  // none: nothing stored. armed: stored, starts at the next power-up.
  // grace/active: the board owns the motor bus. ended: it gave up.
  state: 'none' | 'armed' | 'grace' | 'active' | 'ended'
  yielded: boolean
  run_id: number
  starts: number
  up_s: number
  motors: BoardRunMotor[]
}

export interface StatusSnapshot {
  state: HandState
  // True from the moment maintenance hands the bus back until a session is
  // live again. The reconnect that follows is routine, so the views stay up
  // rather than dropping to the boot screen — a normal exit from calibration
  // should not look like an unstable hand.
  leaving_maintenance?: boolean
  capabilities: Capabilities | null
  torque_enabled: boolean
  message: string
  ports: Record<string, string | null>
  since: number
  // Hand config currently in force. Not fixed for the session: unless a model
  // was pinned on the command line, the backend re-derives it from whatever
  // is plugged in, so a swapped hand shows up as a change here.
  model: string
  side: string
  // False while the model is still detection's to revise, true once the
  // command line or the picker named one.
  model_pinned: boolean
  // True while someone has taken the hardware back: the connect ladder is
  // suspended, so `disconnected` is a resting state rather than a search.
  released: boolean
  // Device path of the board this console is pinned to, or null for "first
  // board to answer". Pinned means the backend never opens another board's
  // ports — the way two consoles on one machine each keep to their own hand.
  board_pinned: string | null
  // Hardware version in force (200 = v2.0, 210 = v2.1; null = unknown), the one
  // chosen in the console for this session only (null = none), and what the
  // board reports (null with no board). Only v2.1 gets guided tensioning and
  // travel-checked calibration.
  hardware_version?: number | null
  hardware_version_override?: number | null
  board_hardware_version?: number | null
  // Device classes the config declares that this session did not get, and
  // whether the backend is still probing for them. It gives up after a few
  // attempts, so the UI offers an explicit rescan rather than implying it is
  // still looking.
  missing?: string[]
  // Of those, the ones whose port answered while the device did not, so a
  // rescan re-attempts the connection rather than looking for a port.
  refused?: string[]
  rescanning?: boolean
  // Bare motor mode: loose motors brought up from a bus scan, with no hand
  // behind them. Joints are one-to-one stand-ins for motors, so anything that
  // poses a hand or commands a joint is hidden.
  bare?: boolean
  // Null when no board answered the question.
  board_run: BoardRun | null
}

export interface ModelEntry {
  name: string
  version: string // '' for a model outside orca_core's bundle
  side: 'left' | 'right'
  tactile: boolean
  encoders: boolean
  config_path: string
  // False for a --config path: shown as current, but it has no model name to
  // be selected back by.
  selectable: boolean
}

export interface ModelsInfo {
  models: ModelEntry[]
  selected: string
  pinned: boolean
  // Detection needs a bus to ask — mock mode has none.
  auto_available: boolean
  config_path: string
}

// One selectable board from GET /api/boards: an ORCA controller board (both
// CDCs grouped by the identity they report) or a legacy motor adapter.
export interface BoardEntry {
  device: string // the pin key: motor CDC, or the adapter path
  kind: 'oh_board' | 'motor_adapter'
  side: 'left' | 'right' | null
  hand_id: string | null
  serial: string | null // null until the hand is provisioned
  board_id: string | null
  // Model the board's provisioned config declares; null when it doesn't.
  model_name: string | null
  ports: string[]
  // Held open by some *other* process (e.g. a second console) — silent under
  // probing, so side/identity are unknown.
  busy: boolean
  // Held by this console's own live session.
  held_by_console: boolean
}

export interface BoardsInfo {
  boards: BoardEntry[]
  // Pinned device path, or null = first board to answer.
  selected: string | null
  // False in mock mode: no serial ports to scan or pin.
  available: boolean
}

export interface JointInfo {
  /** Direction the running joint_to_motor_map assigns to this joint. */
  inverted?: boolean
  id: string
  // Motor driving this joint, or null when the config maps none.
  motor_id: number | null
  rom: [number, number] // degrees
  neutral: number
  // false: the motor's model has no current register, so no ceiling applies to it.
  current_limited?: boolean
  encoder_backed: boolean
  // null: unknown (no session yet) or not an encoder joint. false: the joint
  // has an encoder but no calibration anchor — raw counts can't be decoded.
  encoder_calibrated: boolean | null
  // true: the feedback loop closes on this joint. false: the loop skipped it
  // at connect (incomplete motor/encoder calibration) — it runs open-loop
  // until recalibrated. null: no loop at this tier, or the joint has no
  // encoder to close on.
  loop_controlled: boolean | null
}

export interface CalibrationInfo {
  // Motor limits + ratios recorded. null when no motor session.
  motors: boolean | null
  // Motors calibrated AND every encoder-backed joint anchored.
  joint_feedback: boolean | null
  // Encoder-backed joints with no anchor — they run open-loop.
  missing_anchors: string[]
  // Set when recalibrating would capture the missing anchors.
  hint: string | null
}

// Who owns the joint-target channel. TELEOP is reserved for orca_teleop.
export type ControlSource = 'manual' | 'operation' | 'teleop'

export interface JointGains {
  kp: number
  ki: number
  correction_max_deg: number
}

export interface ControlState {
  torque_enabled: boolean
  max_current: number
  // Fault-recovery thresholds, per motor. The thermal one is null when
  // unlimited, which is the default.
  fault_budgets?: FaultBudgets
  // The one gain set every loop joint shares, or null when they differ.
  gains: JointGains | null
  // Live gains per loop-controlled joint, read back from the controller.
  joint_gains: Record<string, JointGains>
  // What connect() installed from config.yaml — what Reset returns to.
  config_gains: Record<string, JointGains>
  tactile_mode: TactileMode
  control_source: ControlSource
  // Human-readable owner label, e.g. "manual", "replay", or the op kind.
  control_owner: string
  // Raw motor-space control armed: loop writes paused, joint targets 409.
  direct_motor_mode: boolean
  // Motor ids with torque on: every motor after Enable Torque, the ones held
  // one by one on the bench otherwise. torque_enabled is "any of these".
  held_motors?: number[]
  // Which stream the 3D model follows. "auto" tracks the torque state:
  // motor estimate while limp (polled), commanded targets once torqued (no
  // polling, so reads stop competing with commands for the bus).
  pose_source: PoseSource
  // What "auto" resolved to right now; equals pose_source when pinned.
  effective_pose_source: 'estimate' | 'target'
  // Motors an operation could not confirm off; `confirmed` once a later
  // connection switched them all off.
  motors_holding?: MotorsHolding | null
}

export interface MotorsHolding {
  // The hand that raised the warning; only a connection to it can confirm the motors off.
  hand_id: string | null
  motors: number[]
  joints: (string | null)[]
  confirmed: boolean
}

// Control-table facts for a model a bench knows how to drive. `source` says
// where the numbers came from, because a wrong one writes to a register the
// motor may not have.
export interface MotorModelInfo {
  key: string
  label: string
  family: string
  model_numbers: number[]
  has_current_control: boolean
  current_scale_ma: number | null
  max_current_ma: number | null
  source: string
  verifiable: boolean
}

export interface DirectMotorInfo {
  id: number
  joint: string
  position: number // radians
  // Present draw and case temperature where the family reports them. On a
  // bench these are how a stall reads: the target is missed either way, and
  // only the current says whether the motor is still pushing.
  // What the operator declared is plugged in here, and whether the servo's
  // own reported model number agrees with it.
  nickname?: string
  model?: MotorModelInfo
  reported_model_number?: number | null
  identified?: MotorModelInfo | null
  mismatch?: boolean
  // The travel an operator found by hand, in radians, once recorded.
  range_rad?: [number, number] | null
  // Points recorded by hand. One is a place to hold, two or more is a cycle.
  points?: number[] | null
  playing?: boolean
  current_ma?: number | null
  temp_c?: number | null
  hw_error: number | null
  hw_error_flags: string[] | null
}

export interface DirectMotorSnapshot {
  direct_mode: boolean
  // null in bare motor mode: the cap exists so a slider cannot yank a tendon,
  // and a loose motor on a bench has none.
  max_step_rad: number | null
  // The travel this motor family can reach, in radians. null for a family with
  // no single-turn limit.
  span_rad?: [number, number] | null
  motors: DirectMotorInfo[]
}

// Which orca_core the backend imported. `development` is true for a local
// checkout or a git branch — i.e. not a released build.
export interface CoreSourceInfo {
  version: string
  kind: 'released' | 'local' | 'git' | 'unknown'
  branch: string | null
  dirty: boolean
  development: boolean
  summary: string
}

// The connected hand's own folder in orca_core's hand store.
export interface HandStoreInfo {
  // Serial, else board ID; `noboard-<model>` for a hand that reports neither.
  id: string
  // The hand's own folder; null when no hand is connected.
  folder: string | null
  nickname: string | null
  calibration: {
    calibrated_at: string | null
    sequence: number | null
    // The file the calibration in force was read from.
    path: string | null
    previous_available: boolean
    previous_at: string | null
  }
  joint_ranges: {
    source: 'model' | 'measured'
    measured_at: string | null
    // Where ranges measured on this hand are read from.
    path: string | null
  }
  // Set when the board holds a newer calibration than this computer.
  board_calibration_newer: {
    board: { sequence: number | null; calibrated_at: string | null }
    computer: { sequence: number | null; calibrated_at: string | null }
  } | null
  // Files from before the hand store, found and not used; empty once dismissed.
  legacy_files: string[]
}

export interface HandInfo {
  model_name: string
  side: 'left' | 'right'
  hand?: HandStoreInfo | null
  // The model has a tactile skin (drawn black), connected or not.
  tactile_skin?: boolean
  mock: boolean
  // Launched with --bench: the config is a few loose motors, not a hand.
  bench?: boolean
  joints: JointInfo[]
  neutral_customized?: boolean
  calibration: CalibrationInfo
  control: ControlState
  core?: CoreSourceInfo
  // False on a motor family with no reboot instruction; the reboot control hides.
  reboot_supported?: boolean
  finger_to_sensor_id?: Record<Finger, number>
  tactile?: { active_sensors: Finger[]; num_taxels: Record<Finger, number> }
  // Motors that did not answer when the bus was opened, and their joints.
  absent_motors?: number[]
  absent_joints?: string[]
  // False when the installed orca_core predates guided tensioning.
  guided_tension?: boolean
  last_tension?: LastTension | null
  // Unfinished guided tensioning saved for this hand: the best fraction per joint.
  tension_progress?: TensionProgress | null
  // Fingertip model per slot and slots holding another finger's model; absent
  // when the connector-board firmware doesn't report fingertip identities.
  fingertips?: FingertipIdentities
  // Guided tensioning currents (mA) for this hand's motor family.
  guided_tension_defaults?: {
    motor_type: string | null
    hold_ap: number
    hold_mcp: number
    hold_pip: number
  }
  // The named travel baseline guided tensioning scores against; null = the
  // shared v2.1 block.
  travel_baseline?: TravelBaselineSummary | null
  // This hand's newest slack test; `block` is why calibration is refused, or null.
  slack_test?: SlackTestSummary | null
  // The motor family's slack test current and the choices around it (mA); null while it is unknown.
  slack_current?: { default_ma: number; choices_ma: number[] } | null
  // Which tension sweep is the reference and this hand's newest one, by name.
  tension_sweep?: {
    reference: string | null
    latest: string | null
    latest_at: string | null
    // The newest sweep scored against the reference, per joint.
    verdict?: SweepVerdict['joints'] | null
  } | null
}

// ----- slack test -----------------------------------------------------------

// pass: at most half a turn of free rotation with the joint held; fail: more;
// skipped: the operator skipped the joint.
export type SlackStatus = 'pass' | 'fail' | 'skipped'

export interface SlackJoint {
  motor: number | null
  plus_deg: number | null
  minus_deg: number | null
  plus_sense?: 'flex' | 'extend' | string
  minus_sense?: 'flex' | 'extend' | string
  total_deg?: number | null
  status: SlackStatus | null
  // Ratchet clicks that take up this slack, rounded down; null while the
  // degrees per click are unknown.
  clicks?: number | null
  // The reference hand's slack on this joint, motor degrees.
  ref_deg?: number | null
}

export interface SlackTestExtra {
  // hold: waiting for the operator to hold `joint`; testing: winding it;
  // review: every joint tested, waiting for Finish (or Back to the last joint).
  step: 'starting' | 'hold' | 'testing' | 'review' | 'done'
  joint: string | null
  // Which way the joint's motor is winding right now; null between phases.
  direction: 1 | -1 | null
  joints: string[]
  // Degrees the joint's motor has turned so far in the running phase.
  live: number | null
  results: Record<string, SlackJoint>
  blocked: boolean
  // The hold prompt offers Back: discard the previous joint's result and test it again.
  can_back?: boolean
  settings?: Record<string, number>
  saved?: string | null
  deg_per_click?: number | null
}

export interface SlackTestSummary {
  key: string
  recorded_at: string
  blocked: boolean
  current_ma: number | null
  deg_per_click?: number | null
  results: Record<string, SlackJoint>
  block: string | null
}

// ----- tension sweep ---------------------------------------------------------

export interface SweepResult {
  joint: string
  motor_id: number
  direction: 1 | -1
  sense: 'flex' | 'extend'
  run: number
  travel_deg: number
  start_deg: number
  end_deg: number
  mean_ma: number | null
  end_ma: number | null
  peak_ma: number | null
  deadband_deg: number | null
  short_deg: number
  // The saved dataset carries the curve; the live snapshot only its length.
  samples: [number, number][] | number
  duration_s: number
  skipped: string | null
}

// By the friction share of the reference: ok 90-110 %, under below 90 % (yellow,
// no click), low below 40 % (red, clicks), over above 110 % (grey, left alone); slack:
// dead band wider than the reference's.
export type SweepStatus = 'none' | 'ok' | 'slack' | 'over' | 'under' | 'low'

// A stretch of the travel (percent of it) where a curve departs from the reference.
export interface SweepStretch {
  kind: 'friction' | 'static'
  from: number
  to: number
  diff_ma: number
}

// One joint scored by its curves: static load (I_flex + I_extend) / 2 and
// friction (I_flex - I_extend) / 2 per bin along the travel, mine and the reference's.
export interface SweepJointVerdict {
  status: SweepStatus
  travel_deg: number
  static: (number | null)[]
  friction: (number | null)[]
  ref_static: (number | null)[] | null
  ref_friction: (number | null)[] | null
  static_ma: number | null
  friction_ma: number | null
  ref_static_ma: number | null
  ref_friction_ma: number | null
  static_diff_ma: number | null
  friction_diff_ma: number | null
  // Mean friction as a share of the reference's (1 = equal).
  share?: number | null
  // Ratchet clicks still needed, rounded toward fewer; 0 when none.
  clicks?: number | null
  tol_ma?: number
  stretches: SweepStretch[]
  deadband_deg: { flex: number | null; extend: number | null }
}

export interface SweepVerdict {
  joints: Record<string, SweepJointVerdict>
  bands: { tol_ma: number; tol_share: number; bins: number; slack_deg: number; low?: number; under?: number; over?: number }
}

export interface SweepLive {
  joint: string
  motor: number
  direction: 1 | -1
  sense: 'flex' | 'extend'
  run: number
  deg: number | null
  current_ma: number | null
  index?: number
}

export interface TensionSweepExtra {
  step: 'starting' | 'sweeping' | 'done'
  index: number
  // Sweeps finished so far, of total; the joints of one kind run together.
  done?: number
  total: number
  repeats: number
  joints: string[]
  groups?: string[][]
  travel_deg: Record<string, number>
  pose_short?: Record<string, number>
  current: SweepLive | null
  active?: SweepLive[]
  results: SweepResult[]
  reference: string | null
  verdict: SweepVerdict | null
  saved?: string | null
}

export interface SweepLevels {
  [joint: string]: Record<'flex' | 'extend', { mean_ma: number | null; end_ma: number | null; deadband_deg: number | null; short_deg: number | null; n: number }>
}

export interface SweepListing {
  recorded_at: string
  motor_type?: string | null
  note?: string | null
  joints: string[]
  repeats?: number
  travel_deg: Record<string, number>
  levels: SweepLevels
}

export interface TensionSweeps {
  sweeps: Record<string, SweepListing>
  reference: string | null
  next_name: string
  supported: boolean
  motor_type: string | null
  defaults: Record<string, number> | null
}

export interface TravelBaselineSummary {
  name: string
  source: 'manual' | 'auto' | 'import' | string
  recorded_at: string
  joints: number
}

// One saved calibration's travel table (motor degrees between hardstops).
export interface TravelSnapshot {
  recorded_at: string
  source: 'manual' | 'auto' | 'import' | string
  note?: string | null
  // A run that did not calibrate every finger joint: the other values are older.
  partial?: boolean
  // Kept in the hand's archive only: readable, no longer promotable.
  archived?: boolean
  joints?: string[] | null
  travel: Record<string, number>
  ratios?: Record<string, number>
  limits?: Record<string, [number, number]>
}

export interface TravelBaseline extends Omit<TravelSnapshot, 'ratios' | 'limits'> {
  from_snapshot: string | null
}

// GET /api/baselines
export interface TravelBaselines {
  active: string | null
  // The shared v2.1 block, for comparison.
  shared: Record<string, number>
  baselines: Record<string, TravelBaseline>
  // Newest first.
  snapshots: Record<string, TravelSnapshot>
}

// Which rule scored a guided tensioning run: 'fraction' is the committed
// logic (share of the expected travel, best kept across rounds), 'slack' the
// newer one (expected minus a settled, twice-reached spread, in degrees).
export type TensionScoring = 'fraction' | 'slack'

export interface TensionProgress {
  updated_at: string // ISO 8601
  rounds: number
  // Fraction scoring: the best fraction per joint so far.
  best?: Record<string, number>
  // Slack scoring: the last scored round, per joint.
  scores?: Record<string, { slack_deg: number | null; fraction: number | null; status: SpreadStatus }>
}

export interface LastTension {
  completed_at: string // ISO 8601
  // 'hold': a plain hold-and-ratchet, which has nothing to score.
  mode?: 'hold'
  rounds?: number
  scoring?: TensionScoring
  // Fraction scoring: the pass threshold per joint and the final spreads as fractions.
  pass_fraction?: Record<string, number>
  spreads?: Record<string, number | null>
  // Slack scoring: tolerance per joint (motor degrees), the final round's
  // slack, swept spread and expected travel.
  pass_slack_deg?: Record<string, number>
  slack_deg?: Record<string, number | null>
  spread_deg?: Record<string, number>
  expected_deg?: Record<string, number | null>
}

export type TactileMode = 'resultant' | 'taxels' | 'combined'

export interface TaxelGeometry {
  [finger: string]: {
    frame: string
    positions: [number, number, number][] // mm, fingertip-local
    // Per taxel, row-major 3x3 rotation from the taxel's own force axes
    // (z = outward surface normal) into the sensor frame.
    orientations?: number[][][]
    source: string
  }
}

export interface ModelMetadata {
  side: 'left' | 'right'
  urdf_url: string
  mesh_base_url: string
  manifest: { joints: string[]; [key: string]: unknown }
}

// ----- operations (orca_ui/hand/operations/) --------------------------------

export type OperationState =
  | 'starting'
  | 'running'
  | 'paused'
  | 'awaiting_input'
  | 'stopping'
  | 'done'
  | 'error'

export interface OperationSnapshot {
  kind: string
  run_id: string
  state: OperationState
  phase: string | null
  detail: string | null
  progress: number | null // 0..1 or null when indeterminate
  params: Record<string, unknown>
  awaiting: { prompt: string; options: string[] } | null
  // Op-specific structured state for rich panels (e.g. the motor-chain
  // grid). Shape is per-kind; see MotorChainExtra.
  extra: Record<string, unknown> | null
  result: Record<string, unknown> | null
  error: string | null
  started_at: number
}

// ----- manual calibrate operation extra (orca_ui/hand/operations/calibrate.py) ----

export type CaptureDirection = 'flex' | 'extend'

export interface ManualCalibrationExtra {
  manual: true
  plan: { joint: string; direction: CaptureDirection }[]
  index: number
  total: number
  // The hardstop asked for; the finger abductions come as one group (joints, motors).
  current: {
    joint: string
    joints: string[]
    motor: number
    motors: Record<string, number>
    direction: CaptureDirection
  } | null
  // Counts prompts, so re-asking a step after Back reads as a new prompt.
  prompt_seq?: number
  // Live motor position per joint while the operator moves it, and where it started.
  position_deg: Record<string, number>
  start_deg: Record<string, number>
  captured: { joint: string; direction: CaptureDirection | null; outcome: 'recorded' | 'skipped'; position_deg: number | null }[]
}

// ----- fingertip numbering (orca_ui/hand/operations/fingertips.py) ----------

export interface FingertipIdentities {
  identities: Partial<Record<Finger, string>>
  mismatches: Partial<Record<Finger, [expected: string, found: string]>>
}

export interface FoundFingertip {
  module: number
  finger: Finger | 'spare' | null // the slot this module number feeds
  part: string | null // fingertip model, when the board read it
  fits: number[] // modules whose finger takes this model
}

export interface FingertipExtra {
  finger: Finger | 'spare' | null // the chosen target; null for a plain read
  target_module: number | null
  current_module: number | null // the fingertip being renumbered
  result: string | null // scan result: scan_ok | no_sensor | multiple | bus_error
  found: FoundFingertip[]
  garbled_modules: number[] // numbers two fingertips seem to share
  targeted: boolean // the board can renumber one of several fingertips
  verified: boolean | null
}

// ----- configure_chain operation extra (orca_ui/hand/operations/chain.py) ----

export interface MotorChainSlot {
  id: number
  model: string // e.g. XC330 (finger) / XC430 (wrist)
  role: 'finger' | 'wrist'
  state: 'pending' | 'expected' | 'configured' | 'invalid' | 'reset'
}

export interface MotorChainExtra {
  mode: 'configure' | 'reset'
  motor_type: string
  target_baud: number
  chain: MotorChainSlot[]
  resets: number[]
}

// ----- motor_cycle operation extra (orca_ui/hand/operations/bench.py) --------
// Everything in motor-shaft degrees and mA; nothing here is a joint.

export type CycleEnd = 'from' | 'to' // A | B

export interface MotorCycleMotorReport {
  id: number
  from_deg: number
  to_deg: number
  start_at: CycleEnd
  speed_deg_s: number
  hold_s: number
  mode: 'glide' | 'step'
  loop: boolean
  cycles: number | null // null while nonstop
  cycle: number // completed
  state: 'approach' | 'moving' | 'settling' | 'holding' | 'done'
  heading: CycleEnd | null // which end the motor is going to / sitting at
  progress: number | null
  cycle_s: number | null
  cycles_per_min: number | null
  eta_s: number | null
  commanded_span_deg: number
  // Settled position at each of the motor's own ends; null until reached.
  reached_from_deg: number | null
  reached_to_deg: number | null
  span_deg: number | null
  shortfall_deg: number | null
  // Mean current over the dwell at each end — the tension indicator.
  hold_current_from_ma: number | null
  hold_current_to_ma: number | null
  peak_current_ma: number
  // Commanded shaft travel accumulated over the run (the odometer).
  travel_deg: number
  temp_c: number | null
  temp_max_c: number | null
  finished_s: number | null // seconds since this motor finished its count
}

export interface MotorCycleLive {
  t: number
  positions: Record<string, number>
  currents: Record<string, number>
  velocities: Record<string, number>
  targets: Record<string, number>
}

export interface MotorCycleExtra {
  elapsed_s: number
  progress: number | null // mean over motors; null while any is nonstop
  finished: number // motors that completed their count
  total: number
  max_temp_c: number | null
  live: MotorCycleLive
  motors: MotorCycleMotorReport[]
  log: { on: boolean; file: string; files: string[]; rows: number }
}

export interface MotorCycleResult {
  elapsed_s: number
  cycles: Record<string, number>
  motors: MotorCycleMotorReport[]
  log_file: string | null
  log_files: string[]
  log_rows: number
}

// ----- motor_thermal operation (orca_ui/hand/operations/thermal.py) ----------

export type ThermalWaveform = 'sine' | 'square' | 'constant'
// coupled: shafts blocked pairwise, Goal Current bounds a far push.
// free: nothing on the shafts, the servo runs in current control and turns.
export type ThermalLoad = 'coupled' | 'free'
export type ThermalMotorState = 'driving' | 'cooling' | 'limit' | 'slipped' | 'done'
export type ThermalPhase = 'heating' | 'cooldown'

export interface ThermalMotorReport {
  id: number
  invert: boolean
  partner: number | null // the motor it is coupled to, shaft to shaft
  phase_s: number // the waveform is evaluated at t - phase_s
  state: ThermalMotorState
  via_partner: boolean // cut because the partner was
  stopped_s: number | null
  goal_ma: number
  current_ma: number | null
  current_rms_ma: number | null
  peak_current_ma: number
  position_deg: number | null
  drift_deg: number | null
  drift_max_deg: number
  temp_start_c: number | null
  temp_c: number | null
  temp_max_c: number | null
  rise_c: number | null
  rate_c_per_min: number | null
  limit_at_s: number | null
}

export interface ThermalLive {
  t: number
  goal_ma: Record<string, number>
  currents: Record<string, number>
  positions: Record<string, number>
  temps: Record<string, number>
}

export interface ThermalExtra {
  elapsed_s: number
  phase: ThermalPhase
  phase_elapsed_s: number
  phase_total_s: number | null // null while heating until stopped
  progress: number | null
  waveform: ThermalWaveform
  frequency_hz: number
  amplitude_ma: number
  offset_ma: number
  temp_limit_c: number
  max_temp_c: number
  slip_deg: number
  slip_check: boolean
  pairs: [number, number][]
  load: ThermalLoad
  stagger: boolean
  driving: number
  live: ThermalLive
  motors: ThermalMotorReport[]
  history_points: number
  log: { on: boolean; file: string; files: string[]; rows: number }
}

export interface ThermalResult {
  elapsed_s: number
  motors: ThermalMotorReport[]
  log_file: string | null
  log_files: string[]
  log_rows: number
}

// GET/PUT /api/thermal/setup — the page's remembered setup, kept beside the
// bench config. Shapes inside are the page's own (frontend/src/thermal).
export interface ThermalSetupStored {
  pairs: { a: number; b: number; opposed: boolean; checked?: { at: string; sense: 1 | -1 } }[] | null
  settings: Record<string, unknown> | null
  motors: Record<string, { included: boolean }> | null
}

// ----- finger_control operation (orca_ui/hand/operations/fingers.py) ---------

// GET/PUT /api/fingers/setup — a hand mounted on the bench, kept beside the
// bench config: tendons (each wound on a motor), joints (each a linear
// combination of tendons, gain in joint degrees per shaft degree, with two
// captured ends in joint degrees), and the shaft zeros.
export interface FingerTendon {
  name: string
  motor: number | null
  // Winding sense of the tendon on its spool: -1 when a positive shaft turn pays the tendon out.
  direction?: 1 | -1
}

// The file names tendons; the run takes terms resolved to motors.
export interface FingerTerm {
  tendon?: string
  motor?: number
  gain: number
}

export interface FingerJointStored {
  name: string
  terms: FingerTerm[]
  open_deg: number | null
  closed_deg: number | null
  group: string
  // The operator checked this equation on the hand: locked.
  confirmed?: boolean
}

// A named pose: a fraction per joint name, 0 open to 1 closed.
export interface FingerPose {
  name: string
  targets: Record<string, number>
}

export interface FingerSetupStored {
  tendons: FingerTendon[] | null
  joints: FingerJointStored[] | null
  // Shaft degrees per motor id at which every joint reads zero.
  zeros: Record<string, number> | null
  settings: Record<string, unknown> | null
  poses: FingerPose[] | null
}

// GET /api/fingers/presets — named copies of the setup, kept beside it.
export interface FingerPresets {
  presets: { name: string; saved_at: number }[]
}

export interface FingerJointReport {
  name: string
  motors: number[]
  open_deg: number
  closed_deg: number
  target: number // fraction, 0 open .. 1 closed
  cmd_deg: number
  position_deg: number | null
  fraction: number | null
  current_ma: number | null
  // Motor id → degrees its shaft is from its goal, once the command has settled.
  short: Record<string, number>
}

export interface FingerCycleReport {
  poses: string[]
  index: number
  pose: string
  phase: 'moving' | 'dwelling'
  done: number
  cycles: number // 0: until stopped
  dwell_s: number
}

export interface FingerExtra {
  elapsed_s: number
  speed_deg_s: number
  joints: FingerJointReport[]
  cycle: FingerCycleReport | null
  // Joints the cycle leaves alone.
  cycle_skip?: string[]
}

// ----- pair_discovery operation (orca_ui/hand/operations/pairs.py) -----------

export interface PairDiscoveryExtra {
  mover: number | null
  pairs: { a: number; b: number; opposed: boolean; followed_deg: number }[]
  ambiguous: { motor: number; followers: number[] }[]
}

export interface PairDiscoveryResult extends PairDiscoveryExtra {
  unpaired: number[]
}

// GET /api/thermal/history — the run's decimated traces, for a page that
// opens mid-run; the live stream appends from there.
export interface ThermalHistory {
  run_id: string | null
  period_s?: number
  t_s: number[]
  temps: Record<string, (number | null)[]>
  currents: Record<string, (number | null)[]>
}

// ----- motor_load operation (orca_ui/hand/operations/load.py) ---------------
// One motor (the DUT) cycles in position control while a coupled motor (the
// load) pushes back in current control.

export type LoadKind = 'constant' | 'profile'
// open: the operator sets the load's current; closed: the DUT's torque (as
// its current), and a PI loop sets the load's current to hold it; drag: the
// load pulls along, sharing the drag with the DUT (the friction baseline).
export type LoadControl = 'open' | 'closed' | 'drag'
export type LoadWaveform = 'sine' | 'square' | 'ramp'
export type LoadDirection = 'fixed' | 'oppose'
export type LoadStopReason =
  | 'cycles_done'
  | 'dut_temp'
  | 'load_temp'
  | 'stall'
  | 'tracking'
  | 'drift'
  | 'slip'
  | 'stopped'
  | 'estop'
  | 'error'

// One completed cycle (or, past the history cap, the mean of `stride` cycles).
export interface LoadCycleRow {
  cycle: number
  t_s: number
  dut_peak_ma: number | null
  dut_mean_ma: number | null
  dut_rms_ma: number | null
  load_mean_ma: number | null
  // Closed control: mean target and achieved DUT effort, mean |error|, and
  // the share of samples with the load at its current limit.
  target_ma: number | null
  effort_ma: number | null
  target_err_ma: number | null
  saturated_pct: number | null
  track_err_deg: number | null
  end_err_deg: number | null
  span_deg: number | null
  shortfall_deg: number | null
  hold_from_ma: number | null
  hold_to_ma: number | null
  cycle_s: number | null
  dut_temp_c: number | null
  load_temp_c: number | null
  // Tendon bench: mean tension at each spool (positive while the DUT pulls
  // against the load), and per leg the loop's friction (driving − arriving
  // tension, N, gearboxes included) and efficiency (arriving / driving).
  t_dut_n: number | null
  t_load_n: number | null
  friction_ab_n: number | null
  friction_ba_n: number | null
  eta_ab: number | null
  eta_ba: number | null
  // With the motors' no-load drag known: both gearboxes' share of the
  // friction per leg, and what is left for the tubes.
  internal_ab_n?: number | null
  internal_ba_n?: number | null
  bowden_ab_n?: number | null
  bowden_ba_n?: number | null
}

export interface LoadLive {
  t?: number
  phase?: number
  dut_target_deg?: number | null
  dut_position_deg?: number
  dut_current_ma?: number
  load_goal_ma?: number
  dut_setpoint_ma?: number | null
  dut_effort_ma?: number | null
  saturated?: boolean
  load_current_ma?: number
  load_position_deg?: number
  dut_tension_n?: number | null
  load_tension_n?: number | null
}

// ----- motor_noload operation (orca_ui/hand/operations/noload.py) -----------
// One motor with nothing on its shaft strokes between its ends at a series of
// speeds; the current it draws at constant speed (mA) is its own drag.

export interface NoLoadBin {
  current: number
  spread: number
  speed_deg_s: number
  samples: number
}

export interface NoLoadStep {
  speed_deg_s: number
  up: NoLoadBin | null
  down: NoLoadBin | null
  temp_c: number | null
}

// current = coulomb + viscous × speed (°/s); viscous null with one speed.
export interface NoLoadFit {
  coulomb: number
  viscous: number | null
}

export interface NoLoadReport {
  motor_id: number
  from_deg: number
  to_deg: number
  speeds_deg_s: number[]
  strokes: number
  step: number
  stroke: number
  steps: NoLoadStep[]
  fit: { up: NoLoadFit | null; down: NoLoadFit | null }
  // The reading in the pauses at the ends, shaft still.
  rest: NoLoadBin | null
  temp_start_c: number | null
  temp_c: number | null
  elapsed_s: number
  stop_reason: 'done' | 'temp' | 'stopped' | null
  // -1: the motor reports current against its motion; the readings are turned over.
  current_sign?: 1 | -1
  live: { cmd_deg?: number; position_deg?: number; velocity_deg_s?: number; current?: number; cruising?: boolean }
}

export interface LoadExtra {
  elapsed_s: number
  progress: number | null
  cycle: number
  cycles: number | null // null: nonstop
  eta_s: number | null
  cycles_per_min: number | null
  dut_state: string
  dut_id: number
  load_id: number
  control?: LoadControl
  sweep?: { from_ma: number; to_ma: number; steps: number; cycles: number; step: number; target_ma: number } | null
  load_kind: LoadKind
  direction: LoadDirection
  waveform: LoadWaveform
  peak_ma: number
  ceiling_ma: number
  dut_temp_c: number | null
  load_temp_c: number | null
  dut_temp_max_c: number | null
  load_temp_max_c: number | null
  dut_temp_limit_c: number
  load_temp_limit_c: number
  track_err_limit_deg: number
  drift_pct: number
  baseline: { dut_peak_ma: number | null; track_err_deg: number | null } | null
  slip_check: boolean
  // internal: the motors whose no-load drag is taken out of the friction.
  tendon?: { dut_spool_mm: number; load_spool_mm: number; pretension_n: number; internal?: ('dut' | 'load')[] } | null
  stop_reason: LoadStopReason | null
  stop_detail: string | null
  live: LoadLive
  last_cycle: LoadCycleRow | null
  history_points: number
  // The history's newest row: last_cycle, or a mean once the history thins.
  history_last: LoadCycleRow | null
  log: { on: boolean; file: string; files: string[]; rows: number }
}

export type LoadSummary = Omit<LoadCycleRow, 'cycle' | 't_s'>

export interface LoadResult {
  elapsed_s: number
  cycles: number
  stop_reason: LoadStopReason
  stop_detail: string | null
  first: LoadSummary | null
  last: LoadSummary | null
  dut_temp_max_c: number | null
  load_temp_max_c: number | null
  log_file: string | null
  log_files: string[]
  log_rows: number
}

// GET /api/load/history — one row per cycle, column-wise.
export interface LoadHistory {
  run_id: string | null
  stride: number
  rows: { [K in keyof LoadCycleRow]: (LoadCycleRow[K] | null)[] }
}

// GET/PUT /api/load/setup — kept beside the bench config. `slack` (read
// only) says whether ORCA_UI_SLACK_WEBHOOK is set on the backend.
export interface LoadSetupStored {
  roles: Record<string, unknown> | null
  coupling: Record<string, unknown> | null
  dut: Record<string, unknown> | null
  settings: Record<string, unknown> | null
  slack?: boolean
}

// ----- bus_scan operation (orca_ui/hand/operations/scan.py) ------------------

export interface BusScanMotor {
  id: number
  model_name: string
  baud_rate: number
}

export interface BusScanExtra {
  port: string | null
  motor_type: string | null
  baud_rate: number | null
  scanned_to: number // highest id pinged so far at this baud rate
  id_range: [number, number]
  motors: BusScanMotor[]
  configured: number[]
  done: boolean
}

export interface BusScanResult {
  port: string | null
  motor_type: string | null
  motors: BusScanMotor[]
  motor_ids: number[]
  configured: number[]
  missing: number[] // configured but not on the bus
  unconfigured: number[] // on the bus but not in the config
  mixed_baud: boolean
  baud_rates: number[]
  simulated?: boolean
}

// usb.presence: known USB serial devices the PC sees (by vendor id), 1 Hz.
// "present" is the board being plugged in; a session is the motors answering.
export interface UsbDevice {
  device: string
  description: string
  kind: string // dynamixel | feetech | oh_board | tactile_sensor | mock
}

export interface UsbPresence {
  present: boolean
  devices: UsbDevice[]
  motor_port: string | null // the session's motor port, when connected
}

// motors.state: raw shaft state per motor id, 10 Hz while the motors are read.
export interface MotorsState {
  positions: Record<string, number> // degrees
  velocities: Record<string, number> // degrees/s
  currents: Record<string, number> // mA
}

export interface OperationLogLine {
  seq: number
  t: number
  line: string
}

// CUMULATIVE payload (the hub coalesces latest-wins, so every publish carries
// the run's whole bounded buffer). Merge lines with seq > last seen.
export interface OperationLogPayload {
  run_id: string | null
  next_seq: number
  lines: OperationLogLine[]
}

// ----- teleoperation (orca_ui/hand/teleop/) ----------------------------------

export type TeleopSourceId = 'mediapipe' | 'manus' | 'avp' | 'synthetic'

// 'idle' means no session; the backend always publishes a full snapshot.
export type TeleopSessionState =
  | 'idle'
  | 'starting' // child spawning / waiting for its hello
  | 'preview' // targets flow to the 3D ghost only, hand untouched
  | 'engaged' // arbiter owned as TELEOP; sub-flags ramping/tracking
  | 'error' // sticky until the next start/stop

export interface TeleopSnapshot {
  state: TeleopSessionState
  source: TeleopSourceId | null
  session_id: string | null
  mode: 'managed' | 'external' | null
  engaged: boolean
  ramping: boolean
  tracking: 'ok' | 'lost'
  calibrating: { done: boolean; frames: number; needed: number } | null
  child: {
    mode: string | null
    pid: number | null
    connected: boolean
  } | null
  stats: {
    ingress_fps?: number
    retarget_ms?: number
    target_hz: number | null
    last_target_age_ms: number | null
  }
  config: Record<string, unknown>
  availability: { available: boolean; detail: string | null }
  // Last automatic transition, e.g. "auto-disengaged — tracking lost for
  // 10s". Cleared on the next engage/stop/start.
  notice: string | null
  error: string | null
}

export interface TeleopSourceAvailability {
  installed: boolean
  ready: boolean
  detail: string | null
}

export interface TeleopCamera {
  index: number
  name: string | null // host camera name (macOS), e.g. "FaceTime HD Camera"
  width: number | null
  height: number | null
  // False: the OS knows this camera but the probe couldn't open it — e.g.
  // an iPhone Continuity Camera that's asleep. Selectable anyway.
  available: boolean
}

export interface TeleopSourcesInfo {
  runner: { available: boolean; detail: string | null }
  sources: Record<TeleopSourceId, TeleopSourceAvailability>
  cameras: TeleopCamera[] | null // null = never scanned
  default_camera_index: number | null // built-in preferred over Continuity
}

// ----- library: poses / trajectories / demos (orca_ui/library.py) -----------

export interface PoseEntry {
  name: string
  builtin: boolean
  // Built-ins ship as ROM-fraction placeholders until tuned on the real hand.
  placeholder: boolean
  saved_at?: string | null
}

export interface TrajectoryEntry {
  name: string
  type: 'continuous' | 'discrete_waypoints' | 'motor_waypoints' | null
  frames: number
  frequency_hz: number | null
  duration_s: number | null
  created_at: string | null
}

export interface DemoEntry {
  name: string
  poses: number
  source: 'orca_core' | 'orca_ui'
}

// Mirrors the backend library's NAME_RE (orca_ui/library.py): no path
// traversal, 1-64 chars of letters/digits/_/-.
export const LIBRARY_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/

export interface PortInfo {
  device: string
  description: string
  kind: string | null
}

// ----- motor faults (motors.faults topic, orca_ui/hand/faults.py) -----------

// Command adherence for the joint a motor drives: sustained target-vs-actual
// deviation past a grace window counts as "not following".
export interface MotorTracking {
  following: boolean
  deviation_deg: number | null
  stall_s: number // current stall duration; 0 while following
  stalls: number // stall events this session
  stalled_total_s: number // cumulative not-following time this session
}

// A latched Hardware Error Status, classified by what to do about it. Every
// latched bit disables the motor identically (it answers the bus and ACKs
// torque enable, but never energizes) — `kind` is what separates a fault you
// wait out from one you go and fix.
export type HwErrorKind = 'thermal' | 'power' | 'load' | 'encoder' | 'unknown'

export interface HwErrorInfo {
  flags: string[]
  kind: HwErrorKind
  // Whether this motor de-energized itself, read from its own stop mask.
  // Not a property of the fault: the families ship almost disjoint masks, so
  // the same condition stops one and not the other. null when the mask could
  // not be read.
  disabled: boolean | null
  needs_cooling: boolean // separate from kind: a motor can latch both
  temperature_c: number | null
  headline: string
  advice: string
  disabled_note: string
}

export interface MotorFaultEntry {
  joint: string | null
  errors: number // failed bus transactions this session
  overloads: number // overload reboots this session
  last_error: string | null
  last_error_age_s: number | null
  tracking: MotorTracking | null
  hw_error_flags?: string[]
  // null when nothing is latched.
  hw_error?: HwErrorInfo | null
  // Did this motor answer the last error sweep? null before the first one:
  // "not asked yet" is not "not answering".
  answering?: boolean | null
  // What orca_core's fault policy has done about this motor. null before the
  // first poll, or on a core that predates fault recovery.
  recovery?: MotorRecovery | null
}

export interface MotorRecovery {
  // Reboots after a fault that stopped the motor under load.
  load_reboots: number
  // Latches cleared after the motor cooled. Budgeted separately, and
  // unlimited by default.
  thermal_recoveries: number
  // Waiting for this motor to cool before clearing its thermal latch.
  cooling: boolean
  // Left latched: it kept overloading, so recovering it again would only
  // hide the mechanical cause.
  given_up: boolean
  thermal_given_up: boolean
  // Every fault seen, including ones that did not stop the motor.
  faults: number
}

// The servo's own position-PID and feedforward gains (X-series registers
// 80-91). Distinct from the host outer-loop PI in the Control Loop panel:
// these close the loop inside the motor. null when the family cannot report
// them.
export interface ServoGains {
  kp: number | null
  ki: number | null
  kd: number | null
  ff_1st: number | null
  ff_2nd: number | null
}

export type ServoGainsMap = Record<string, ServoGains | null>

// Trajectory limits the servo shapes its own motion with. 0 disables a limit.
// Non-zero values rate-limit streamed targets too, not just point-to-point
// moves — a safety property for teleop, an unwanted lag inside a tuned loop.
export interface ServoProfile {
  velocity_rad_s: number | null
  acceleration_rad_s2: number | null
}

export type ServoProfileMap = Record<string, ServoProfile | null>

export type PoseSource = 'auto' | 'estimate' | 'target'

export interface MotorsFaults {
  motors: Record<string, MotorFaultEntry>
  bus: {
    errors: number
    last_error: string | null
    last_error_age_s: number | null
  }
}

// ----- WS topics ------------------------------------------------------------

export const TOPICS = {
  status: 'status',
  controlState: 'control.state',
  error: 'error',
  operationState: 'operation.state',
  operationLog: 'operation.log',
  tactileForces: 'tactile.forces',
  tactileTaxels: 'tactile.taxels',
  jointsMeasured: 'joints.measured',
  jointsEstimate: 'joints.estimate',
  jointsTarget: 'joints.target',
  jointsCorrection: 'joints.correction',
  motorsTelemetry: 'motors.telemetry',
  motorsFaults: 'motors.faults',
  motorsState: 'motors.state',
  usbPresence: 'usb.presence',
  stats: 'stats',
  sensorsHealth: 'sensors.health',
  teleopState: 'teleop.state',
  teleopTargets: 'teleop.targets',
  teleopLog: 'teleop.log',
  teleopPreview: 'teleop.preview',
} as const

export interface ServerMessage {
  type: string
  seq?: number
  t?: number
  data: Record<string, unknown>
}

// ----- sensors.health (orca_ui/hand/telemetry.py SensorHealthMonitor) -------

export type EncoderVerdict =
  | 'live'
  | 'parity'
  | 'chip error'
  | 'no encoder'
  | 'no frames'

export interface EncoderJointHealth {
  slot: number
  deg: number | null // raw-decoded chip angle (uncalibrated frame)
  verdict: EncoderVerdict
  reason: string
}

export interface SensingLinkHealth {
  connected: boolean
  port_dead: boolean
  port_error: string | null
  resyncs: number
  bad_lrc: number
}

// 1 Hz electrical bring-up payload; null sections = capability absent.
export interface SensorsHealth {
  encoders: {
    present: boolean
    hz: number
    error_byte: number | null
    fresh_ms?: number | null
    joints: Record<string, EncoderJointHealth>
    live: number
    total: number
    // Joints whose measured stream is currently distrusted (joint ->
    // "verdict: reason"): the backend drops them from joints.measured and
    // everything falls back to the motor estimate until the sensor reads
    // clean for restore_after_s consecutive seconds.
    suppressed?: Record<string, string>
    restore_after_s?: number
  } | null
  tactile: {
    present: boolean
    hz: number
    stream_rearms: number | null
    fingers: Record<string, { connected: boolean; taxels: number }>
  } | null
  links: Record<string, SensingLinkHealth>
}

export interface Stats {
  loop: Record<string, number | boolean> | null
  tactile: {
    frames_ok: number
    frames_bad_payload_size: number
    frames_bad_payload: number
    last_error_code: number
    stream_rearms: number
  } | null
  encoder: { frames_ok: number; last_freshness_ms: number } | null
}

// Something the operator has to act on, surfaced on the run's `extra` while
// it goes and kept on its result. One entry per joint per kind.
export interface CalibrationProblem {
  kind: 'no_motion' | 'travel' | 'rejected' | 'timeout' | 'faulted'
  joint: string
  severity: 'error' | 'warn'
  headline: string
  advice: string
  motor?: number
  direction?: string
  moved_deg?: number
  travel_deg?: number
  expected_deg?: number
  flags?: string[]
  temperature_c?: number | null
  fault_kind?: string
  needs_cooling?: boolean
}

// ----- calibration history --------------------------------------------------

// One raw progress event from a calibration run (t = epoch seconds). The
// magnet counts sampled at the two hardstops ride on the measured_rom_*
// events so successive runs can be compared for encoder-magnet drift.
export interface CalibrationEvent {
  t: number
  event: string
  joint?: string
  anchor_count?: number
  anchor_angle_deg?: number
  flex_count?: number
  extend_count?: number
  rom?: [number, number]
  span_deg?: number
  deviation_deg?: number
  ratio?: number
  // limit_recorded: motor-shaft position (rad) sampled at one hardstop.
  motor?: number
  limit?: number
  bound?: 'lower' | 'upper'
  error?: string
  steps?: number
  joints?: Record<string, string> | string[]
  index?: number
  total?: number
}

// ----- joint usage stats ----------------------------------------------------

// Full stored trajectory (GET /api/trajectories/{name}) — the waypoint
// editor's working copy. Continuous recordings carry `angles`, waypoint
// recordings `waypoints`; rows follow metadata.joint_ids order.
export interface TrajectoryData {
  metadata: {
    type: string
    joint_ids?: string[]
    hand_type?: string | null
    created_at?: string
    edited_at?: string
    sampling_frequency_hz?: number
  }
  waypoints?: number[][]
  angles?: number[][]
}


// What a servo tunable accepts, and the ceiling that actually binds. The two
// differ by orders of magnitude: a speed register stores values far faster
// than the motor turns and never objects, so only the per-motor ceiling tells
// an operator what asking for a number will do.
export interface ServoLimitEntry {
  min: number
  max: number | null
  unit: string
  zero_means: string
  register_width_only?: boolean
  ceiling_source?: string
}

export interface ServoLimits {
  tunables?: Record<string, ServoLimitEntry>
  per_motor?: Record<string, { velocity_rad_s: number; acceleration_rad_s2: number }>
}


// ----- configuration registers (bare bench) --------------------------------
// Rendered from what the connected family declares, never from a list here:
// a family without a setting sends no row for it, and one that gains a
// setting needs no change in the browser.

export interface MotorConfigRegister {
  key: string
  label: string
  address: number
  size: number
  eeprom: boolean
  unit: string
  min: number | null
  max: number | null
  // Raw value -> meaning. A baud index is 9600 on one family and 1 000 000
  // on the other, so the raw number must never be shown on its own.
  choices: Record<string, string> | null
  // Changing this moves the motor on the bus.
  reidentifies: boolean
  note: string
}

export interface MotorConfigSchema {
  motor_type: string | null
  // Ids a bench re-scan will actually find. Narrower than the id register
  // allows: offering one outside this writes fine and then loses the motor.
  id_range: [number, number]
  registers: MotorConfigRegister[]
}

export interface MotorConfigValues {
  id: number
  values: Record<string, number | null>
}

export interface MotorConfigWriteResult {
  id: number
  key: string
  requested: number
  actual: number | null
  applied: boolean
  rescanned: boolean
}

export interface BusBaudInfo {
  current: number | null
  /** Rates that are safe to select: the motor family's own map narrowed to
   *  what the transport between host and motors can actually carry. */
  rates: number[]
}

export interface BusBaudResult {
  requested: number
  changed: number[]
  failed: number[]
  rescanned: boolean
}

// ----- guided_tension operation extra (orca_ui/hand/operations/guided_tension.py)

export type TensionStep = 'pose' | 'range' | 'score' | 'tension' | 'done'

export interface RangeStage {
  key: string
  title: string
  joints: string[]
  pose: string
}
// 'fault': the motor has a latched hardware error and is not holding.
// unconfirmed: within tolerance, but an end was reached only once; slack: a
// tension probe measured slack above the tolerance, so the sweep cannot pass it.
export type SpreadStatus = 'pass' | 'unconfirmed' | 'slack' | 'partial' | 'low' | 'unscored' | 'fault'

export interface MotorSpread {
  joint: string
  motor: number
  expected_deg: number | null
  offset_deg: number
  plus_deg: number
  minus_deg: number
  spread_deg: number
  status: SpreadStatus
  // Which rule scored this row; the matching threshold field is set.
  scoring: TensionScoring
  // Fraction scoring: the spread over the expected travel, best of this check
  // and anything kept from earlier rounds; the live value and the kept one.
  fraction: number | null
  live_fraction?: number | null
  kept?: number | null
  pass_fraction?: number | null
  // Slack scoring: expected travel minus the swept spread, motor degrees,
  // against a tolerance; each end wants two settled visits.
  slack_deg: number | null
  pass_slack_deg?: number | null
  confirmed: boolean
  plus_hits: number
  minus_hits: number
  // Slack a tension probe measured before this run (first round only).
  probe_slack_deg?: number | null
  // Ratchet clicks the joint's slack still needs (rounded down); null while
  // the degrees per click are unknown.
  clicks_left?: number | null
  // Never swept and nothing kept from earlier: no slack measured, no clicks suggested.
  not_checked?: boolean
  // Latched error bits while the motor is limp; null when it holds.
  fault?: string[] | null
}

// A motor the routine found latched mid-run, classified like the dashboard's
// faults. Cleared by a "reboot:<motor>" operation input.
export interface OperationMotorFault extends HwErrorInfo {
  motor: number
  joint: string | null
  // The reboot was tried and the fault came straight back.
  relatched?: boolean
}

// Motors that did not acknowledge torque off when a routine let go: they may
// still hold. Any operation's `extra` may carry it (OpContext.torque_off_failed).
export interface TorqueOffFailed {
  motors: number[]
  joints: (string | null)[]
}

export interface GuidedTensionExtra {
  step: TensionStep
  // The live spread sampler died this round: the spreads shown stopped updating.
  sampler_failed?: { round: number; error: string | null }
  torque_off_failed?: TorqueOffFailed
  round: number
  motors: MotorSpread[]
  passed?: number
  scored?: number
  fraction?: number
  history: { round: number; passed: number; scored: number; fraction: number }[]
  hold_ap?: number
  hold_mcp?: number
  hold_pip?: number
  // Joints the hand's config holds at a fixed current (mA) instead of their group's.
  hold_fixed?: Record<string, number>
  tension_offset_deg?: number
  pulled_deg?: number
  // Which rule scores this run, and its thresholds per joint group: a pass
  // fraction (fraction scoring) or a slack tolerance in motor degrees (slack).
  scoring?: TensionScoring
  pass_fractions?: Record<'ap' | 'mcp' | 'pip', number>
  pass_slack_deg?: Record<'ap' | 'mcp' | 'pip', number>
  completed?: boolean
  resumed?: { rounds: number; updated_at?: string; joints: number; passed?: number }
  // Motor degrees one ratchet click takes up (shipped reference); null = unknown.
  deg_per_click?: number | null
  // What the expected travel per joint comes from: a named baseline or the shared block.
  baseline?: { name: string | null; source: string; label: string; joints?: number }
  // Every range-check stage, and the one in progress (pose / range steps).
  stages?: RangeStage[]
  stage?: RangeStage
  stage_index?: number
  stage_count?: number
  // Joints the run leaves out (no motor answered), and the score sheet's
  // exclusion list with a reason per joint.
  absent_joints?: string[]
  excluded?: { joint: string; motor: number; reason: string }[]
  // Motors latched right now, keyed by motor id.
  faults?: Record<string, OperationMotorFault>
  // Tendons to ratchet when the run was opened from the slack test, with the
  // clicks each needs (pct is unused there).
  ratchet?: Record<string, { pct: number | null; clicks: number | null }>
}

// Per-motor shutdown threshold read from the motors (Temperature Limit).
// Distinct from the family's rated operating temperature: the rating is a
// datasheet figure, this is what actually turns the motor off.
export type ShutdownTemps = Record<string, number>

export interface FaultBudgets {
  // Reboots of one motor before its repetition is called out prominently.
  report_after_reboots: number
  // Load reboots before the motor is left latched instead of recovered.
  giveup_after_reboots: number
  // Thermal recoveries before giving up; null means never.
  thermal_giveup_after_reboots: number | null
  // How far below its own limit a motor must cool before it drives again.
  // The hardware's own hysteresis is about a degree, not enough to cool.
  thermal_clear_margin_c: number
  // One hot motor takes the whole hand off torque rather than only itself.
  // On by default: the motors heat each other, so a motor between driving
  // neighbours never gets back under the margin on its own.
  thermal_hold_all: boolean
}

export interface ChangelogDoc {
  ui_version: string
  latest_version: string | null
  /** The orca_core release the latest entry pairs with. */
  recommended_core: string | null
  versions: string[]
  /** True while an indicator file beside the backend dismisses this release. */
  dismissed: boolean
  markdown: string
}

// Hanging-weight run (motor_hang): stations of one motor and one weight each,
// one row per station per cycle. Currents are along the lift, positive while
// the motor carries the weight; forces are tendon N. Hold friction comes from
// the two holds (after lifting: weight + friction, after lowering: weight −
// friction); on a tube run less the motor's own from its calibration.
export interface HangRow {
  cycle: number
  t_s: number
  up_ma: number | null
  down_ma: number | null
  hold_top_ma: number | null
  hold_bottom_ma: number | null
  up_n: number | null
  down_n: number | null
  friction_n: number | null
  weight_n: number | null
  weight_pct: number | null
  loss_pct: number | null
  peak_ma: number | null
  temp_c: number | null
  cycle_s: number | null
  end_err_deg: number | null
  hold_friction_n: number | null
  hold_friction_pct: number | null
  motor_friction_n: number | null
  tube_friction_n: number | null
}

export type HangColumns = { [K in keyof HangRow]: (HangRow[K] | null)[] }

// GET /api/hang/history — per motor id.
export interface HangHistory {
  run_id: string | null
  motors: Record<string, { stride: number; rows: HangColumns }>
}

export type HangStopReason = 'done' | 'duration' | 'stopped' | 'estop' | 'out' | 'fault' | 'error'

// A tube test, a motor calibration with the weight straight from the spool, or
// one card of a bend campaign (motor_bend).
export type HangRunType = 'tube' | 'calibration' | 'bend'

export interface HangStation {
  motor_id: number
  label: string
  bottom_deg: number
  top_deg: number
  // PTFE liner in this station's tube; null on calibration runs.
  ptfe: boolean | null
  // Angle of the thread between motor and bearing, as set for the run.
  angle_deg: number | null
  // This station's own weight.
  mass_kg: number
  weight_n: number
  state: 'active' | 'resting' | 'out'
  out_reason: 'temp' | 'cooling' | 'stall' | 'fault' | 'swapped' | null
  out_detail: string | null
  cycle: number
  temp_c: number | null
  temp_start_c: number | null
  pauses: number
  paused_s: number
  current_sign: number
  // The motor's own friction at this weight, from its calibration (tube runs).
  motor_friction_n: number | null
  last: HangRow | null
  live: { cmd_deg?: number | null; position_deg?: number; velocity_deg_s?: number; current?: number }
}

export interface HangExtra {
  run_type: HangRunType
  mass_kg: number
  weight_n: number
  n_per_ma: number
  cycle: number
  cycles: number
  duration_h: number
  phase: string
  speed_deg_s: number
  pause_c: number
  resume_c: number
  temp_limit_c: number
  elapsed_s: number
  stations: HangStation[]
  stop_reason: HangStopReason | null
  stop_detail: string | null
  log: { file: string; files: string[]; rows: number; dir: string }
  // Bend runs only: the first cycles left out of the result, and the card.
  warmup_cycles?: number
  bend?: BendLive
}

// What a running (or just ended) bend run says about itself.
export interface BendLive {
  campaign: string
  name: string
  radius_mm: number | null
  angle_deg: number
  cell: string
  direction: 'left' | 'right' | null
  run: string
  lanes: Record<string, string> // motor id → lane key
}

// One calibration run's result for one motor: median hold friction over the
// second half of the run, weight hanging straight from the spool.
export interface HangCalPoint {
  mass_kg: number
  weight_n: number
  friction_n: number
  friction_pct: number
  cycles: number
  speed_deg_s: number
  temp_c: number | null
  date: string
  run_id: string | null
}

// GET /api/hang/calibration — per motor id; fit is motor friction = a + b × weight (N)
// from two weights or more.
export interface HangCalibration {
  motors: Record<string, { points: HangCalPoint[]; fit: { a: number; b: number; n: number } | null }>
}

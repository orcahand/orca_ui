// REST calls of the visual calibration page (orca_ui/api/visual_calibration.py).

import { noteMissing } from "./missing";

export interface Detection {
  tile: string;
  ids: number[];
  uv: [number, number][];
  markers: number;
}

/** Which clockwise display turn puts the tower up, read from the tiles' corner grids. */
export interface Orientation {
  rotation: 0 | 90 | 180 | 270;
  agreement: number; // 0..1, how well the tiles agree
  up_raw: [number, number]; // the tower's up in the raw frame
}

export interface Detected {
  size: [number, number];
  detections: Detection[];
  orientation: Orientation | null;
}

/** The tiles the backend found in a camera's newest preview frame (frame: its number; null before the first). */
export type LiveTiles = Detected & { frame: number | null; error?: string | null };

export type Severity = "info" | "warning" | "error";

/** One finding of a solve or of the rig state (visual_calibration/checks.py). */
export interface CalWarning {
  code:
    | "tower_tilt"
    | "tower_offset"
    | "mounting_found"
    | "mounting_unusual"
    | "plate_direction"
    | "residual_high"
    | "weak_tiles"
    | "stop_coverage"
    | "camera_off_cad"
    | "camera_height"
    | "stop_angle"
    | "turntable_uncalibrated"
    | "note";
  severity: Severity;
  message: string;
  fix: string;
  values: Record<string, unknown>;
}

export interface Mounting {
  yaw: number; // the tower's turn on the plate, deg (snapped to the connector's 0/90/180/270)
  measured: number;
  side0_stop: number; // plate angle at which side 0 faces the camera
  direction: number;
  direction_known: boolean;
  consistency: number;
  snapped: boolean;
  source: string;
}

/** 1b: the tower's pose on the turning axis; its height is held at the CAD. */
export interface TowerPose {
  tilt: [number, number]; // deg about x, y
  offset: [number, number]; // mm
  yaw: number; // deg, object -> plate
  yaw_from_mounting: number;
  height: string;
}

export type StepStatus =
  "done" | "missing" | "none" | "empty" | "photos" | "solved" | "applied";

export interface CalStep {
  id: "motor" | "camera" | "rotation" | "hand";
  title: string;
  status: StepStatus;
  time: string | null;
  session?: string | null;
  note?: string;
  numbers: {
    residual_px?: number | null;
    target_px?: number;
    frames?: number;
    corners?: number;
    tower?: TowerPose | null;
    travel_deg?: number;
    travel_error_deg?: number;
    homing_spread_deg?: number;
    stops?: number;
  };
  warnings: CalWarning[];
}

export interface CalStatus {
  rig: string;
  version: string;
  calibrated_at: string | null;
  mounting: Mounting | null;
  steps: CalStep[];
  turntable: Turntable;
}

/** Shea's twin.json (orca_files calibration_rig/twin/): rig-frame mm, z up; meshes at twinFileUrl(name). */
export interface TwinInfo {
  frame: string;
  mesh_units: string;
  placement: string;
  groups: Record<string, string>;
  camera: {
    optical_centre: number[];
    view_dir: number[];
    body_up: number[];
    tilt_deg: number;
  };
  tile_seats: Record<string, { corner: number[]; rpy: number[] }>;
  parts: unknown;
  files: string[];
}

/** Live pose of the twin; matrices are 4×4, rig frame, mm (world = group · transform · vertex). */
export interface TwinState {
  angle: number | null;
  angle_source: "turntable" | "query" | "none";
  mounting: Mounting | null;
  tower: TowerPose | null;
  groups: { rotor: Mat4; object_cad: Mat4; object_solved: Mat4 | null };
  camera: {
    cad: { position?: number[]; look_at?: number[]; twin?: TwinInfo["camera"] };
    solved: Mat4 | null; // camera -> rig, OpenCV camera frame
    frame: string;
  };
  axis: {
    cad: { point: number[]; direction: number[] };
    solved: {
      point_object: number[];
      direction_object: number[];
      tilt_deg: number[];
      offset_mm: number[];
    } | null;
  };
  twin_available: boolean;
  // Newer servers (docs/rig-dashboard.md): the hand on the plate, rig frame, mm.
  hand?: { plate_from_hand: Mat4; rig_from_hand: Mat4 };
  swap_angle?: number;
  travel?: number;
}

/** The calibration rig as orca-ui found it (docs/rig-dashboard.md). */
export interface RigPresence {
  present: boolean;
  connected: boolean;
  port: string | null;
  usb_serial: string | null;
  reason: string;
  model: string | null;
  identity_claim: string | null;
  warnings: string[];
  autodetect: boolean;
  turntable: Turntable;
  hand_blocker: string | null;
}

export interface CameraMount {
  distance: number;
  height: number;
  tilt: number;
}

export interface RigInfo {
  rig: string;
  version: string;
  stops: number[];
  travel: number;
  side0_stop: number | null; // found from the photos once calibrated, else the CAD
  mounting: Mounting | null;
  mountings: number[];
  coverage_warnings: string[];
  tiles: string[];
  reference_tile: string | null;
  camera_mount: CameraMount | null;
  letters: Record<string, string>;
  swap_angle: number; // where the plate parks to swap the object for the hand
  rig_board: { usb_serial: string | null; devices: string[] }; // the turntable's board: never the hand's
  mock_turntable: boolean;
  cameras: string[]; // the enabled cameras ("a" above, "b" on the side rail): every photo is from all of them
}

/** The camera's UVC controls against the rig config (409 = they differ, or could not be set). */
export interface LiveFit {
  delta: { rotation_deg: number[]; translation_mm: number[] };
  cost_px: { cad: number; fit: number };
  iterations: number;
  angle: number;
  size: [number, number];
  outlines: { cad: [number, number][][]; fit: [number, number][][] };
  joints_source: string;
  joints_used: string[];
  joints_unknown: string[];
  seconds: number;
  solve_joints: boolean;
  plate_from_hand: number[][]; // the estimated mount: URDF base in the plate frame, mm
  joints_deg: Record<string, number>; // the estimate (URDF names and convention)
  joint_table: JointEstimate[];
  suggest: { angle: number; joints: string[]; better: boolean } | null;
  views: number[];
  segmentation: { png: string; box: [number, number, number, number] } | null;
}

export interface JointEstimate {
  name: string;
  deg: number;
  std_deg: number | null;
  spread_deg: number | null;
  seen: number; // 0..1: how much of the joint's motion this view shows
  confidence: "good" | "fair" | "poor";
  ambiguous: boolean;
  at_limit: boolean;
}

export interface CameraControls {
  ok: boolean;
  configured?: boolean;
  set?: Record<string, number | number[]>;
  controls?: Record<string, number | number[]>;
  cameras?: Record<string, { set: Record<string, number | number[]>; controls: Record<string, number | number[]> }>;
}

/** The backend's camera preflight (visual_calibration/rig_cameras.py): which stream is which camera. */
export interface CameraPreflight {
  indices: Record<string, number>;
  identified_by: "serial" | "index" | "mock";
  reordered?: Record<string, string>;
  tiles?: Record<string, { height_mm: number; expected_mm: number; tiles: number; corners: number }>;
  at: string;
}

/** One stop's photos, one per camera, stored by the backend from its own stills. */
export interface Captured {
  stop: number;
  size: [number, number];
  cameras: Record<string, Omit<Detected, "size"> & { photo: PhotoEntry }>;
}

type UV = [number, number];
type Mat4 = number[][];

/** What the rig model expects the camera to see at a plate angle; pixels in the raw camera image. */
export interface ModelOverlay {
  angle: number;
  source: { lens: string; camera: string; tiles: string; axis: string };
  lens: {
    fx: number;
    fy: number;
    cx: number;
    cy: number;
    size: [number, number];
    distortion: number[];
  };
  camera_from_plate: Mat4;
  plate_from_hand: Mat4;
  tiles: {
    tile: string;
    facing: boolean;
    outline: UV[];
    grid: ([UV, UV] | null)[];
  }[];
}

export interface Turntable {
  connected: boolean;
  mock: boolean;
  homed: boolean;
  angle: number | null;
  busy: boolean;
  port: string | null;
  motor_id: number | null;
  calibrated: boolean; // turntable_calibration.yaml exists: motor position ↔ plate angle known
  zero_from: "homing" | "calibration" | null;
  torque?: boolean; // off after any error: the plate turns freely, its angle is kept
  temperature_c?: number | null; // the motor's; a held move is refused above 60 °C
  hardware_error?: string[] | null; // latched faults by name: the motor keeps its torque off
  estopped?: boolean; // E-STOP latched the plate: the next start or manual move clears it
  estop_count?: number; // E-STOPs so far: an operator's click sends the count it saw
}

/** The motor calibration (turntable_calibration.yaml). */
export interface MotorCalibration {
  zero_motor_deg: number;
  zero_in_turn_ticks: number;
  travel_deg: number;
  travel_error_deg: number;
  homing_spread_deg: number;
  stops_motor_deg: Record<string, number>;
}

export type SessionKind = "camera" | "rotation" | "hand";

export interface PhotoEntry {
  name: string;
  camera?: string; // missing: camera "a"
  stop_deg: number;
  tiles: number;
  corners: number;
  captured_at: string;
}

export interface Fit {
  reprojection_px: number;
  points: number;
  photos?: number;
  stops_used?: number;
}

/** camera (1a): lens + camera_fit; rotation (1b): also camera, axis, stop_angle_corrections, fit. */
export interface SolveResult {
  lens: {
    image_size: number[];
    fx: number;
    fy: number;
    cx: number;
    cy: number;
    distortion: number[];
    reprojection_px: number;
  };
  camera_fit?: Fit;
  fit?: Fit;
  camera?: { translation: number[]; rotation: number[] };
  axis?: { tilt: number[]; offset: number[] };
  stop_angle_corrections?: Record<string, number>;
  per_photo_px: Record<string, number>;
  per_tile_px: Record<string, number>;
}

export interface Session {
  id: string;
  step: SessionKind;
  created: string;
  hand_turned: boolean;
  image_size: [number, number] | null;
  photos: PhotoEntry[];
  result: SolveResult | null;
  gate?: RigGate | null; // a camera or rotation session's save gate (Save to rig is refused when it blocks)
}

export interface SessionListItem {
  id: string;
  step: SessionKind;
  created: string;
  photos: number;
  solved: boolean;
}

export interface LutState {
  available: boolean;
  summary: string | null;
  heldout: Record<string, { before: number | null; after: number | null }> | null;
  tips: Record<string, { before: number; after: number }> | null;
  touch: Record<string, Record<string, number>>;
  mount: number[][] | null; // plate_from_hand the study measured
}

export interface LutCommand {
  command: Record<string, number>;
  reached: Record<string, number> | null; // what the hand really reaches with it (the table)
}

/** One step of the hand run (hand_study.run_hand.progress). */
export interface HandRunStep {
  name: string;
  label: string;
  state: "done" | "running" | "todo";
  poses?: number; // a block's poses (its limit in a trial)
  taken?: number;
}

/** How a hand run's fit residual moves while it runs (hand_study.run_hand.drift; warn only). */
export interface RunDrift {
  poses: number; // solved poses so far (suspect ones left out)
  window: number; // poses in the baseline and in the rolling median
  baseline_px: number | null; // median of the run's first `window` good poses
  current_px: number | null; // median of its last `window`
  ratio: number | null;
  warning: string | null; // null while the thresholds are off (rig_check.THRESHOLDS_ON)
}

/** One quick rig check (visual_calibration.rig_check): the tower in one still per camera. */
export interface RigCheck {
  at: string;
  target: string; // "tower"
  calibrated_at?: string | null; // the calibration it was compared with
  pair?: [string, string];
  rotation_deg: number; // B-in-A rotation vs the calibration's
  translation_mm: number; // B-in-A position vs the calibration's
  reprojection_px: Record<string, number>; // per camera: its tiles from the other camera's tower pose
  translation_delta_mm?: [number, number, number]; // the shift as a vector, camera A's frame
  rotation_session?: string | null; // the 1b the check ran against
  cameras?: Record<
    string,
    { corners: number; dropped?: number; pnp_px: number; faces?: number; tiles?: string[] }
  >;
  thresholds: "on" | "off";
  warnings: string[];
  detections?: string; // the file the check's detections are kept in (the rig's folder)
  stale?: boolean; // status line: a calibration was applied after it, its numbers no longer say anything
}

/** The status line above the page (rig_check.status_line). */
export interface RigStatus {
  calibrated_at: string | null; // the applied 1b (a lens-only 1a on top does not move it)
  recalibrate_every_days: number;
  due_at: string | null;
  due: boolean; // past due_at, or never calibrated
  last_check: RigCheck | null;
  thresholds_on: boolean;
  check?: RigCheck; // POST: the check just taken
}

/** The rig's hand run, as the console's child process and from its run folder. */
export interface HandRun {
  // ended: it stopped without the night finishing (a dry run only lists its steps)
  state: "idle" | "running" | "done" | "failed" | "stopped" | "ended";
  hand?: string;
  dry?: boolean;
  kind?: "measure" | "check"; // a measurement, or the camera check of one (check_of: its run folder)
  check_of?: string | null;
  measurement?: HandRun | null; // beside a check: the hand's measurement before it, as it ended
  started?: number;
  ended?: number | null;
  returncode?: number | null;
  stopped?: string | null; // "stopped", "e-stop", "the console shut down"
  reason?: string | null; // why a run failed
  dead_workers?: string[]; // the logs of solve workers that died
  run?: string | null; // its folder under the rig
  log?: string; // the run's output, in the console's state
  log_tail?: string[];
  progress: {
    state: string; // the night's: starting, planned, running, done, aborted
    error: string | null;
    step: string | null;
    steps: HandRunStep[];
    eta_s: number | null;
    photos: Record<string, string>; // camera -> its newest photo, in the run folder
    cut_short: string | null; // the step the night's deadline came before
    recorded: boolean; // this run's fit recorded the ranges
    check?: boolean; // the run is a camera check
    drift?: RunDrift | null; // null before a pose is solved
    fits?: (number | null)[]; // each solved pose's fit residual (px) in the order taken; null: suspect
  } | null;
}

/** Whether a measurement succeeded (run_hand.outcome): finished, and at least one joint recorded. */
export interface RunOutcome {
  successful: boolean;
  why: string | null;
  recorded?: string[];
  missing?: string[]; // joints the run did not measure: they keep the model's range
}

/** RMS and max |true - predicted| (deg); null where the check saw no pose of the joint. */
export interface ErrorStats {
  rms: number;
  max: number;
  mean?: number;
  p50?: number;
  p95?: number;
  n?: number;
}

export interface HandRunResults {
  run: string;
  hand: string | null;
  rig: string | null;
  started: string | null;
  poses: number;
  min_span: number | null; // share of a joint's range the motor must have covered to be measured
  joint_ranges: string | null; // the hand's joint_ranges.yaml the run's ranges became (null unless it succeeded)
  staged?: string | null; // the run's own copy of its ranges (proposed/joint_ranges.yaml)
  gone: string[]; // joints the hand's joint_ranges.yaml held before and no longer does (model range again)
  joints: Record<
    string,
    {
      old: [number, number]; // in force before the run
      new: [number, number]; // the measured one (the old one when not measured)
      measured: boolean; // fitted with enough coverage and recorded
      rejected: string | null; // why a fitted joint was left out (its fit is not a range)
      uncalibrated: boolean; // the joint had no calibration to fit under
      n: number;
      rms: number;
      t_span: [number, number] | null;
    }
  >;
  accuracy: HeldOutAccuracy | null;
  outcome?: RunOutcome;
  drift?: RunDrift | null;
}

/** A map's report on the held-out poses (hand_study.scoring.summary). */
export interface HeldOutReport {
  poses: number; // poses with a value
  values: number;
  rms: number | null;
  median: number | null; // of |error|
  max: number | null;
  range95: [number, number] | null; // of the RMS, the poses resampled
  joints: Record<string, { n: number; rms: number; median: number; max: number; range95: [number, number] }>;
}

/** The measurement's held-out accuracy and what it wrote (proposed/accuracy.json, quick.check). */
export interface HeldOutAccuracy {
  n: number;
  n_all: number;
  planned?: number; // held-out poses planned
  before: Record<string, ErrorStats | null>; // the board's ranges, per joint and "all"
  after: Record<string, ErrorStats | null>; // the ranges written
  report?: { board: HeldOutReport; fit: HeldOutReport; chosen: HeldOutReport };
  kept?: Record<string, string>; // joints that keep the board's range, and why
  verdict?: "ok" | "warn" | "fail";
  why?: string | null;
  joint_warn?: Record<string, { rms: number; level: number }>; // above the joint's own warn level (the verdict unchanged)
  rules?: { min_poses: number; warn_rms: number; fail_rms: number; clearly_worse: number; min_effect: number };
}

/** One joint of the check after a write (hand_study.scoring.check_joints). */
export interface CheckJoint {
  n: number; // values paired with the measurement's (the same poses)
  n_check?: number; // values the check has
  rms: number | null; // this look's RMS (the latest, when it was checked again)
  reference: number | null; // the measurement's own RMS on the same poses, with the ranges it wrote
  margin: number;
  limit?: number;
  state: "pass" | "fail" | "not measured" | "no reference";
  why?: string;
  first?: CheckJoint; // its first look, when it was checked again
}

/** The camera check after a measurement (run_hand.check_results): accuracy with the ranges in force. */
export interface CheckResults {
  check: string; // its run folder
  run?: string; // in the one button's step result: the run folder too
  calibration?: string | null; // the calibration it was scored under (check.json's own "run")
  of: string | null; // the measurement it checked
  started: string | null;
  n: number; // poses solved well
  n_all: number;
  poses: number; // poses taken
  min_solved: number; // fewer solved well: the check fails (all of them)
  ok: boolean;
  unsolved?: string[]; // poses not solved well, after their retakes
  attempts?: Record<string, number>; // how often each pose was taken (a retake for one not solved well)
  accuracy: Record<string, ErrorStats | null>; // per joint, and "all"
  measured_after: Record<string, ErrorStats | null> | null; // the measurement's held-out accuracy, the ranges written
  differs: string[]; // joints in force otherwise than measured
  joints?: Record<string, CheckJoint>; // per joint against the measurement's RMS on the same poses plus its margin
  failed?: string[]; // over their limit (twice, when checked again)
  not_measured?: string[]; // the check could not tell: named, never failed
  recheck?: { joints: string[]; passed: string[]; not_measured?: string[]; n: number; poses: number } | null;
  outcome?: RunOutcome;
}

export type ChainStepName = "calibrate" | "measure" | "write" | "check";

export interface ChainStep {
  name: ChainStepName;
  label: string;
  state: "todo" | "running" | "done" | "skipped" | "failed" | "stopped";
  reason: string | null;
  result?: Record<string, unknown> | null;
  started: number | null;
  ended: number | null;
}

/** What the pop-up at the end of the one button shows (visual_calibration.chain_summary). */
export interface ChainSummary {
  verdict: "pass" | "fail" | "stopped" | "not_written"; // not_written: measured and checked, the board not written
  failed_step: ChainStepName | null;
  reason: string | null;
  next: string;
  results: HandRunResults | null;
  missing: string[];
  recorded: string[];
  board: Partial<BoardWriteResult> & { state: ChainStep["state"]; reason: string | null };
  check: Partial<CheckResults> & { state: ChainStep["state"]; reason: string | null };
}

/** The one button: calibrate, measure, write, check (orca_ui.hand.hand_chain). */
export interface HandChain {
  // stopping: Stop or E-STOP asked, the steps not ended yet (`stopped` says why); done, failed
  // and stopped come with `summary` and `ended`, never before
  state: "idle" | "running" | "stopping" | "done" | "failed" | "stopped";
  hand?: string;
  started?: number;
  ended?: number | null; // set once its summary is made
  step?: ChainStepName | null;
  stopped?: string | null;
  failed_step?: ChainStepName | null;
  reason?: string | null;
  steps?: ChainStep[];
  summary?: ChainSummary | null;
}

export type RigChainStepName = "cameras" | "light" | "camera_sweep" | "rotation_sweep" | "save";

export interface RigChainStep {
  name: RigChainStepName;
  label: string;
  state: "todo" | "running" | "done" | "failed" | "skipped" | "stopped";
  reason: string | null;
  result?: Record<string, unknown> | null;
  started: number | null;
  ended: number | null;
}

/** The save gate of a rig calibration (visual_calibration.save_gate): the overall fit, each camera's
 * precision (null where it is not finite), what blocks saving and what only warns. */
export interface RigGate {
  verdict?: "ok" | "warn" | "block";
  fit_px: number | null;
  blocks?: string[];
  warnings?: string[];
  precision: Record<string, { mm: number | null; deg: number | null }> | null;
  retake?: { photo: string; px: number }[];
}

export interface RigChainSummary {
  verdict: "saved" | "saved_with_warning" | "not_saved" | "failed" | "stopped";
  next: string;
  gate?: RigGate | null;
}

/** The rig's cameras as the backend holds them (GET /cameras, rig_cameras.status; opens nothing):
 * `stale` a capture's trouble not yet healed, `lost` a camera closed until it is found again,
 * `note` what was last done about it. */
export interface CamerasState {
  cameras: {
    name: string;
    stale?: string | null;
    lost?: { since: string; why: string } | null;
    note?: string | null;
  }[];
  checked?: boolean;
  mock?: boolean;
}

/** The rig's one button: cameras, light, camera sweep, rotation sweep, save (shaped like the hand's). */
export interface RigChain {
  state: HandChain["state"]; // the same chain as the hand's (stopping, then the end with its summary)
  started?: number;
  ended?: number | null;
  step?: RigChainStepName | null;
  stopped?: string | null;
  failed_step?: RigChainStepName | null;
  reason?: string | null;
  summary?: RigChainSummary | null;
  steps?: RigChainStep[];
  progress?: { phase?: string; stop?: number; of?: number; angle?: number | null } | null;
}

/** What the board_write operation reports. */
export interface BoardWriteResult {
  hand: string;
  written: boolean;
  reason: string | null;
  sequence: number | null;
  file_ranges: string[];
  confirmed: boolean;
  newer_on_board: string | null; // the board's ranges were measured later: refused, or replaced on request
  board: { sequence: number; serial: string | null; ranges: string[]; ranges_measured_at: string | null } | null;
}

/** One check of orca_core's rig doctor (visual_calibration/doctor.py). */
export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "error";
  detail: string;
  fix: string | null;
}

export interface Doctor {
  ok: boolean; // no check is an error
  checks: DoctorCheck[];
}

export interface BoardWriter {
  available: boolean;
  tool: string | null;
  reason: string | null;
  looked_in?: string; // where the orca_firmware checkout was looked for, when none was found
  hand?: string; // the connected hand, when it has a board
  allowed?: boolean; // its ranges come from a successful measurement of it
  why_not?: string | null;
  board?: {
    known: boolean; // what the board held was read when the hand connected (or last written)
    // where that comes from: read at this connect, written since, the copy last read (board.bin, from
    // copy_from), or a store that could not be read at connect (its ranges the copy's, if any)
    source: "connect" | "written" | "copy" | "unreadable" | null;
    copy_from: string | null;
    ranges_measured_at: string | null;
    ranges_chosen_at?: string | null; // when the board's ranges were last chosen (section 17, else measured)
    ranges: string[];
    file_measured_at: string | null;
    file_ranges: string[];
    newer_than_file: boolean;
  };
}

const BASE = "/api/visual-calibration";

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(BASE + path, init);
  if (!response.ok) {
    let detail = response.statusText;
    try {
      detail = (await response.json()).detail ?? detail;
    } catch {
      /* keep statusText */
    }
    noteMissing(response, detail);
    throw new Error(detail);
  }
  return response.json() as Promise<T>;
}

const json = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export const visualApi = {
  lut: () => call<LutState>("/lut"),
  lutCommand: (angles: Record<string, number>, useLut: boolean) =>
    call<LutCommand>("/lut/command", json({ angles, use_lut: useLut })),
  rig: () => call<RigInfo>("/rig"),
  sessions: () => call<SessionListItem[]>("/sessions"),
  session: (id: string) => call<Session>(`/sessions/${id}`),
  createSession: (step: SessionKind, handTurned = false) =>
    call<Session>("/sessions", json({ step, hand_turned: handTurned })),
  capture: (id: string, stop: number) =>
    call<Captured>(`/sessions/${id}/capture?stop=${stop}`, { method: "POST" }),
  cameraPreflight: (tiles: boolean) =>
    call<CameraPreflight>("/cameras/preflight", json({ tiles })),
  cameras: () => call<CamerasState>("/cameras"),
  tiles: (cameras: string[]) =>
    call<Record<string, LiveTiles>>(`/cameras/tiles?cameras=${encodeURIComponent(cameras.join(","))}`),
  solve: (id: string) =>
    call<Session>(`/sessions/${id}/solve`, { method: "POST" }),
  apply: (id: string) =>
    call<{ path: string; gate?: RigGate | null; camera_settings?: string | null }>(`/sessions/${id}/apply`, { method: "POST" }),
  turntable: () => call<Turntable>("/turntable"),
  // The torque is off whenever the plate stops; hold: only a sweep's (or a capture's) stop keeps it
  // on, and the server drops it soon if no next move comes. operator: the operator's own click (a
  // manual move, home, park, connect or calibrate, a sweep's first request, a start), as the plate's
  // estop_count the page saw at the click: it clears an E-STOP's latch on the plate, unless an
  // E-STOP came after the click (409). Never for a step a loop or an effect takes by itself.
  connect: (torque = false, operator?: number) =>
    call<Turntable>("/turntable/connect", json({ torque, operator })),
  torqueOff: () => call<Turntable>("/turntable/torque-off", { method: "POST" }),
  home: (hold = false, operator?: number) => call<Turntable>("/turntable/home", json({ hold, operator })),
  move: (angle: number, hold = false, operator?: number) =>
    call<Turntable>("/turntable/move", json({ angle, hold, operator })),
  calibrateMotor: (operator?: number) =>
    call<Turntable & { calibration: MotorCalibration }>("/turntable/calibrate", json({ operator })),
  release: () => call<Turntable>("/turntable/release", { method: "POST" }),
  overlay: (angle: number, rotation: number, camera = "a") =>
    call<ModelOverlay>(
      `/overlay?angle=${angle}&rotation=${rotation}&camera=${encodeURIComponent(camera)}`,
    ),
  status: () => call<CalStatus>("/status"),
  cameraCheck: () => call<CameraControls>("/camera/uvc"),
  liveFit: (
    frame: Blob,
    angle: number,
    joints: Record<string, number>,
    source: string,
    solveJoints = false,
    search = false,
  ) =>
    call<LiveFit>(
      `/live-fit/frame?angle=${angle}&source=${encodeURIComponent(source)}&joints=${encodeURIComponent(JSON.stringify(joints))}&solve_joints=${solveJoints}&search=${search}`,
      { method: "POST", body: frame },
    ),
  liveFitKeepView: () =>
    call<{ views: number }>("/live-fit/keep-view", { method: "POST" }),
  liveFitClearViews: () =>
    call<{ views: number }>("/live-fit/clear-views", { method: "POST" }),
  liveFitReset: () =>
    call<{ ok: boolean }>("/live-fit/reset", { method: "POST" }),
  liveFitFreeze: () =>
    call<{ path: string }>("/live-fit/freeze", { method: "POST" }),
  cameraSet: () => call<CameraControls>("/camera/uvc", { method: "POST" }),
  twin: () => call<TwinInfo>("/twin"),
  rigPresence: () => call<RigPresence>("/rig/presence"),
  rigScan: () => call<RigPresence>("/rig/scan", { method: "POST" }),
  park: (operator?: number) => call<Turntable>("/turntable/park", json({ operator })),
  handRun: () => call<HandRun>("/hand-run"),
  handRunStart: (dry = false, check = false, operator?: number) =>
    call<HandRun>("/hand-run/start", json({ dry, check, operator })),
  handCheck: () =>
    call<{ hand: string; measured: string | null; check: CheckResults | null }>("/hand-run/check"),
  handChain: () => call<HandChain>("/hand-chain"),
  handChainStart: (operator?: number) => call<HandChain>("/hand-chain/start", json({ operator })),
  handChainStop: () => call<HandChain>("/hand-chain/stop", { method: "POST" }),
  handRunStop: () => call<HandRun>("/hand-run/stop", { method: "POST" }),
  /** The rig's one button, or null on a console without it (a 404, or the page's own HTML). */
  rigChain: async (): Promise<RigChain | null> => {
    const r = await fetch(`${BASE}/rig-chain`);
    if (r.status === 404 || !(r.headers.get("content-type") ?? "").includes("json")) return null;
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail ?? r.statusText);
    return r.json() as Promise<RigChain>;
  },
  rigChainStart: (operator?: number) => call<RigChain>("/rig-chain/start", json({ operator })),
  rigChainStop: () => call<RigChain>("/rig-chain/stop", { method: "POST" }),
  handRunResults: () =>
    call<{ hand: string; latest: string | null; results: HandRunResults | null }>("/hand-run/results"),
  boardWriter: () => call<BoardWriter>("/board-write"),
  doctor: () => call<Doctor>("/doctor"),
  rigStatus: () => call<RigStatus>("/rig-check"),
  rigCheck: () => call<RigStatus>("/rig-check", { method: "POST" }),
  twinState: (angle?: number) =>
    call<TwinState>(
      `/twin/state${angle === undefined ? "" : `?angle=${angle}`}`,
    ),
};

/** The cameras' live views from the backend, MJPEG, every camera in one response (the page never opens a camera). */
export const cameraStreamUrl = (cameras: string[]) =>
  `${BASE}/cameras/stream.mjpg?cameras=${encodeURIComponent(cameras.join(","))}`;

/** The hand run's newest photo from `camera`; `key` changes with the photo. */
export const handRunPhotoUrl = (camera: string, key: string) =>
  `${BASE}/hand-run/photo/${encodeURIComponent(camera)}.jpg?k=${encodeURIComponent(key)}`;

export const twinTileUrl = (name: string) =>
  `${BASE}/twin/tiles/${encodeURIComponent(name)}.png`;

export const twinFileUrl = (name: string) =>
  `${BASE}/twin/files/${encodeURIComponent(name)}`;

/** A live frame (unrotated, as the camera sends it), scaled so its long side is at most maxSide. */
export function grabFrame(
  frame: ImageBitmap,
  type: "image/png" | "image/jpeg",
  maxSide = Infinity,
): Promise<Blob> {
  const scale = Math.min(1, maxSide / Math.max(frame.width, frame.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(frame.width * scale);
  canvas.height = Math.round(frame.height * scale);
  canvas.getContext("2d")!.drawImage(frame, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("could not grab a frame"))),
      type,
      0.9,
    ),
  );
}

// Thin fetch wrappers over the REST API. Errors carry the backend's detail.

import type { BendCampaign, BendCampaignInfo, BendLane, BendPlan, BendRun } from '../bend/bendTypes'
import type {
  MotorConfigSchema,
  MotorConfigValues,
  MotorConfigWriteResult,
  BusBaudInfo,
  ChangelogDoc,
  BusBaudResult,
  BoardsInfo,
  DemoEntry,
  DirectMotorSnapshot,
  FingerPresets,
  FingerCycleReport,
  FingerPose,
  FingerSetupStored,
  HandInfo,
  HandStoreInfo,
  ModelMetadata,
  MotorModelInfo,
  ModelsInfo,
  OperationLogPayload,
  OperationSnapshot,
  HangCalibration,
  HangHistory,
  LoadHistory,
  LoadSetupStored,
  ThermalHistory,
  ThermalSetupStored,
  PortInfo,
  PoseEntry,
  Stats,
  StatusSnapshot,
  TactileMode,
  TaxelGeometry,
  TeleopCamera,
  TeleopSnapshot,
  TeleopSourceId,
  TeleopSourcesInfo,
  TrajectoryData,
  TensionSweeps,
  TravelBaselines,
  TrajectoryEntry,
  ServoGains,
  PoseSource,
  ServoGainsMap,
  ServoProfile,
  ServoLimits,
  ServoProfileMap,
  ControlState,
} from './types'
import type { ManualEntry, StrengthCampaign, StrengthPlan, StrengthView, Verdict } from '../strength/types'

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init)
  if (!response.ok) {
    let detail = response.statusText
    try {
      const body = await response.json()
      detail = body.detail ?? JSON.stringify(body)
    } catch {
      /* keep statusText */
    }
    throw new ApiError(response.status, detail)
  }
  return response.json() as Promise<T>
}

function post<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

function put<T>(path: string, body: unknown): Promise<T> {
  return request<T>(path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function del<T>(path: string): Promise<T> {
  return request<T>(path, { method: 'DELETE' })
}

export const api = {
  status: () => request<StatusSnapshot>('/api/status'),
  handInfo: () => request<HandInfo>('/api/hand/info'),
  stats: () => request<Stats>('/api/stats'),
  changelog: () => request<ChangelogDoc>('/api/changelog'),
  changelogSeen: (dismissed: boolean) =>
    post<ChangelogDoc>('/api/changelog/seen', { dismissed }),
  ports: () => request<PortInfo[]>('/api/ports'),
  taxelGeometry: () => request<TaxelGeometry>('/api/tactile/geometry'),
  // Re-arm the probes for declared hardware this session did not get. Keeps
  // the session up, unlike reconnect.
  rescan: () =>
    post<{ ok: boolean; status: StatusSnapshot }>('/api/rescan'),
  reconnect: () => post<{ status: StatusSnapshot }>('/api/reconnect'),
  // Bench only: adopt a motor set (a bus scan's answer, each bus id with the
  // number the operator gives it) and reconnect.
  benchMotors: (motors: { id: number; number: number }[]) =>
    post<{
      motors: { id: number; number: number }[]
      changed: boolean
      status: StatusSnapshot
    }>('/api/bench/motors', { motors }),
  strengthCampaigns: () =>
    request<{ campaigns: { id: string; name: string; created: string; hand: StrengthCampaign['hand'] }[] }>(
      '/api/strength/campaigns',
    ),
  createStrengthCampaign: (name: string) => post<StrengthView>('/api/strength/campaigns', { name }),
  strengthCampaign: (id: string) => request<StrengthView>(`/api/strength/campaigns/${id}`),
  updateStrengthCampaign: (
    id: string,
    body: {
      name?: string
      notes?: string
      plan?: Partial<StrengthPlan>
      manual?: Record<string, ManualEntry | null>
      marked?: Record<string, 'done' | 'skipped' | null>
    },
  ) => put<StrengthView>(`/api/strength/campaigns/${id}`, body),
  updateStrengthAttempt: (
    id: string,
    attempt: string,
    body: {
      verdict?: Verdict | null
      override?: Verdict | null
      measured_g?: number | null
      heat_fail?: boolean
      confirmed?: boolean
      note?: string
      excluded?: boolean
    },
  ) =>
    request<StrengthView>(`/api/strength/campaigns/${id}/attempts/${attempt}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  // Bench only: drive the bench's loose motors or the whole hand; reconnects.
  benchTarget: (target: 'motors' | 'hand') =>
    post<{ target: 'motors' | 'hand'; status: StatusSnapshot }>('/api/bench/target', { target }),
  // Closes the session and holds the ports free; only reconnect() lifts it.
  disconnect: () => post<{ status: StatusSnapshot }>('/api/disconnect'),
  // Ends and erases the program the board runs by itself, then reconnects.
  boardRunStop: () => post<{ status: StatusSnapshot }>('/api/board-run/stop'),

  // Scans free serial ports on the backend, so it can take a moment.
  boards: () => request<BoardsInfo>('/api/boards'),
  // device null hands the choice back to "first board to answer".
  selectBoard: (device: string | null) =>
    post<BoardsInfo>('/api/board/select', { device }),
  // Runs the connected hand as this version for the session; null = the board's.
  setHardwareVersion: (version: number | null) =>
    post<StatusSnapshot>('/api/hardware_version', { version }),
  setHandNickname: (nickname: string | null) =>
    post<HandStoreInfo>('/api/hand/nickname', { nickname }),
  // Both reconnect the hand on the calibration they put in force.
  restorePreviousCalibration: () =>
    post<{ written: string }>('/api/hand/calibration/restore_previous'),
  boardCalibration: (choice: 'use_board' | 'keep_session' | 'keep_until_change') =>
    post<{ written: string | null }>('/api/hand/calibration/board', { choice }),
  dismissLegacyFiles: () => post<HandStoreInfo>('/api/hand/legacy_files/dismiss'),
  // Hold (torque on) or release one motor; the torque flag is on while any is held.
  motorTorque: (id: number, enabled: boolean) =>
    post<{ motor: number; held: boolean; held_motors: number[] }>(
      `/api/motors/${id}/torque`,
      { enabled },
    ),
  // Clears a latched hardware error. The motor's torque is restored if the hand has torque.
  rebootMotor: (id: number) =>
    post<{
      motor: number
      joint: string | null
      // null: the motor did not answer the read-back after the reboot.
      cleared: boolean | null
      read_back: boolean
      hw_error_flags: string[] | null
    }>(`/api/motors/${id}/reboot`),

  // Read straight off the motors: gains are RAM and a power cycle clears
  // them, so what was last typed is not evidence of what they hold.
  servoGains: () =>
    // gain_max is the family's register width, reported rather than assumed:
    // X-series gains are two bytes, HLS gains one.
    request<{ gains: ServoGainsMap; gain_max: number | null; persisted?: boolean }>(
      '/api/motors/gains',
    ),
  // Omitted fields are left alone on the motor.
  setServoGains: (id: number, gains: Partial<ServoGains>) =>
    post<{ gains: ServoGainsMap; persisted?: boolean }>(`/api/motors/${id}/gains`, gains),
  setBatchServoGains: (
    gains: Partial<ServoGains> & { motor_ids?: number[] | null },
  ) =>
    post<{ gains: ServoGainsMap; gain_max: number | null; persisted?: boolean }>(
      '/api/motors/gains',
      gains,
    ),
  clearSavedServoGains: () =>
    del<{ ok: boolean; persisted: boolean }>('/api/motors/gains'),

  servoProfile: () =>
    request<{ profile: ServoProfileMap; limits?: ServoLimits }>(
      '/api/motors/profile',
    ),
  setServoProfile: (id: number, profile: Partial<ServoProfile>) =>
    post<{ profile: ServoProfileMap }>(`/api/motors/${id}/profile`, profile),

  motorConfigSchema: () =>
    request<MotorConfigSchema>('/api/motors/config/schema'),
  motorConfigTakenIds: () =>
    request<{ ids: number[] }>('/api/motors/config/taken-ids'),
  motorConfigRead: (id: number) =>
    request<MotorConfigValues>(`/api/motors/${id}/config`),
  motorConfigWrite: (id: number, key: string, value: number) =>
    post<MotorConfigWriteResult>(`/api/motors/${id}/config`, { key, value }),
  busBaud: () => request<BusBaudInfo>('/api/motors/bus/baud'),
  setBusBaud: (baud_rate: number) =>
    post<BusBaudResult>('/api/motors/bus/baud', { baud_rate }),

  models: () => request<ModelsInfo>('/api/models'),
  // name null hands the choice back to hardware detection.
  selectModel: (name: string | null, version?: string | null) =>
    post<ModelsInfo>('/api/model/select', { name, version: version ?? null }),

  sweeps: () => request<TensionSweeps>('/api/sweeps'),
  sweepReference: (name: string | null) =>
    post<{ reference: string | null }>('/api/sweeps/reference', { name }),
  baselines: () => request<TravelBaselines>('/api/baselines'),
  operation: () =>
    request<{ operation: OperationSnapshot | null }>('/api/operation'),
  operationLog: () => request<OperationLogPayload>('/api/operation/log'),
  operationStart: (kind: string, params: Record<string, unknown> = {}) =>
    post<{ operation: OperationSnapshot }>(`/api/operation/${kind}/start`, {
      params,
    }),
  operationStop: () =>
    post<{ ok: boolean; stopped: boolean }>('/api/operation/stop'),
  operationPause: () => post<{ ok: boolean }>('/api/operation/pause'),
  operationResume: () => post<{ ok: boolean }>('/api/operation/resume'),
  operationInput: (value: string) =>
    post<{ ok: boolean }>('/api/operation/input', { value }),
  fingerSetup: () => request<FingerSetupStored>('/api/fingers/setup'),
  saveFingerSetup: (body: Partial<FingerSetupStored>) =>
    request<FingerSetupStored>('/api/fingers/setup', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  fingerPresets: () => request<FingerPresets>('/api/fingers/presets'),
  saveFingerPreset: (name: string) =>
    request<FingerPresets>(`/api/fingers/presets/${encodeURIComponent(name)}`, { method: 'PUT' }),
  loadFingerPreset: (name: string) =>
    post<FingerSetupStored>(`/api/fingers/presets/${encodeURIComponent(name)}/load`),
  deleteFingerPreset: (name: string) =>
    request<FingerPresets>(`/api/fingers/presets/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  // Only while finger control is engaged (409 otherwise).
  // Walk the engaged run through poses; a slider target ends the cycle.
  fingerCycle: (poses: FingerPose[], cycles: number, dwellS: number, speedDegS?: number, skip?: string[]) =>
    post<FingerCycleReport>('/api/fingers/cycle', {
      poses,
      cycles,
      dwell_s: dwellS,
      speed_deg_s: speedDegS ?? null,
      skip: skip ?? null,
    }),
  fingerCycleSkip: (joints: string[]) =>
    put<{ skip: string[] }>('/api/fingers/cycle/skip', { joints }),
  fingerCycleStop: () => request<{ stopped: boolean }>('/api/fingers/cycle', { method: 'DELETE' }),
  fingerTargets: (targets: Record<string, number>, speedDegS?: number) =>
    post<{ targets: Record<string, number>; speed_deg_s: number }>('/api/fingers/targets', {
      targets,
      speed_deg_s: speedDegS ?? null,
    }),
  loadHistory: () => request<LoadHistory>('/api/load/history'),
  hangHistory: () => request<HangHistory>('/api/hang/history'),
  hangCalibration: () => request<HangCalibration>('/api/hang/calibration'),
  // Without massKg, every point of that motor.
  deleteHangCalibration: (motorId: number, massKg?: number) =>
    request<HangCalibration>(
      `/api/hang/calibration/${motorId}${massKg === undefined ? '' : `?mass_kg=${massKg}`}`,
      { method: 'DELETE' },
    ),
  bendCampaigns: () =>
    request<{ campaigns: BendCampaignInfo[]; root: string; default_root: string }>('/api/bend/campaigns'),
  bendCampaign: (id: string) => request<{ campaign: BendCampaign; runs: BendRun[] }>(`/api/bend/campaigns/${id}`),
  createBendCampaign: (body: { name: string; lanes?: BendLane[]; plan?: Partial<BendPlan>; notes?: string }) =>
    post<BendCampaign>('/api/bend/campaigns', body),
  updateBendCampaign: (id: string, body: Partial<Pick<BendCampaign, 'name' | 'notes' | 'lanes' | 'plan' | 'skipped'>>) =>
    put<BendCampaign>(`/api/bend/campaigns/${id}`, body),
  // Moves the folder to _trash beside the campaigns; nothing is erased.
  deleteBendCampaign: (id: string) => del<{ ok: boolean }>(`/api/bend/campaigns/${id}`),
  updateBendRun: (id: string, runId: string, body: { ignored?: boolean; notes?: string }) =>
    request<BendRun>(`/api/bend/campaigns/${id}/runs/${runId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  deleteBendRun: (id: string, runId: string) => del<{ ok: boolean }>(`/api/bend/campaigns/${id}/runs/${runId}`),
  revealBendCampaign: (id: string) => post<{ dir: string }>(`/api/bend/campaigns/${id}/reveal`),
  setBendRoot: (root: string) => put<{ root: string; default_root: string }>('/api/bend/settings', { root }),
  loadSetup: () => request<LoadSetupStored>('/api/load/setup'),
  saveLoadSetup: (body: Partial<LoadSetupStored>) =>
    request<LoadSetupStored>('/api/load/setup', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  thermalHistory: () => request<ThermalHistory>('/api/thermal/history'),
  thermalSetup: () => request<ThermalSetupStored>('/api/thermal/setup'),
  saveThermalSetup: (body: Partial<ThermalSetupStored>) =>
    request<ThermalSetupStored>('/api/thermal/setup', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  // Never raises server-side; always 200 with a report of what was actioned.
  quit: () => post<{ ok: boolean }>('/api/quit'),
  estop: () =>
    post<{ ok: boolean; report: Record<string, unknown> }>('/api/estop'),

  motorsHoldingDismiss: () => post<{ ok: boolean }>('/api/motors-holding/dismiss'),

  torqueEnable: () =>
    post<{ seed: Record<string, number> }>('/api/torque/enable'),
  torqueDisable: () => post('/api/torque/disable'),
  jointsTarget: (angles: Record<string, number>) =>
    post('/api/joints/target', { angles }),
  jointsNeutral: () => post('/api/joints/neutral'),
  saveJointsNeutral: (angles?: Record<string, number>) =>
    put<HandInfo>('/api/joints/neutral', angles ? { angles } : {}),
  resetJointsNeutral: () => del<HandInfo>('/api/joints/neutral'),
  jointsZero: () => post('/api/joints/zero'),
  // joints omitted = every loop-controlled joint; a joint list writes
  // exactly those and leaves the rest as they are.
  setGains: (gains: {
    kp: number
    ki: number
    correction_max_deg: number
    joints?: string[]
  }) => post('/api/control/gains', gains),
  // Restore the config gains; joints omitted = every loop-controlled joint.
  resetGains: (joints?: string[]) =>
    post('/api/control/gains/reset', { joints: joints ?? null }),
  setMaxCurrent: (ma: number) => post('/api/control/max_current', { ma }),
  // Omitted fields are left alone. thermal_unlimited clears the thermal
  // budget, which cannot be expressed as a number.
  setFaultBudgets: (body: {
    report_after_reboots?: number
    giveup_after_reboots?: number
    thermal_giveup_after_reboots?: number
    thermal_unlimited?: boolean
    thermal_clear_margin_c?: number
    thermal_hold_all?: boolean
  }) => post('/api/control/fault_budgets', body),
  setPoseSource: (mode: PoseSource) =>
    post<{ control: ControlState }>('/api/control/pose_source', { mode }),
  rebase: () => post('/api/control/rebase'),

  motorsDirect: () => request<DirectMotorSnapshot>('/api/motors/direct'),
  motorsDirectMode: (enabled: boolean) =>
    post<{ direct_mode: boolean }>('/api/motors/direct/mode', { enabled }),
  // Bench range finding: loosen one motor so a human can turn it, then
  // record the two ends they found.
  motorsDirectTorque: (id: number, enabled: boolean) =>
    post<{ id: number; torque_enabled: boolean }>('/api/motors/direct/torque', {
      id,
      enabled,
    }),
  motorsDirectRange: (id: number, low: number | null, high: number | null) =>
    post<{ id: number; range_rad: [number, number] | null }>(
      '/api/motors/direct/range',
      { id, low, high },
    ),
  motorsModels: () =>
    request<{ models: MotorModelInfo[] }>('/api/motors/models'),
  motorsDirectDeclare: (
    id: number,
    model: string | null,
    nickname: string | null,
  ) =>
    post<Record<string, unknown>>('/api/motors/direct/declare', {
      id,
      model,
      nickname,
    }),
  motorsDirectPoints: (id: number, points: number[] | null) =>
    post<{ id: number; points: number[] | null }>('/api/motors/direct/points', {
      id,
      points,
    }),
  motorsDirectPlay: (id: number, enabled: boolean) =>
    post<{ id: number; playing: boolean }>('/api/motors/direct/play', {
      id,
      enabled,
    }),
  motorsDirectPacing: (
    interp_steps: number,
    max_settle_ms: number | null,
    period_ms: number | null,
  ) =>
    post<{
      interp_steps: number
      max_settle_ms: number | null
      period_ms: number
    }>('/api/motors/direct/pacing', { interp_steps, max_settle_ms, period_ms }),
  motorsDirectPosition: (id: number, position: number) =>
    post<{ id: number; position: number; previous: number }>(
      '/api/motors/direct/position',
      { id, position },
    ),

  poses: () => request<{ poses: PoseEntry[] }>('/api/poses'),
  poseSave: (name: string, angles: Record<string, number>) =>
    put<{ ok: boolean }>(`/api/poses/${encodeURIComponent(name)}`, { angles }),
  poseDelete: (name: string) =>
    del<{ ok: boolean }>(`/api/poses/${encodeURIComponent(name)}`),
  poseApply: (name: string) =>
    post<{ name: string; angles: Record<string, number> }>(
      `/api/poses/${encodeURIComponent(name)}/apply`,
    ),
  // Saves the current MEASURED pose (needs encoders; 409 with reason if not).
  poseCapture: (name: string) =>
    post<{ name: string; angles: Record<string, number> }>(
      '/api/poses/capture',
      { name },
    ),

  trajectories: () =>
    request<{ trajectories: TrajectoryEntry[] }>('/api/trajectories'),
  trajectoryGet: (name: string) =>
    request<TrajectoryData>(`/api/trajectories/${encodeURIComponent(name)}`),
  trajectoryUpdate: (name: string, waypoints: number[][], saveAs?: string) =>
    put<{ ok: boolean; name: string; frames: number }>(
      `/api/trajectories/${encodeURIComponent(name)}`,
      { waypoints, save_as: saveAs ?? null },
    ),
  // Translate a joint waypoint recording into raw motor positions through the
  // calibrated joint<->motor map; saved as <name>_motor unless saveAs is given.
  trajectoryToMotor: (name: string, saveAs?: string) =>
    post<{ ok: boolean; name: string; frames: number }>(
      `/api/trajectories/${encodeURIComponent(name)}/to_motor`,
      { save_as: saveAs ?? null },
    ),
  trajectoryDelete: (name: string) =>
    del<{ ok: boolean }>(`/api/trajectories/${encodeURIComponent(name)}`),
  demos: () => request<{ demos: DemoEntry[] }>('/api/demos'),

  setTactileMode: (mode: TactileMode) => post('/api/tactile/mode', { mode }),
  zeroTactile: (numSamples = 100) =>
    post('/api/tactile/zero', { num_samples: numSamples }),
  clearTactileZero: () => post('/api/tactile/clear_zero'),

  teleopState: () => request<{ session: TeleopSnapshot }>('/api/teleop/state'),
  teleopSources: () => request<TeleopSourcesInfo>('/api/teleop/sources'),
  // Slow (probes each device through the streamer child); 409 mid-session.
  teleopScanCameras: () =>
    post<{ cameras: TeleopCamera[]; default_camera_index: number | null }>(
      '/api/teleop/cameras/scan',
    ),
  teleopLog: () => request<OperationLogPayload>('/api/teleop/log'),
  teleopStart: (
    source: TeleopSourceId,
    mode: 'managed' | 'external',
    config: Record<string, unknown> = {},
  ) =>
    post<{ session: TeleopSnapshot; token?: string }>('/api/teleop/start', {
      source,
      mode,
      config,
    }),
  teleopStop: () => post<{ ok: boolean; stopped: boolean }>('/api/teleop/stop'),
  teleopEngage: (rampS?: number) =>
    post<{ session: TeleopSnapshot }>(
      '/api/teleop/engage',
      rampS === undefined ? {} : { ramp_s: rampS },
    ),
  teleopDisengage: () =>
    post<{ session: TeleopSnapshot }>('/api/teleop/disengage'),
  teleopConfig: (config: Record<string, unknown>) =>
    post<{ config: Record<string, unknown> }>('/api/teleop/config', { config }),

  modelMetadata: () => request<ModelMetadata>('/api/model/metadata'),
  modelFingertips: () =>
    request<Record<string, FingertipEntry>>('/api/model/fingertips'),
  // Per-finger T_fingertip_sensor as row-major 4x4 (meters), from orca_core's
  // mesh-registered kinematics data.
  modelSensorMounts: () => request<SensorMounts>('/api/model/sensor_mounts'),
  mockJointSweep: (joint: string | null, periodS = 4.0) =>
    post<{ ok: boolean; sweeping: string | null }>('/api/mock/joint_sweep', {
      joint,
      period_s: periodS,
    }),
}

export interface FingertipEntry {
  link: string
  parent_link: string
  anchor: [number, number, number]
  distal_axis: string
}

export type SensorMounts = Record<string, { matrix: number[][] }>

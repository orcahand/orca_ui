// Thin fetch wrappers over the REST API. Errors carry the backend's detail.

import type { BendCampaign, BendCampaignInfo, BendLane, BendPlan, BendRun } from '../bend/bendTypes'
import type {
  BoardsInfo,
  EnduranceReportInfo,
  CalibrationRun,
  SensorFrameEntry,
  DemoEntry,
  DirectMotorSnapshot,
  FingerPresets,
  FingerCycleReport,
  FingerPose,
  FingerSetupStored,
  HandInfo,
  JointCalibrateResult,
  ModelMetadata,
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
  TeleopInstallState,
  TeleopSnapshot,
  TeleopSourceId,
  TeleopSourcesInfo,
  TrajectoryData,
  TrajectoryEntry,
  UsageSnapshot,
  EnduranceSnapshot,
  EnduranceTest,
  ServoGains,
  PoseSource,
  ServoGainsMap,
  ServoProfile,
  ServoProfileMap,
  ControlState,
} from './types'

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
  calibrationHistory: () =>
    request<{
      runs: CalibrationRun[]
      frame?: Record<string, SensorFrameEntry>
    }>('/api/calibration/history'),
  usageStats: () => request<UsageSnapshot>('/api/usage/stats'),
  usageNewSession: (label?: string) =>
    post<{ ok: boolean; id: string }>('/api/usage/session', { label }),
  usageRenameSession: (id: string, label: string) =>
    put<{ ok: boolean }>(`/api/usage/session/${encodeURIComponent(id)}`, {
      label,
    }),
  usageDeleteSession: (id: string) =>
    del<{ ok: boolean }>(`/api/usage/session/${encodeURIComponent(id)}`),
  usageReset: () => post<{ ok: boolean }>('/api/usage/reset'),
  endurance: () => request<EnduranceSnapshot>('/api/endurance'),
  enduranceTest: (id: string) =>
    request<EnduranceTest>(`/api/endurance/tests/${encodeURIComponent(id)}`),
  enduranceStart: (label?: string) =>
    post<EnduranceTest>('/api/endurance/tests', { label }),
  enduranceStop: (id: string) =>
    post<{ ok: boolean }>(`/api/endurance/tests/${encodeURIComponent(id)}/stop`),
  enduranceRename: (id: string, label: string) =>
    put<{ ok: boolean }>(`/api/endurance/tests/${encodeURIComponent(id)}`, {
      label,
    }),
  enduranceNote: (id: string, text: string) =>
    post<{ ok: boolean }>(`/api/endurance/tests/${encodeURIComponent(id)}/note`, {
      text,
    }),
  enduranceDelete: (id: string) =>
    del<{ ok: boolean }>(`/api/endurance/tests/${encodeURIComponent(id)}`),
  enduranceReport: (id: string) =>
    post<{ report: EnduranceReportInfo }>(
      `/api/endurance/tests/${encodeURIComponent(id)}/report`,
    ),
  stats: () => request<Stats>('/api/stats'),
  ports: () => request<PortInfo[]>('/api/ports'),
  taxelGeometry: () => request<TaxelGeometry>('/api/tactile/geometry'),
  reconnect: () => post<{ status: StatusSnapshot }>('/api/reconnect'),
  // Bench only: adopt a motor set (a bus scan's answer, each bus id with the
  // number the operator gives it) and reconnect.
  benchMotors: (motors: { id: number; number: number }[]) =>
    post<{
      motors: { id: number; number: number }[]
      changed: boolean
      status: StatusSnapshot
    }>('/api/bench/motors', { motors }),
  // Closes the session and holds the ports free; only reconnect() lifts it.
  disconnect: () => post<{ status: StatusSnapshot }>('/api/disconnect'),
  // Ends and erases the program the board runs by itself, then reconnects.
  boardRunStop: () => post<{ status: StatusSnapshot }>('/api/board-run/stop'),

  // Clears a latched hardware error. The motor returns with torque off.
  // Hold (torque on) or release one motor; the torque flag is on while any is held.
  motorTorque: (id: number, enabled: boolean) =>
    post<{ motor: number; held: boolean; held_motors: number[] }>(
      `/api/motors/${id}/torque`,
      { enabled },
    ),
  rebootMotor: (id: number) =>
    post<{
      motor: number
      joint: string | null
      cleared: boolean
      hw_error_flags: string[] | null
    }>(`/api/motors/${id}/reboot`),

  // Read straight off the motors: gains are RAM and a power cycle clears
  // them, so what was last typed is not evidence of what they hold.
  servoGains: () =>
    request<{ gains: ServoGainsMap }>('/api/motors/gains'),
  // Omitted fields are left alone on the motor.
  setServoGains: (id: number, gains: Partial<ServoGains>) =>
    post<{ gains: ServoGainsMap }>(`/api/motors/${id}/gains`, gains),

  servoProfile: () =>
    request<{ profile: ServoProfileMap }>('/api/motors/profile'),
  setServoProfile: (id: number, profile: Partial<ServoProfile>) =>
    post<{ profile: ServoProfileMap }>(`/api/motors/${id}/profile`, profile),

  // Scans free serial ports on the backend, so it can take a moment.
  boards: () => request<BoardsInfo>('/api/boards'),
  // device null hands the choice back to "first board to answer".
  selectBoard: (device: string | null) =>
    post<BoardsInfo>('/api/board/select', { device }),
  models: () => request<ModelsInfo>('/api/models'),
  // name null hands the choice back to hardware detection.
  selectModel: (name: string | null, version?: string | null) =>
    post<ModelsInfo>('/api/model/select', { name, version: version ?? null }),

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

  torqueEnable: () =>
    post<{ seed: Record<string, number> }>('/api/torque/enable'),
  torqueDisable: () => post('/api/torque/disable'),
  jointsTarget: (angles: Record<string, number>) =>
    post('/api/joints/target', { angles }),
  jointsNeutral: () => post('/api/joints/neutral'),
  // Manual joint-sensor calibration: the joint sits at angleDeg right now
  // (operator-verified against the 3D model); re-anchor its encoder there.
  jointCalibrate: (joint: string, angleDeg: number) =>
    post<JointCalibrateResult>('/api/joints/calibrate', {
      joint,
      angle_deg: angleDeg,
    }),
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
  setMaxTargetSpeed: (degS: number) =>
    post<{ control: ControlState }>('/api/control/max_target_speed', { deg_s: degS }),
  setPoseSource: (mode: PoseSource) =>
    post<{ control: ControlState }>('/api/control/pose_source', { mode }),
  rebase: () => post('/api/control/rebase'),
  setRomFrame: (mode: 'anchor' | 'centered') =>
    post<{ rom_frame: string; requires_reconnect: boolean }>(
      '/api/control/rom_frame',
      { mode },
    ),

  motorsDirect: () => request<DirectMotorSnapshot>('/api/motors/direct'),
  motorsDirectMode: (enabled: boolean) =>
    post<{ direct_mode: boolean }>('/api/motors/direct/mode', { enabled }),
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

  // Install works with teleop disabled — it is what makes teleop possible.
  teleopInstallState: (path?: string) =>
    request<TeleopInstallState>(
      '/api/teleop/install' +
        (path ? `?path=${encodeURIComponent(path)}` : ''),
    ),
  teleopInstallLog: () =>
    request<OperationLogPayload>('/api/teleop/install/log'),
  teleopInstall: (path?: string) =>
    post<TeleopInstallState>('/api/teleop/install', path ? { path } : {}),
  teleopInstallCancel: () =>
    post<{ ok: boolean }>('/api/teleop/install/cancel'),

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

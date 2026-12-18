"""Pydantic request bodies. Responses are plain dicts assembled by the
service layer (they double as WS payloads); these models exist to validate
what clients send."""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, Field


class JointTargets(BaseModel):
    angles: dict[str, float]


class NeutralPoseUpdate(BaseModel):
    angles: Optional[dict[str, float]] = None


class ChangelogSeenRequest(BaseModel):
    """Whether this release's notes should stay shut until the next one."""

    dismissed: bool


class HoldMotorRequest(BaseModel):
    """Hold (true) or release (false) one motor."""

    enabled: bool


class BenchMotorAssignment(BaseModel):
    """One bench motor: its bus id and the number the operator calls it."""

    id: int
    number: int


class BenchMotorsRequest(BaseModel):
    """The motor set the bench config should name (a bus scan's answer):
    either explicit assignments, or bare ids that keep their numbers."""

    motors: Optional[list[BenchMotorAssignment]] = None
    motor_ids: Optional[list[int]] = None


class FingerTargetsRequest(BaseModel):
    """Where the engaged finger run should glide to: fraction per joint name."""

    targets: dict[str, float]
    speed_deg_s: Optional[float] = None


class FingerPose(BaseModel):
    name: str
    targets: dict[str, float]


class FingerCycleRequest(BaseModel):
    """Poses the engaged finger run walks through, dwell_s at each once the
    joints have arrived, cycles times round (0: until stopped)."""

    poses: list[FingerPose]
    cycles: int = 0
    dwell_s: float = 0.5
    speed_deg_s: Optional[float] = None
    # Joints the cycle leaves where they are; their sliders stay live.
    skip: Optional[list[str]] = None


class FingerCycleSkipRequest(BaseModel):
    """Joints the cycle leaves alone, replacing the previous set."""

    joints: list[str]


class ModelSelectRequest(BaseModel):
    """Which hand config to run. ``name`` null hands the choice back to
    hardware detection; ``version`` defaults to the model's newest."""

    name: Optional[str] = None
    version: Optional[str] = None


class BoardSelectRequest(BaseModel):
    """Which board this console owns. ``device`` null returns the choice to
    first-to-answer; otherwise a device path from ``GET /api/boards``."""

    device: Optional[str] = None


class HardwareVersionRequest(BaseModel):
    """The hardware version to run the connected hand as for this session
    (200 = v2.0, 210 = v2.1, 211 = v2.1.1), or null for the board's."""

    version: Optional[int] = Field(default=None, ge=0, le=255)


class NicknameRequest(BaseModel):
    """A display name for the connected hand; null or empty removes it."""

    nickname: Optional[str] = Field(default=None, max_length=64)


class BoardCalibrationRequest(BaseModel):
    """Answer to "the board's calibration is newer": take it, keep this
    computer's until the next connect, or until either calibration changes."""

    choice: Literal["use_board", "keep_session", "keep_until_change"]


class TorqueRequest(BaseModel):
    # Reserved for future per-motor control; today torque toggles hand-wide.
    motor_ids: Optional[list[int]] = None


class GainsRequest(BaseModel):
    kp: float = Field(ge=0)
    ki: float = Field(ge=0)
    correction_max_deg: float = Field(gt=0)
    # null = every loop-controlled joint; a joint list writes exactly those.
    joints: Optional[list[str]] = None


class GainsResetRequest(BaseModel):
    """Restore the config gains; null joints = every loop-controlled joint."""

    joints: Optional[list[str]] = None


class MaxCurrentRequest(BaseModel):
    ma: int = Field(gt=0, le=2000)


class FaultBudgetsRequest(BaseModel):
    """Fault-recovery thresholds, per motor. Omitted fields are left alone.

    ``thermal_giveup_after_reboots`` accepts null, meaning never give up: a
    motor that has cooled can work again, and the wait is self-limiting.
    """

    report_after_reboots: Optional[int] = Field(default=None, ge=1, le=100)
    giveup_after_reboots: Optional[int] = Field(default=None, ge=1, le=100)
    thermal_giveup_after_reboots: Optional[int] = Field(default=None, ge=1,
                                                        le=100)
    thermal_unlimited: bool = False
    thermal_clear_margin_c: Optional[float] = Field(default=None, ge=1, le=60)
    # One hot motor takes the whole hand off torque, rather than only itself.
    thermal_hold_all: Optional[bool] = None


class ServoGainsRequest(BaseModel):
    """Servo position-PID and feedforward gains. Omitted fields are left as
    they are on the motor, so one gain can be nudged without restating the
    rest. Ranges match the X-series registers (unsigned 16-bit, and the
    e-manual's 0..16383 limit on the PID terms)."""

    kp: int | None = Field(default=None, ge=0, le=16383)
    ki: int | None = Field(default=None, ge=0, le=16383)
    kd: int | None = Field(default=None, ge=0, le=16383)
    ff_1st: int | None = Field(default=None, ge=0, le=16383)
    ff_2nd: int | None = Field(default=None, ge=0, le=16383)


class BatchServoGainsRequest(ServoGainsRequest):
    """Write the same servo PID/feedforward fields to ``motor_ids`` (or every
    motor on the hand when ``motor_ids`` is omitted) in one sync transaction."""

    motor_ids: list[int] | None = None


class ServoProfileRequest(BaseModel):
    """Trajectory limits in SI units. 0 disables a limit: no speed cap, or
    instantaneous acceleration. Omitted fields are left as they are."""

    velocity_rad_s: float | None = Field(default=None, ge=0, le=100)
    acceleration_rad_s2: float | None = Field(default=None, ge=0, le=10000)


class PoseSourceRequest(BaseModel):
    """Which stream the 3D model follows. "auto" tracks the torque state:
    motor estimate while limp, commanded targets once torqued."""

    mode: Literal["auto", "estimate", "target"]


class TactileModeRequest(BaseModel):
    mode: Literal["resultant", "taxels", "combined"]


class DirectMotorModeRequest(BaseModel):
    enabled: bool


class DirectMotorPositionRequest(BaseModel):
    id: int = Field(ge=0)
    position: float  # motor position in radians; step-clamped server-side


class MotorTorqueRequest(BaseModel):
    id: int = Field(ge=0)
    enabled: bool


class MotorRangeRequest(BaseModel):
    id: int = Field(ge=0)
    # Both None clears the range and puts the motor back on its full travel.
    low: float | None = None
    high: float | None = None


class MotorPointsRequest(BaseModel):
    id: int = Field(ge=0)
    # None or empty clears the recording.
    points: "list[float] | None" = None


class MotorPlaybackRequest(BaseModel):
    id: int = Field(ge=0)
    enabled: bool


class MotorDeclareRequest(BaseModel):
    id: int = Field(ge=0)
    model: "str | None" = None
    nickname: "str | None" = None


class ZeroRequest(BaseModel):
    num_samples: int = Field(default=100, ge=1, le=2000)


class SweepRequest(BaseModel):
    """Dev-only (mock): sweep one joint through its ROM; null joint stops."""

    joint: Optional[str] = None
    period_s: float = Field(default=4.0, gt=0.1, le=60)


class OperationStartRequest(BaseModel):
    """Per-kind parameters are validated by the operation itself (the set of
    kinds is registration-dependent: real vs mock)."""

    params: dict = Field(default_factory=dict)


class OperationInputRequest(BaseModel):
    """Answer to an operation parked in ``awaiting_input``."""

    value: str


class PoseSaveRequest(BaseModel):
    angles: dict[str, float]


class PoseCaptureRequest(BaseModel):
    name: str


class TeleopStartRequest(BaseModel):
    """Start a teleop session. ``managed`` spawns the orca_teleop streamer
    child; ``external`` just mints a token for a manually-launched one."""

    source: str
    mode: Literal["managed", "external"] = "managed"
    config: dict = Field(default_factory=dict)


class TeleopEngageRequest(BaseModel):
    ramp_s: Optional[float] = Field(default=None, ge=0, le=10)


class TeleopConfigRequest(BaseModel):
    """Partial config update, forwarded to the streamer child (recognized
    keys are filtered by the manager)."""

    config: dict = Field(default_factory=dict)


class TrajectoryToMotorRequest(BaseModel):
    """Translate a joint waypoint recording to motor space; ``save_as``
    names the copy (default: <name>_motor)."""

    save_as: Optional[str] = Field(
        default=None, max_length=64, pattern=r"^[A-Za-z0-9_\-]+$"
    )


class TrajectoryUpdateRequest(BaseModel):
    """Waypoint-editor save: full replacement waypoint list (row order =
    the recording's joint_ids). ``save_as`` writes a copy under a new name
    instead of overwriting."""

    waypoints: list[list[float]]
    save_as: Optional[str] = Field(
        default=None, max_length=64, pattern=r"^[A-Za-z0-9_\-]+$"
    )


class BenchPacingRequest(BaseModel):
    """How bench playback paces itself. Mirrors the trajectory player."""

    interp_steps: int = 1
    max_settle_ms: "int | None" = None
    period_ms: "int | None" = None


class MotorConfigWriteRequest(BaseModel):
    """One configuration register on one motor."""

    key: str
    value: int


class BusBaudRequest(BaseModel):
    """A new rate for every motor on the bus."""

    baud_rate: int


class BaselinePromoteRequest(BaseModel):
    """Name a calibration snapshot as a travel baseline (GT_01, ...)."""

    snapshot: str = Field(max_length=80)
    name: str = Field(max_length=40, pattern=r"^[A-Za-z0-9][A-Za-z0-9_.\-]*$")
    note: Optional[str] = Field(default=None, max_length=200)
    activate: bool = True


class SweepReferenceRequest(BaseModel):
    """Which saved sweep later sweeps are compared against; null falls back to the shipped one."""

    name: Optional[str] = Field(default=None, max_length=40)


class BaselineActivateRequest(BaseModel):
    """Which baseline guided tensioning scores against; null = the shared v2.1 block."""

    name: Optional[str] = Field(default=None, max_length=40)


class BenchTargetRequest(BaseModel):
    """What the bench drives: its loose motors or the whole hand."""

    target: str

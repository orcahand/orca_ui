"""Facade the API layer talks to: validation, torque gating, command routing.

Owns the supervisor and command worker. Every mutating call validates the
current session's capabilities and raises :class:`ServiceError` with an HTTP
status code the REST layer forwards verbatim.
"""

from __future__ import annotations

import logging
import threading
import time
from typing import Callable

import numpy as np

from orca_core import JointGains

from pathlib import Path

from orca_ui.core_source import resolve_cached as resolve_core_source
from orca_ui.hand import zeroing
from orca_ui.hand.commands import DEFAULT_MAX_TARGET_SPEED_DEG_S, CommandWorker
from orca_ui.hand.presets import BUILTIN_POSES, BUILTIN_SEQUENCES
from orca_ui.hand.faults import classify_hw_error
from orca_ui.hand.models import ModelEntry, available_models, describe
from orca_ui.hand.sessions import HandSession
from orca_ui.hand.states import ControlSource
from orca_ui.hand.supervisor import (
    HandBusyError,
    HandSupervisor,
    ModelSelectError,
    model_name_of,
)
from orca_ui.library import Library, LibraryError
from orca_ui.settings import UiSettings

logger = logging.getLogger(__name__)


def _current_ma(value) -> int | None:
    """Family defaults have no numeric value until core identifies the motors."""
    return None if value is None or value == "default" else int(value)


TACTILE_MODES = {
    "resultant": (True, False),
    "taxels": (False, True),
    "combined": (True, True),
}

# Direct motor moves are clamped to this distance from the current position
# per command — sliders nudge, they don't teleport.
MAX_DIRECT_MOTOR_STEP_RAD = 0.8

# Dynamixel firmware restart: the motor is off the bus until it finishes,
# so a read-back any sooner just times out and looks like a failed reboot.
MOTOR_REBOOT_SETTLE_S = 0.5

# One-shot moves (apply pose, go neutral): distance-scaled glide instead of a
# fixed duration, so a far target never starts at whip speed.
_MOVE_SPEED_DEG_S = 90.0
_MOVE_STEP_S = 0.02
_MOVE_MIN_S = 0.5
_MOVE_MAX_S = 3.0

# Dynamixel X-series Hardware Error Status bits. Any latched bit makes the
# motor refuse to energize until rebooted. The UI decodes the bits to human-readable names for display.
_HW_ERROR_BITS = (
    (0x01, "input_voltage"),
    (0x04, "overheating"),
    (0x08, "motor_encoder"),
    (0x10, "electrical_shock"),
    (0x20, "overload"),
)


def _decode_hw_error(value: int | None) -> list[str] | None:
    if value is None:
        return None
    return [name for bit, name in _HW_ERROR_BITS if value & bit]


def _gain_entry(kp: float, ki: float, correction_max_deg: float) -> dict:
    """One control channel's PI settings, as the API serializes them."""
    return JointGains(kp=float(kp), ki=float(ki),
                      correction_max_deg=float(correction_max_deg)).as_dict()


def _uniform_gains(joint_gains: dict[str, dict]) -> dict | None:
    """The one gain set every loop joint shares, or None when they differ."""
    entries = list(joint_gains.values())
    if not entries or any(entry != entries[0] for entry in entries[1:]):
        return None
    return dict(entries[0])


class ServiceError(RuntimeError):
    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.status_code = status_code


def _encoder_sensed_joints(config) -> list[str]:
    """Joints with an encoder measurement, wrist included.

    Config-only mirror of orca_core's ``OrcaHand.encoder_backed_joints`` (the
    two agree joint for joint), so ``hand_info`` can describe the hand before
    a session exists.
    """
    from orca_core.hardware.sensing.constants import (
        ENCODER_JOINTS_ALL,
        JOINT_TO_ENCODER_SLOT,
    )

    configured = config.joint_encoder_joints
    if not configured:
        return []
    available = [
        joint for joint in JOINT_TO_ENCODER_SLOT
        if joint in config.joint_to_motor_map
    ]
    if any(str(j).lower() == ENCODER_JOINTS_ALL for j in configured):
        return available
    configured_set = set(configured)
    return [joint for joint in available if joint in configured_set]


POSE_SOURCE_AUTO = "auto"
POSE_SOURCE_ESTIMATE = "estimate"
POSE_SOURCE_TARGET = "target"
POSE_SOURCES = (POSE_SOURCE_AUTO, POSE_SOURCE_ESTIMATE, POSE_SOURCE_TARGET)


class HandService:
    def __init__(
        self,
        settings: UiSettings,
        publish_status: Callable[[dict], None] | None = None,
        publish_error: Callable[[str], None] | None = None,
        publish_topic: Callable[[str, dict], None] | None = None,
    ):
        self.settings = settings
        self._publish_status = publish_status or (lambda snapshot: None)
        self._publish_error = publish_error or (lambda message: None)
        self._publish_topic = publish_topic or (lambda topic, payload: None)

        self._state_lock = threading.Lock()
        self._targets: dict[str, float] = {}
        # Motors held individually (bench tensioning): id -> torque on. The
        # supervisor's torque flag is "any motor held"; this is which ones.
        self._motor_torque: dict[int, bool] = {}
        self._direct_motor_mode = False
        self._tactile_mode = "combined"
        self._control_source = ControlSource.MANUAL
        self._control_owner_label = ControlSource.MANUAL.value
        self._operation_manager = None   # attached post-construction (server.py)
        self._sweeper = None             # mock-only dev sweeper, for estop
        self._teleop_manager = None      # attached post-construction (server.py)
        self._teleop_installer = None    # ditto; exists even with teleop off
        self._telemetry = None           # attached in server.py
        # Gains connect() installed from config.yaml — what "reset" restores.
        # Live gains are read back from the controller, never shadowed here.
        self._config_gains: dict[str, dict] = {}

        self.supervisor = HandSupervisor(
            settings,
            on_status=lambda snapshot: self._publish_status(snapshot.as_dict()),
            on_session_ready=self._session_ready,
            on_error=self._publish_error,
            on_model_changed=self._model_changed,
        )
        self.worker = CommandWorker(
            get_session=lambda: self.supervisor.session,
            on_error=self._publish_error,
        )
        self._max_current = _current_ma(self.supervisor.config.max_current)
        # What config.yaml asked for — the value "default" restores to, kept
        # separately because set_max_current overwrites the live one.
        self._config_max_current = self._max_current
        # Servo gains the operator has explicitly chosen, per motor. Empty
        # until someone sets one: gains nobody picked must not be overwritten
        # with our idea of a default.
        self._servo_gains: dict[int, "ServoGains"] = {}
        # Same rule for trajectory limits: only what the operator picked.
        self._servo_profiles: dict[int, "ServoProfile"] = {}
        # Which stream the 3D model follows, and whether the motor estimate is
        # polled at all. "auto" reads the motors while they are limp and stops
        # once torque is on, so commands are not competing with reads for the
        # bus; the two explicit modes pin it either way.
        self._pose_source = POSE_SOURCE_AUTO

        self._library_root = (
            Path(settings.library_dir) if settings.library_dir
            else Path.home() / ".orca_ui" / "library"
        )
        self.library = Library(self._library_root, self.supervisor.model_name)

    # ----- lifecycle ---------------------------------------------------------

    def start(self) -> None:
        self.supervisor.start()
        self.worker.start()

    def stop(self) -> None:
        self.worker.shutdown()
        self.supervisor.shutdown()

    # ----- reads -------------------------------------------------------------

    @property
    def session(self) -> HandSession | None:
        return self.supervisor.session

    def status(self) -> dict:
        return self.supervisor.status().as_dict()

    def hand_info(self) -> dict:
        config = self.supervisor.config
        encoder_backed = set(_encoder_sensed_joints(config))
        session = self.session
        # Which sensed joints can actually be decoded: raw counts become joint
        # angles only with a per-joint anchor from the calibration sweep.
        encoder_calibrated = None
        if session is not None:
            try:
                encoder_calibrated = set(
                    session.hand.calibration.joint_encoder_calibration_dict or {})
            except Exception:
                encoder_calibrated = None
        # loop_controlled: True = the feedback loop closes on this joint;
        # False = the loop skipped it at connect (incomplete calibration) and
        # it runs open-loop; None = not applicable (no loop at this tier, or
        # the joint has no encoder to close on).
        loop_joints: set | None = None
        loop_skipped: set = set()
        if session is not None and session.caps.feedback_loop:
            try:
                loop_joints = set(session.hand.loop_joint_names or [])
                loop_skipped = set(session.hand.loop_skipped_joints)
            except Exception:
                loop_joints = None
                loop_skipped = set()
        # Encoder-measured travel vs the config nominal, and which ROM frame
        # the joint↔motor map currently runs in ("anchor" or "centered").
        measured_roms: dict = {}
        effective_roms: dict = {}
        rom_frame = None
        if session is not None:
            try:
                measured_roms = dict(
                    session.hand.calibration.joint_roms_measured_dict or {})
                effective_roms = dict(session.hand.effective_joint_roms_dict)
                rom_frame = session.hand.rom_frame
            except Exception:
                measured_roms, effective_roms, rom_frame = {}, {}, None

        def _rom_delta(joint: str) -> float | None:
            measured = measured_roms.get(joint)
            if measured is None:
                return None
            lower, upper = config.joint_roms_dict[joint]
            return float(
                (measured[1] - measured[0]) - (float(upper) - float(lower)))

        joints = [
            {
                "id": joint,
                # Which motor drives it — the only place the UI can turn a
                # motor id from telemetry back into something a human names.
                "motor_id": config.joint_to_motor_map.get(joint),
                "rom": [float(v) for v in config.joint_roms_dict[joint]],
                "rom_measured": (
                    [float(v) for v in measured_roms[joint]]
                    if joint in measured_roms else None
                ),
                "rom_delta": _rom_delta(joint),
                "rom_effective": (
                    [float(v) for v in effective_roms[joint]]
                    if joint in measured_roms and joint in effective_roms
                    else None
                ),
                "neutral": float(config.neutral_position.get(joint, 0.0)),
                "encoder_backed": joint in encoder_backed,
                "encoder_calibrated": (
                    None if encoder_calibrated is None or joint not in encoder_backed
                    else joint in encoder_calibrated
                ),
                "loop_controlled": (
                    True if loop_joints is not None and joint in loop_joints
                    else False if joint in loop_skipped
                    else None
                ),
            }
            for joint in config.joint_ids
        ]
        info = {
            "model_name": model_name_of(config),
            "side": config.type,
            "mock": self.settings.mock,
            "bench": self.settings.bench,
            "rom_frame": rom_frame,
            "joints": joints,
            "calibration": self._calibration_state(
                session, encoder_backed, encoder_calibrated),
            "control": self.control_state(),
            "core": resolve_core_source().as_dict(),
        }
        mapping = getattr(config, "finger_to_sensor_id", None)
        if mapping:
            info["finger_to_sensor_id"] = dict(mapping)
        tactile_config = session.tactile_configuration() if session else None
        if tactile_config is not None:
            info["tactile"] = {
                "active_sensors": list(tactile_config.active_sensors),
                "num_taxels": dict(tactile_config.num_taxels),
            }
        return info

    def models(self) -> dict:
        """The model menu: what can be selected, and what is selected now.

        ``selected`` is the config in force whether or not it is one of the
        listed models — ``--config`` can name a file outside the bundle, and
        the menu must still say what the console is currently running.
        """
        config = self.supervisor.config
        status = self.supervisor.status()
        entries = [dict(entry.as_dict(), selectable=True)
                   for entry in available_models(self.settings.model_version)]
        if self.settings.mock:
            # The simulated hand's own model. Not one of orca_core's, but the
            # supervisor can re-materialize it by name, so it stays on offer
            # after switching the mock onto a bundled model.
            entries.insert(0, dict(self._mock_entry().as_dict(),
                                   selectable=True))
        selected = model_name_of(config)
        if not any(entry["name"] == selected for entry in entries):
            # A --config path: what is running, so the picker has to show it,
            # but there is no model name to resolve it back from later.
            side, tactile, encoders = describe(config.config_path)
            entries.append(dict(ModelEntry(
                name=selected, version="", side=side, tactile=tactile,
                encoders=encoders, config_path=config.config_path).as_dict(),
                selectable=False))
        return {
            "models": entries,
            "selected": selected,
            "pinned": status.model_pinned,
            # Detection needs a bus to ask; mock mode has none, so "let the
            # hand decide" is not on offer there.
            "auto_available": not self.settings.mock,
            "config_path": config.config_path,
        }

    @staticmethod
    def _mock_entry() -> ModelEntry:
        from orca_ui.mock import MOCK_MODEL_CONFIG, MOCK_MODEL_NAME

        side, tactile, encoders = describe(MOCK_MODEL_CONFIG)
        return ModelEntry(name=MOCK_MODEL_NAME, version="", side=side,
                          tactile=tactile, encoders=encoders,
                          config_path=MOCK_MODEL_CONFIG)

    def select_model(self, name: str | None,
                     version: str | None = None) -> dict:
        """Pin the hand config by model name, or (``None``) return the choice
        to hardware detection. Reconnects when the model actually changes."""
        try:
            self.supervisor.select_model(name, version)
        except (HandBusyError, ModelSelectError) as e:
            raise ServiceError(str(e), status_code=409)
        return self.models()

    def set_bench_motors(self, motors: list) -> dict:
        """Adopt a motor set into the bench config (what a bus scan found)
        and reconnect on it. ``motors`` is a list of ``{"id": bus id,
        "number": what the operator calls it}``, or plain bus ids, which keep
        their current numbers and take the lowest free ones otherwise.

        Refused on a hand model: its motor list is the hand's, and a scan
        disagreeing with it means a wiring problem, not a config to rewrite.
        """
        from orca_ui.bench import (
            assignments_of,
            default_assignments,
            is_bench_config,
            rewrite_bench_motors,
        )

        config = self.supervisor.config
        if not is_bench_config(config):
            raise ServiceError(
                f"{model_name_of(config)} is a hand model, not the bench — "
                "its motor list is not editable from here", status_code=409)
        if not isinstance(motors, (list, tuple)) or not motors:
            raise ServiceError("pick at least one motor")
        current = assignments_of(config)
        pairs: list[tuple[int, int]] = []
        try:
            if all(isinstance(m, dict) for m in motors):
                for entry in motors:
                    pairs.append((int(entry["id"]), int(entry["number"])))
            else:
                pairs = default_assignments([int(m) for m in motors], current)
        except (TypeError, ValueError, KeyError):
            raise ServiceError("each motor needs an integer id and number")
        ids = [m for m, _ in pairs]
        numbers = [n for _, n in pairs]
        if len(set(ids)) != len(ids):
            raise ServiceError("a motor id is listed twice")
        if len(set(numbers)) != len(numbers):
            raise ServiceError("two motors have the same number")
        if any(not 0 <= m <= 252 for m in ids):
            raise ServiceError("motor ids are 0..252")
        if any(not 1 <= n <= 999 for n in numbers):
            raise ServiceError("motor numbers are 1..999")
        manager = self._operation_manager
        if manager is not None and manager.active():
            raise ServiceError("an operation is running — stop it first",
                               status_code=409)
        self.require_manual_control()
        pairs.sort(key=lambda p: p[1])
        assignments = [{"id": m, "number": n} for m, n in pairs]
        if dict(pairs) == current:
            return {"motors": assignments, "changed": False, "status": self.status()}
        rewrite_bench_motors(config.config_path, pairs)
        try:
            self.supervisor.reload_config()
        except HandBusyError as e:
            raise ServiceError(str(e), status_code=409)
        return {"motors": assignments, "changed": True, "status": self.status()}

    def boards(self) -> dict:
        """The board menu: every board on this machine, and the pin in force.

        The console's own session holds its board's ports, which probe as
        silent — so that board is rebuilt here from what the session knows,
        flagged ``held_by_console`` for the picker to label.
        """
        if self.settings.mock:
            return {"boards": [], "selected": None, "available": False}
        from orca_ui.hand.boards import scan_boards

        status = self.supervisor.status()
        own = {port for port in status.ports.values()
               if port and port != "mock"}
        entries = []
        for board in scan_boards():
            if own & set(board.ports):
                continue  # rebuilt below from the live session
            entries.append(dict(board.as_dict(), held_by_console=False))
        if own:
            entries.append({
                "device": status.ports.get("motor") or sorted(own)[0],
                "kind": "oh_board",
                "side": status.side or None,
                "hand_id": None,
                "model_name": status.model,
                "ports": sorted(own),
                "busy": False,
                "held_by_console": True,
            })
            entries.sort(key=lambda entry: entry["device"])
        return {"boards": entries, "selected": status.board_pinned,
                "available": True}

    def select_board(self, device: str | None) -> dict:
        """Pin the console to one board by device path, or (``None``) back
        to first-to-answer. Reconnects when the pin actually changes."""
        try:
            self.supervisor.select_board(device)
        except (HandBusyError, ModelSelectError) as e:
            raise ServiceError(str(e), status_code=409)
        return self.boards()

    def disconnect(self) -> dict:
        """Close the session and hold the ports free until Reconnect."""
        try:
            self.supervisor.disconnect()
        except HandBusyError as e:
            raise ServiceError(str(e), status_code=409)
        return self.status()

    def stop_board_run(self) -> dict:
        """End the program the board runs by itself and erase it."""
        from orca_ui.hand.boardrun import BoardRunError

        manager = self.operation_manager
        if manager is not None and manager.active():
            raise ServiceError("an operation is running — stop it first", status_code=409)
        try:
            last = self.supervisor.stop_board_run()
        except HandBusyError as e:
            raise ServiceError(str(e), status_code=409)
        except (ValueError, BoardRunError) as e:
            raise ServiceError(str(e), status_code=409)
        return {"last": last, "status": self.status()}

    def reconnect(self) -> dict:
        """Drop the session and redial; lifts a disconnect hold."""
        self.supervisor.request_reconnect()
        return self.status()

    def _calibration_state(self, session, encoder_backed: set,
                           encoder_calibrated: set | None) -> dict:
        """Motor vs joint-feedback calibration, and what recalibrating fixes.

        ``needs_calibration`` is the single flag the UI gates its "calibrate
        the hand" prompt on, and ``hint`` is the matching sentence. Two states
        set them: nothing recorded at all, and motors recorded but encoder
        anchors missing (where every calibration taken before the wrist joined
        the loop lands). The first is the one worth surfacing loudly — the
        connect ladder has already dropped to a non-feedback tier by then, so
        joint sensing is gone from the UI with no other explanation.
        """
        config = session.hand.config if session is not None else self.supervisor.config
        state: dict = {"motors": None, "joint_feedback": None,
                       "missing_anchors": [], "needs_calibration": False,
                       "hint": None,
                       # config.yaml defaults for the sweep's hardstop
                       # current — what a per-run override replaces.
                       "calibration_current":
                           _current_ma(getattr(config, "calibration_current", 0))
                           or None,
                       "wrist_calibration_current":
                           _current_ma(getattr(config, "wrist_calibration_current", 0))
                           or None}
        if session is None or not session.caps.motors:
            return state
        try:
            state["motors"] = bool(
                session.hand.is_calibrated(use_joint_feedback=False))
        except Exception:
            return state
        if encoder_backed and encoder_calibrated is not None:
            missing = [joint for joint in session.hand.config.joint_ids
                       if joint in encoder_backed
                       and joint not in encoder_calibrated]
            state["missing_anchors"] = missing
            state["joint_feedback"] = bool(state["motors"]) and not missing
        if not state["motors"]:
            # Motor limits, ratios and encoder anchors all come out of the
            # same sweep, so an uncalibrated hand has one thing to say.
            state["needs_calibration"] = True
            state["hint"] = (
                "hand is not calibrated — run Setup → Calibrate to record "
                + ("motor limits and the joint-encoder anchors"
                   if encoder_backed else "the motor limits")
            )
        elif state["missing_anchors"]:
            missing = state["missing_anchors"]
            state["needs_calibration"] = True
            state["hint"] = (
                f"no encoder anchor for {', '.join(missing)} — recalibrate "
                f"{'them' if len(missing) > 1 else 'it'} to capture the "
                "anchor; until then the joint runs open-loop"
            )
        return state

    def _live_gains(self) -> dict[str, dict]:
        """Per-joint PI gains the running loop is actually using. Empty when
        no loop runs — the source of truth is the controller, not the UI."""
        session = self.session
        if session is None or not session.caps.feedback_loop:
            return {}
        try:
            return {joint: gains.as_dict()
                    for joint, gains in session.hand.get_pid_gains().items()}
        except Exception:
            return {}

    def effective_pose_source(self) -> str:
        """Which stream the model should follow right now.

        Derived from the torque flag every time it is asked rather than
        latched on a transition, so anything that drops torque -- an e-stop, a
        failed write, an operation ending -- reverts within one tick without
        needing its own hook.
        """
        with self._state_lock:
            mode = self._pose_source
        if mode != POSE_SOURCE_AUTO:
            return mode
        try:
            torqued = bool(self.supervisor.status().torque_enabled)
        except Exception:
            torqued = False
        return POSE_SOURCE_TARGET if torqued else POSE_SOURCE_ESTIMATE

    def set_pose_source(self, mode: str) -> dict:
        """Pin the model to a stream, or hand it back to the torque state."""
        if mode not in POSE_SOURCES:
            raise ServiceError(
                f"pose source must be one of {', '.join(POSE_SOURCES)}")
        with self._state_lock:
            self._pose_source = mode
        self._publish_control_state()
        return self.control_state()

    def control_state(self) -> dict:
        joint_gains = self._live_gains()
        # Resolved outside the lock: effective_pose_source takes it too.
        effective_source = self.effective_pose_source()
        held = self.held_motors()
        with self._state_lock:
            return {
                "torque_enabled": self.supervisor.status().torque_enabled,
                "max_current": self._max_current,
                # config.yaml's ceiling — what the dashboard's "default"
                # button returns to (mirrors config_gains below).
                "config_max_current": self._config_max_current,
                # Lowest ceiling orca_core accepts (see max_current_floor).
                "max_current_floor": self.max_current_floor(),
                # Speed cap for lone joint jumps; streams pace themselves.
                "max_target_speed_deg_s": self.worker.max_target_speed_deg_s,
                "default_max_target_speed_deg_s": DEFAULT_MAX_TARGET_SPEED_DEG_S,
                # The one gain set every loop joint shares, or null when the
                # joints are tuned individually.
                "gains": _uniform_gains(joint_gains),
                "joint_gains": joint_gains,
                # What connect() installed from config.yaml — reset restores it.
                "config_gains": {joint: dict(gains)
                                 for joint, gains in self._config_gains.items()},
                "tactile_mode": self._tactile_mode,
                "control_source": self._control_source.value,
                "control_owner": self._control_owner_label,
                "direct_motor_mode": self._direct_motor_mode,
                "held_motors": held,
                "pose_source": self._pose_source,
                "effective_pose_source": effective_source,
            }

    def stats(self) -> dict:
        session = self.session
        out: dict = {"loop": None, "tactile": None, "encoder": None,
                     "command": self.worker.stats()}
        if session is None:
            return out
        try:
            out["loop"] = session.loop_stats()
        except Exception:
            pass
        tactile = session.tactile_stats()
        if tactile is not None:
            out["tactile"] = {
                "frames_ok": tactile.frames_ok,
                "frames_bad_payload_size": tactile.frames_bad_payload_size,
                "frames_bad_payload": tactile.frames_bad_payload,
                "last_error_code": tactile.last_error_code,
                "stream_rearms": tactile.stream_rearms,
            }
        encoder = session.encoder_stats()
        if encoder is not None:
            out["encoder"] = {
                "frames_ok": encoder.frames_ok,
                "last_freshness_ms": encoder.last_freshness_ms,
            }
        return out

    # ----- session bootstrap ---------------------------------------------------

    def _model_changed(self, config) -> None:
        """The supervisor swapped in the model the hardware reports (a hand
        that was off at startup, or a different one plugged in since). Repoint
        everything keyed by model; the browser refetches ``/hand/info`` off
        the model field in the status stream."""
        self._max_current = _current_ma(config.max_current)
        self._config_max_current = self._max_current
        # Poses and recordings are per-model — a left hand's library must not
        # follow the right hand that replaced it.
        self.library = Library(self._library_root, model_name_of(config))

    def _session_ready(self, session: HandSession) -> None:
        # connect() builds a new controller on the config's gains, so last
        # session's tuning is gone from the hardware — snapshot what it
        # actually installed as the set "reset" returns to.
        config_gains = self._live_gains()
        with self._state_lock:
            resolved_current = _current_ma(session.hand.config.max_current)
            # Preserve tuning across reconnects to the same defaults, but
            # adopt a newly identified motor family's own current limit.
            if (self._max_current == self._config_max_current
                    or resolved_current != self._config_max_current):
                self._max_current = resolved_current
            self._config_max_current = resolved_current
            self._targets = {}
            # Fresh session, fresh (unpaused) loop: a stale armed flag must
            # not survive the reconnect and block joint targets.
            self._direct_motor_mode = False
            self._motor_torque = {}
            self._config_gains = config_gains
        self._publish_control_state()
        if session.caps.tactile:
            try:
                zeroing.apply_saved_offsets(session)
                resultant, taxels = TACTILE_MODES[self._tactile_mode]
                session.start_tactile_stream(resultant=resultant, taxels=taxels)
            except Exception as e:
                logger.exception("tactile stream autostart failed")
                self._publish_error(f"tactile stream start failed: {e}")

    # ----- validation helpers --------------------------------------------------

    def _require_session(self) -> HandSession:
        session = self.session
        if session is None:
            raise ServiceError("hand not connected", status_code=503)
        return session

    def _require_motors(self) -> HandSession:
        session = self._require_session()
        if not session.caps.motors:
            raise ServiceError("no motor bus in this session", status_code=409)
        return session

    def _require_feedback(self) -> HandSession:
        session = self._require_motors()
        if not session.caps.feedback_loop:
            raise ServiceError("joint-feedback loop not running", status_code=409)
        return session

    def _require_tactile(self) -> HandSession:
        session = self._require_session()
        if not session.caps.tactile:
            raise ServiceError("no tactile sensors in this session", status_code=409)
        return session

    def _require_torque(self) -> HandSession:
        session = self._require_motors()
        if not self.supervisor.status().torque_enabled:
            raise ServiceError("torque is disabled — enable it first", status_code=409)
        return session

    def require_manual_control(self) -> None:
        """409 unless MANUAL owns the joint-target channel. Public: the
        operation manager gates op starts on it (an operation or teleop
        session must not be yanked by another control session starting)."""
        with self._state_lock:
            source = self._control_source
            owner = self._control_owner_label
        if source != ControlSource.MANUAL:
            raise ServiceError(
                f"control is owned by {owner} — stop it first", status_code=409)

    # Backwards-compatible private alias (existing call sites).
    _require_manual_control = require_manual_control

    # ----- control-source arbiter -------------------------------------------------

    @property
    def control_source(self) -> ControlSource:
        with self._state_lock:
            return self._control_source

    def acquire_control(self, source: ControlSource,
                        owner_label: str | None = None) -> None:
        """Take ownership of the joint-target channel (one owner at a time)."""
        with self._state_lock:
            if self._control_source != ControlSource.MANUAL:
                raise ServiceError(
                    f"control is owned by {self._control_owner_label}",
                    status_code=409)
            self._control_source = source
            self._control_owner_label = owner_label or source.value
        # A new owner streams joint targets; a paused loop would silently
        # ignore them for loop joints.
        self._exit_direct_motor_mode()
        self._publish_control_state()

    def release_control(self, expected: ControlSource | None = None) -> None:
        """Return the channel to MANUAL. With ``expected`` set, a release from
        a stale owner (e.g. a teleop disengage racing an operation start) is a
        logged no-op instead of stomping the new owner."""
        with self._state_lock:
            if expected is not None and self._control_source != expected:
                logger.info("release_control(%s) ignored — owner is %s",
                            expected.value, self._control_source.value)
                return
            self._control_source = ControlSource.MANUAL
            self._control_owner_label = ControlSource.MANUAL.value
        self._publish_control_state()

    # ----- operations / e-stop ------------------------------------------------------

    def attach_operation_manager(self, manager) -> None:
        self._operation_manager = manager

    def attach_telemetry(self, telemetry) -> None:
        self._telemetry = telemetry

    def attach_sweeper(self, sweeper) -> None:
        self._sweeper = sweeper

    def attach_teleop_manager(self, manager) -> None:
        self._teleop_manager = manager

    def attach_teleop_installer(self, installer) -> None:
        self._teleop_installer = installer

    @property
    def operation_manager(self):
        return self._operation_manager

    @property
    def teleop_manager(self):
        return getattr(self, "_teleop_manager", None)

    @property
    def endurance(self):
        """The endurance recorder for the connected hand, or None. Owned by
        telemetry (it is keyed off the same stats directory as usage)."""
        telemetry = getattr(self, "_telemetry", None)
        getter = getattr(telemetry, "endurance_recorder", None)
        return getter() if getter is not None else None

    @property
    def teleop_installer(self):
        # Present even when teleop_manager is None (--no-teleop): fetching the
        # checkout is exactly what an install-less console needs to offer.
        return getattr(self, "_teleop_installer", None)

    def estop(self) -> dict:
        """Best-effort emergency stop: never raises.

        Stops the active operation (whose own cleanup handles op-owned
        hardware, e.g. a maintenance calibrate disables torque on its own
        hand), disables torque on the supervisor session if one exists, and
        stops the mock sweeper. Reports what was actioned.
        """
        report: dict = {}
        teleop = self.teleop_manager
        if teleop is not None:
            # First: teleop is the one source still streaming new motion.
            try:
                report["teleop_stopped"] = teleop.estop()
            except Exception as e:
                logger.exception("estop: teleop stop failed")
                report["teleop_stopped"] = False
                report["teleop_error"] = str(e)
        manager = self._operation_manager
        if manager is not None:
            try:
                report["operation_stopped"] = manager.stop(estop=True)
            except Exception as e:
                logger.exception("estop: operation stop failed")
                report["operation_stopped"] = False
                report["operation_error"] = str(e)
        self._exit_direct_motor_mode()
        try:
            session = self.session
            if session is not None and session.caps.motors:
                session.hand.disable_torque()
                self.supervisor.set_torque_flag(False)
                with self._state_lock:
                    self._motor_torque = {}
                self.worker.reset()
                self._publish_control_state()
                report["torque_disabled"] = True
            else:
                report["torque_disabled"] = False
        except Exception as e:
            logger.exception("estop: disable_torque failed")
            report["torque_disabled"] = False
            report["torque_error"] = str(e)
        sweeper = self._sweeper
        if sweeper is not None:
            try:
                sweeper.stop()
                report["sweeper_stopped"] = True
            except Exception:
                logger.exception("estop: sweeper stop failed")
                report["sweeper_stopped"] = False
        return report

    # ----- motor control ---------------------------------------------------------

    def _publish_control_state(self) -> None:
        from orca_ui.streaming import topics as T
        self._publish_topic(T.CONTROL_STATE, self.control_state())

    def _prepare_torque(self, session: HandSession) -> None:
        """Everything that must be in place before a motor energizes."""
        if session.caps.feedback_loop:
            # Re-anchor first so enabling torque never lurches toward a stale
            # target (the hand may have been posed by hand while limp).
            session.hand.rebase_loop()
        # Goal Current lives in the motors' RAM, so a reboot or a power cycle
        # drops it and the console's ceiling would be one it never applied.
        # Written before torque so the ceiling is in place the moment the
        # motors energize.
        self._apply_current_ceiling(session)
        self._apply_servo_gains(session)
        self._apply_servo_profiles(session)

    def _torque_came_on(self, session: HandSession) -> None:
        self.supervisor.set_torque_flag(True)
        seed = self._current_pose(session)
        # The hand may have been posed by hand while limp: the interpolator
        # must ramp out of where it actually is, not where it last drove to.
        self.worker.reset(seed)
        with self._state_lock:
            self._targets = dict(seed)
        self._publish_control_state()
        self._publish_targets()

    def enable_torque(self, *, from_operation: bool = False) -> dict:
        """``from_operation`` skips the manual-control gate: the running
        operation owns the control source, so a demo enabling torque for
        itself is not a second client fighting the owner."""
        session = self._require_motors()
        if not from_operation:
            self._require_manual_control()
        self._prepare_torque(session)
        session.hand.enable_torque()
        with self._state_lock:
            self._motor_torque = {int(m): True for m in session.hand.config.motor_ids}
        self._torque_came_on(session)
        with self._state_lock:
            return {"seed": dict(self._targets)}

    def disable_torque(self) -> None:
        session = self._require_motors()
        session.hand.disable_torque()
        self.supervisor.set_torque_flag(False)
        with self._state_lock:
            self._motor_torque = {}
        self.worker.reset()
        self._publish_control_state()

    def held_motors(self) -> list[int]:
        """Motor ids with torque on. Every motor once ``enable_torque`` ran,
        the individually held ones otherwise."""
        with self._state_lock:
            states = dict(self._motor_torque)
        if states:
            return sorted(m for m, on in states.items() if on)
        session = self.session
        if session is not None and self.supervisor.status().torque_enabled:
            return [int(m) for m in session.hand.config.motor_ids]
        return []

    def set_motor_torque(self, motor_id: int, enabled: bool) -> dict:
        """Hold or release one motor (bench tensioning: hold one spool while
        the other is wound by hand). The torque flag is on while any motor is
        held; the first hold applies the current ceiling like a full enable."""
        session = self._require_motors()
        self._require_manual_control()
        motor_id = int(motor_id)
        if motor_id not in [int(m) for m in session.hand.config.motor_ids]:
            raise ServiceError(f"unknown motor {motor_id}", status_code=404)
        held_before = bool(self.held_motors())
        if enabled:
            if not held_before:
                self._prepare_torque(session)
            failed = session.hand.enable_torque([motor_id])
            if failed:
                raise ServiceError(f"motor {motor_id} did not acknowledge torque "
                                   "enable", status_code=502)
            with self._state_lock:
                self._motor_torque[motor_id] = True
            if not held_before:
                self._torque_came_on(session)
        else:
            session.hand.disable_torque([motor_id])
            with self._state_lock:
                if not self._motor_torque:
                    # Released one out of a full enable: the rest stay held.
                    self._motor_torque = {
                        int(m): True for m in session.hand.config.motor_ids}
                self._motor_torque[motor_id] = False
            if not self.held_motors():
                self.supervisor.set_torque_flag(False)
                self.worker.reset()
        self._publish_control_state()
        return {"motor": motor_id, "held": bool(enabled),
                "held_motors": self.held_motors()}

    def _current_pose(self, session: HandSession) -> dict:
        measured = session.measured_joints()
        if measured:
            return {j: float(v) for j, v in measured.items()}
        estimate = session.estimate_joints()
        return {j: float(v) for j, v in (estimate or {}).items()}

    def current_pose(self) -> dict:
        """Best current joint pose (degrees): measured, else the motor-derived
        estimate, else the last accepted targets. Used as the teleop ramp-in
        start pose; empty dict when nothing is known."""
        session = self.session
        pose = self._current_pose(session) if session is not None else {}
        if pose:
            return pose
        with self._state_lock:
            return dict(self._targets)

    def set_targets(self, angles: dict[str, float],
                    source: ControlSource = ControlSource.MANUAL) -> None:
        """Write joint targets. Validation (joints, torque) and the
        ``joints.target`` echo apply to every source; only the current
        control-source owner may write."""
        session = self._require_torque()
        with self._state_lock:
            current = self._control_source
            owner = self._control_owner_label
            direct = self._direct_motor_mode
        if direct:
            raise ServiceError(
                "direct motor mode is armed — joint targets are suspended "
                "(loop writes paused); disarm it first", status_code=409)
        if source != current:
            raise ServiceError(
                f"joint targets are owned by {owner}", status_code=409)
        known = set(session.hand.config.joint_ids)
        unknown = set(angles) - known
        if unknown:
            raise ServiceError(f"unknown joints: {sorted(unknown)}")
        clean = {j: float(v) for j, v in angles.items()}
        self.worker.submit_targets(clean)
        with self._state_lock:
            self._targets.update(clean)
        self._publish_targets()

    def _publish_targets(self) -> None:
        from orca_ui.streaming import topics as T
        with self._state_lock:
            targets = dict(self._targets)
        if targets:
            self._publish_topic(T.JOINTS_TARGET, {"angles": targets})

    def calibrate_joint_manual(self, joint: str, angle_deg: float) -> dict:
        """Re-anchor one joint's encoder calibration at an operator-verified
        angle (matched by eye against the 3D model).

        Quick and per-joint: samples the encoder at the current pose and
        rewrites only this joint's anchor. Works at any tier that can reach
        the encoder stream — the session's own client when it has one, else a
        temporary client on the probed encoder port (the first-time case,
        where missing anchors kept the feedback tier from connecting).
        """
        session = self.session
        if session is None:
            raise ServiceError("hand not connected", status_code=503)
        self._require_manual_control()
        config = self.supervisor.config
        if joint not in _encoder_sensed_joints(config):
            raise ServiceError(f"{joint} has no joint encoder")
        rom = config.joint_roms_dict.get(joint)
        if rom and not (rom[0] <= float(angle_deg) <= rom[1]):
            raise ServiceError(
                f"angle {angle_deg:.1f}° is outside the ROM "
                f"[{rom[0]}, {rom[1]}] of {joint}")

        client = (session._encoder_client
                  or getattr(session.hand, "_encoder_client", None))
        temp_client = temp_link = None
        if client is None:
            from orca_ui.hand.operations import hand_ops

            port = session.ports.get("encoder")
            if not port or port == "mock":
                raise ServiceError(
                    "no encoder stream in this session — plug in / power the "
                    "sensing board and reconnect", status_code=409)
            try:
                temp_client, temp_link = hand_ops.open_encoder_client_on_port(
                    config, port)
            except Exception as e:
                raise ServiceError(f"encoder stream unavailable: {e}",
                                   status_code=409)
            client = temp_client
        try:
            anchor = session.hand.calibrate_joint_encoder_manual(
                joint, float(angle_deg), joint_encoder_client=client)
        except ValueError as e:
            raise ServiceError(str(e))
        except Exception as e:
            # Sampling timeout / chip-flagged stream / persist failure.
            raise ServiceError(f"manual calibration of {joint} failed: {e}",
                               status_code=409)
        finally:
            if temp_client is not None:
                from orca_ui.hand.operations import hand_ops

                hand_ops.close_encoder_client(temp_client, temp_link)
        loop_updated = bool(
            session.caps.feedback_loop
            and joint in (session.hand.loop_joint_names or []))
        measured = (session.measured_joints() or {}).get(joint)
        logger.info("manual joint calibration: %s anchored at %.2f° "
                    "(anchor_count=%d, loop_updated=%s)",
                    joint, angle_deg, anchor, loop_updated)
        return {
            "joint": joint,
            "angle_deg": float(angle_deg),
            "anchor_count": int(anchor),
            "loop_updated": loop_updated,
            "measured_deg": None if measured is None else float(measured),
        }

    def go_neutral(self) -> None:
        session = self._require_torque()
        self._require_manual_control()
        neutral = {j: float(v)
                   for j, v in session.hand.config.neutral_position.items()}
        num_steps = self._move_steps(session, neutral)
        self.worker.submit_op(
            lambda: session.hand.set_neutral_position(
                num_steps=num_steps, step_size=_MOVE_STEP_S))
        with self._state_lock:
            self._targets.update(neutral)
        self._publish_targets()

    def _move_steps(self, session, target: dict[str, float]) -> int:
        """Interpolation step count for a one-shot move, scaled to the
        distance so a far pose glides instead of snapping: the fixed-duration
        default turns a 90° travel into a tendon-whipping start."""
        try:
            current = session.sampled_joints() or {}
        except Exception:
            current = {}
        jump = max((abs(v - current[j]) for j, v in target.items()
                    if j in current), default=0.0)
        duration = min(_MOVE_MAX_S,
                       max(_MOVE_MIN_S, jump / _MOVE_SPEED_DEG_S))
        return max(1, round(duration / _MOVE_STEP_S))

    # ----- feedback-loop gains -------------------------------------------------
    #
    # The loop's controller carries one PI channel per loop-controlled joint,
    # each with its own gains (config.yaml's ``joint_control_gains`` seeds
    # them at connect). Joints the loop doesn't close on — connect-time skips
    # and joints without an encoder — have no channel at all, so no gain
    # applies to them. Live gains always come from the controller.

    def _loop_joints(self, session: HandSession) -> list[str]:
        """Joints the loop closes on, in the controller's channel order."""
        names = session.hand.loop_joint_names
        if not names:
            raise ServiceError("joint loop controls no joints",
                               status_code=409)
        return list(names)

    def _resolve_loop_joints(self, session: HandSession,
                             joints: list[str]) -> list[str]:
        names = self._loop_joints(session)
        unknown = sorted(set(joints) - set(names))
        if unknown:
            raise ServiceError(
                f"joints not under the feedback loop (gains do not apply): "
                f"{unknown}; tunable joints: {names}")
        return list(dict.fromkeys(joints))

    def set_gains(self, kp: float, ki: float, correction_max_deg: float,
                  joints: list[str] | None = None) -> None:
        """Retune the outer PI loop.

        ``joints=None`` writes one gain set to every loop joint; a joint list
        writes exactly those joints and leaves the rest as they are.
        """
        session = self._require_feedback()
        entry = _gain_entry(kp, ki, correction_max_deg)
        if joints is None:
            # Scalars: orca_core broadcasts them across every channel.
            session.hand.set_pid_gains(
                Kp=entry["kp"], Ki=entry["ki"],
                correction_max_deg=entry["correction_max_deg"])
        else:
            targets = self._resolve_loop_joints(session, joints)

            def named(key: str) -> dict[str, float]:
                return {joint: entry[key] for joint in targets}

            session.hand.set_pid_gains(
                Kp=named("kp"), Ki=named("ki"),
                correction_max_deg=named("correction_max_deg"))
        self._publish_control_state()

    def reset_gains(self, joints: list[str] | None = None) -> None:
        """Restore the config gains connect() installed — for every loop joint,
        or just ``joints``."""
        session = self._require_feedback()
        names = (self._loop_joints(session) if joints is None
                 else self._resolve_loop_joints(session, joints))
        with self._state_lock:
            config_gains = dict(self._config_gains)
        restore = {joint: config_gains[joint] for joint in names
                   if joint in config_gains}
        if not restore:
            raise ServiceError("no config gains recorded for this session",
                               status_code=409)

        def named(key: str) -> dict[str, float]:
            return {joint: gains[key] for joint, gains in restore.items()}

        session.hand.set_pid_gains(
            Kp=named("kp"), Ki=named("ki"),
            correction_max_deg=named("correction_max_deg"))
        self._publish_control_state()

    def gains_state(self) -> dict:
        """Live gains for every loop-controlled joint, the config gains reset
        returns to, and the joints that run open-loop (no PI channel)."""
        session = self._require_feedback()
        names = self._loop_joints(session)
        live = self._live_gains()
        with self._state_lock:
            config_gains = dict(self._config_gains)
        controlled = set(names)
        return {
            "joints": [
                {
                    "joint": joint,
                    "modified": (joint in config_gains
                                 and live.get(joint) != config_gains[joint]),
                    **live.get(joint, {}),
                }
                for joint in names
            ],
            "config_gains": config_gains,
            "open_loop_joints": [joint for joint in session.hand.config.joint_ids
                                 if joint not in controlled],
        }

    def max_current_floor(self) -> int | None:
        """Lowest ceiling orca_core will accept: its config validation refuses
        a max_current below the calibration current (calibration would then
        stall against its own limit). Published so the UI's control can stop
        at the floor instead of learning about it from a failed write."""
        session = self.session
        config = session.hand.config if session is not None else self.supervisor.config
        return _current_ma(getattr(config, "calibration_current", 0) or 0)

    def _apply_current_ceiling(self, session) -> None:
        """Push the live ceiling to the motors.

        The console never calls ``init_joints``, which is what writes Goal
        Current on the scripted paths, so without this the motors keep
        whatever they powered up with — their Current Limit — while the panel
        reports the configured value.
        """
        with self._state_lock:
            ma = self._max_current
        if ma is None:
            ma = _current_ma(session.hand.config.max_current)
        if ma is None:
            raise ServiceError("motor current limits are not resolved yet", status_code=409)
        try:
            session.hand.set_max_current(ma)
        except Exception:
            logger.warning("could not apply the %d mA current ceiling", ma,
                           exc_info=True)

    def reapply_current_ceiling(self) -> None:
        """Put the live ceiling back on every motor after an operation that
        wrote Goal Current itself (the thermal bench modulates it)."""
        session = self.session
        if session is not None and session.caps.motors:
            self._apply_current_ceiling(session)

    def _apply_servo_gains(self, session) -> None:
        """Re-apply the operator's chosen gains.

        Gains are RAM registers, so a power cycle clears them and the panel
        would otherwise report values the motors no longer hold. Untouched
        motors are left alone.
        """
        with self._state_lock:
            gains = dict(self._servo_gains)
        if not gains:
            return
        try:
            session.hand.set_servo_gains(gains)
        except Exception:
            logger.warning("could not apply servo gains", exc_info=True)

    def _apply_servo_profiles(self, session) -> None:
        """Re-apply the operator's chosen trajectory limits (RAM, like gains)."""
        with self._state_lock:
            profiles = dict(self._servo_profiles)
        if not profiles:
            return
        try:
            session.hand.set_servo_profile(profiles)
        except Exception:
            logger.warning("could not apply servo profiles", exc_info=True)

    def read_servo_profile(self) -> dict:
        """Read the trajectory limits off the motors, in SI units."""
        session = self._require_motors()
        try:
            profiles = session.hand.get_servo_profile()
        except Exception as e:
            raise ServiceError(f"could not read servo profile: {e}",
                               status_code=502)
        return {
            str(motor_id): (None if entry is None else {
                "velocity_rad_s": entry.velocity_rad_s,
                "acceleration_rad_s2": entry.acceleration_rad_s2,
            })
            for motor_id, entry in profiles.items()
        }

    def set_servo_profile(self, motor_id: int, fields: dict) -> dict:
        """Write trajectory limits on one motor and read the result back."""
        from orca_core.hardware.motor_client import ServoProfile

        session = self._require_motors()
        motor_id = int(motor_id)
        if motor_id not in set(session.hand.config.motor_ids):
            raise ServiceError(f"unknown motor {motor_id}", status_code=404)
        named = {k: v for k, v in fields.items() if v is not None}
        if not named:
            raise ServiceError("no profile values given")
        try:
            session.hand.set_servo_profile({motor_id: ServoProfile(**named)})
        except Exception as e:
            raise ServiceError(f"profile write failed: {e}", status_code=502)
        with self._state_lock:
            previous = self._servo_profiles.get(motor_id)
            merged = named if previous is None else {
                **{k: v for k, v in previous.__dict__.items() if v is not None},
                **named,
            }
            self._servo_profiles[motor_id] = ServoProfile(**merged)
        return self.read_servo_profile()

    def read_servo_gains(self) -> dict:
        """Read the gains off the motors — hardware truth, not what was typed.

        One bus transaction, so this is on-demand rather than on a timer.
        """
        session = self._require_motors()
        try:
            gains = session.hand.get_servo_gains()
        except Exception as e:
            raise ServiceError(f"could not read servo gains: {e}",
                               status_code=502)
        return {
            str(motor_id): (None if entry is None else {
                "kp": entry.kp, "ki": entry.ki, "kd": entry.kd,
                "ff_1st": entry.ff_1st, "ff_2nd": entry.ff_2nd,
            })
            for motor_id, entry in gains.items()
        }

    def set_servo_gains(self, motor_id: int, fields: dict) -> dict:
        """Write the named gain fields on one motor and read the result back."""
        from orca_core.hardware.motor_client import ServoGains

        session = self._require_motors()
        motor_id = int(motor_id)
        if motor_id not in set(session.hand.config.motor_ids):
            raise ServiceError(f"unknown motor {motor_id}", status_code=404)
        named = {k: v for k, v in fields.items() if v is not None}
        if not named:
            raise ServiceError("no gain values given")
        entry = ServoGains(**named)
        try:
            session.hand.set_servo_gains({motor_id: entry})
        except Exception as e:
            raise ServiceError(f"gain write failed: {e}", status_code=502)
        with self._state_lock:
            previous = self._servo_gains.get(motor_id)
            merged = named if previous is None else {
                **{k: v for k, v in previous.__dict__.items() if v is not None},
                **named,
            }
            self._servo_gains[motor_id] = ServoGains(**merged)
        return self.read_servo_gains()

    def set_max_current(self, ma: int) -> None:
        import dataclasses

        session = self._require_motors()
        ma = int(ma)
        # Validate BEFORE the hardware write. The config replace below runs
        # orca_core's validation, and letting it raise afterwards would leave
        # the motors on the new ceiling with the config and our own snapshot
        # still on the old one.
        floor = self.max_current_floor()
        if floor is None:
            raise ServiceError("motor current limits are not resolved yet", status_code=409)
        if ma < floor:
            raise ServiceError(
                f"max current must be at least the calibration current "
                f"({floor} mA) — a lower ceiling would stall calibration")
        try:
            config = dataclasses.replace(session.hand.config, max_current=ma)
        except Exception as e:
            raise ServiceError(f"hand config rejected {ma} mA: {e}")
        session.hand.set_max_current(ma)
        session.hand.config = config
        with self._state_lock:
            self._max_current = ma
        self._publish_control_state()

    def set_max_target_speed(self, deg_s: float) -> dict:
        """Speed cap for lone joint jumps (streams pace themselves)."""
        try:
            self.worker.set_max_target_speed(deg_s)
        except ValueError as e:
            raise ServiceError(str(e))
        self._publish_control_state()
        return self.control_state()

    def rebase(self) -> None:
        session = self._require_feedback()
        session.hand.rebase_loop()

    def set_rom_frame(self, mode: str) -> dict:
        """Switch how measured joint travel is laid onto the config ROM
        ("anchor" = classic upper-pinned, "centered" = measured delta split
        equally onto both ends). Applies to estimates and encoder decode
        immediately; a running feedback loop keeps its snapshot until
        reconnect."""
        session = self.session
        if session is None:
            raise ServiceError("hand not connected", status_code=503)
        self._require_manual_control()
        try:
            session.hand.set_rom_frame(mode)
        except ValueError as e:
            raise ServiceError(str(e))
        logger.info("rom frame set to %s", mode)
        return {
            "rom_frame": mode,
            "requires_reconnect": bool(session.caps.feedback_loop),
        }

    # ----- direct motor control (advanced diagnostics) -----------------------
    #
    # Raw motor-space access for bring-up/diagnosis (e.g. a single motor that
    # refuses to turn). Deliberately friction-ful: an explicit arm step that
    # pauses the feedback loop's writes, per-move step clamp, and joint
    # targets 409 while armed.

    def motor_snapshot(self) -> dict:
        """Per-motor position + latched hardware-error state.

        Reads happen under the loop-write fence (when a loop runs) so the
        per-motor status round-trips don't interleave with 100 Hz writes on
        the shared bus.
        """
        from contextlib import nullcontext

        session = self._require_motors()
        hand = session.hand
        fence = getattr(hand, "_loop_writes_paused", None)
        with (fence() if fence is not None else nullcontext()):
            positions = hand.get_motor_pos(as_dict=True)
            read_error = getattr(
                getattr(hand, "_motor_client", None), "read_hardware_error", None)
            errors: dict = {}
            for mid in hand.config.motor_ids:
                err = None
                if read_error is not None:
                    try:
                        err = read_error(mid)
                    except Exception:
                        err = None
                errors[mid] = err
        motor_to_joint = hand.config.motor_to_joint_dict
        with self._state_lock:
            direct = self._direct_motor_mode
        return {
            "direct_mode": direct,
            "max_step_rad": MAX_DIRECT_MOTOR_STEP_RAD,
            "motors": [
                {
                    "id": int(mid),
                    "joint": str(motor_to_joint.get(mid, "")),
                    "position": float(positions[mid]),
                    "hw_error": errors[mid],
                    "hw_error_flags": _decode_hw_error(errors[mid]),
                }
                for mid in hand.config.motor_ids
            ],
        }

    def reboot_motor(self, motor_id: int) -> dict:
        """Clear a motor's latched hardware error with a Protocol 2.0 reboot.

        The only way back from a latched Hardware Error Status short of
        power-cycling the hand: the motor keeps answering the bus and keeps
        acknowledging torque enable, but its power stage stays inhibited
        until it is rebooted. Comes back with torque off, and torque is not
        re-enabled here — if the fault is a supply or wiring one it latches
        again on the next command, and that should happen under a deliberate
        torque enable rather than silently inside a recovery call.
        """
        from contextlib import nullcontext

        session = self._require_motors()
        hand = session.hand
        motor_id = int(motor_id)
        if motor_id not in set(hand.config.motor_ids):
            raise ServiceError(f"unknown motor {motor_id}", status_code=404)

        client = getattr(hand, "_motor_client", None)
        reboot = getattr(client, "reboot_motor", None)
        if reboot is None:
            raise ServiceError("this motor family has no reboot instruction",
                               status_code=501)

        fence = getattr(hand, "_loop_writes_paused", None)
        with (fence() if fence is not None else nullcontext()):
            try:
                reboot(motor_id)
            except Exception as e:
                raise ServiceError(f"reboot failed: {e}", status_code=502)
            # The motor is off the bus for a moment while its firmware
            # restarts; read back only after it can answer again.
            time.sleep(MOTOR_REBOOT_SETTLE_S)
            read_error = getattr(client, "read_hardware_error", None)
            error = None
            if read_error is not None:
                try:
                    error = read_error(motor_id)
                except Exception:
                    error = None

        flags = _decode_hw_error(error)
        joint = hand.config.motor_to_joint_dict.get(motor_id)
        info = classify_hw_error(flags, motor=motor_id, joint=joint)
        # Drop the cached latch so the dashboard updates on this reply rather
        # than waiting out the next sweep.
        telemetry = getattr(self, "_telemetry", None)
        forget = getattr(telemetry, "forget_hw_error", None)
        if forget is not None:
            forget(motor_id)
        return {
            "motor": motor_id,
            "joint": joint,
            "cleared": not flags,
            "hw_error": error,
            "hw_error_flags": flags,
            "info": info,
        }

    def set_direct_motor_mode(self, enabled: bool, *,
                              from_operation: bool = False) -> dict:
        """``from_operation`` skips the manual-control gate: a motor-space
        replay owns the control source and arms/disarms around its run."""
        session = self._require_motors()
        if not from_operation:
            self._require_manual_control()
        if not enabled:
            self._exit_direct_motor_mode()
            return {"direct_mode": False}
        loop = getattr(session.hand, "_loop", None)
        with self._state_lock:
            already = self._direct_motor_mode
            self._direct_motor_mode = True
        if not already and loop is not None:
            # The loop would immediately overwrite raw motor writes for its
            # joints; fence it out for the whole armed window.
            loop.pause_writes()
        self._publish_control_state()
        return {"direct_mode": True}

    def _exit_direct_motor_mode(self) -> None:
        """Disarm + resume loop writes. Safe to call from any state; never
        raises (used by estop and control-source handover)."""
        with self._state_lock:
            was = self._direct_motor_mode
            self._direct_motor_mode = False
        if not was:
            return
        session = self.session
        loop = getattr(session.hand, "_loop", None) if session else None
        if loop is not None:
            try:
                loop.resume_writes()
            except Exception:
                logger.exception("resume_writes failed leaving direct motor mode")
        self._publish_control_state()

    def set_motor_position(self, motor_id: int, position: float) -> dict:
        """Raw motor-space position write (radians) for one motor."""
        import math

        session = self._require_torque()
        self._require_manual_control()
        with self._state_lock:
            if not self._direct_motor_mode:
                raise ServiceError(
                    "direct motor mode is not armed", status_code=409)
        hand = session.hand
        motor_id = int(motor_id)
        if motor_id not in hand.config.motor_ids:
            raise ServiceError(f"unknown motor id {motor_id}")
        position = float(position)
        if not math.isfinite(position):
            raise ServiceError("position must be finite")
        current = float(hand.get_motor_pos(as_dict=True)[motor_id])
        if abs(position - current) > MAX_DIRECT_MOTOR_STEP_RAD:
            raise ServiceError(
                f"refusing a {abs(position - current):.2f} rad move — direct "
                f"moves are capped at {MAX_DIRECT_MOTOR_STEP_RAD} rad from "
                "the current position")
        # The hardware motor client divides positions by its scale — needs
        # an array, not a list.
        hand.write_motor_pos([motor_id], np.asarray([position]))
        return {"id": motor_id, "position": position, "previous": current}

    # ----- poses & demos -------------------------------------------------------

    def list_poses(self) -> list[dict]:
        user = self.library.user_poses()
        out = []
        for name in BUILTIN_POSES:
            if name in user:
                continue   # user pose shadows the built-in
            out.append({"name": name, "builtin": True, "placeholder": True})
        for name, entry in user.items():
            out.append({
                "name": name, "builtin": False, "placeholder": False,
                "saved_at": entry.get("saved_at"),
            })
        out.sort(key=lambda p: p["name"])
        return out

    def save_pose(self, name: str, angles: dict[str, float]) -> None:
        known = set(self.supervisor.config.joint_ids)
        unknown = set(angles) - known
        if unknown:
            raise ServiceError(f"unknown joints: {sorted(unknown)}")
        try:
            self.library.save_pose(name, angles)
        except LibraryError as e:
            raise ServiceError(str(e), status_code=e.status_code)

    def delete_pose(self, name: str) -> None:
        try:
            self.library.delete_pose(name)
        except LibraryError as e:
            raise ServiceError(str(e), status_code=e.status_code)

    def capture_pose(self, name: str) -> dict:
        session = self._require_session()
        measured = session.sampled_joints()
        if not measured:
            raise ServiceError(
                "no joint angles available — capture needs joint encoders, "
                "or motors with a completed calibration",
                status_code=409)
        angles = {j: round(float(v), 2) for j, v in measured.items()}
        self.save_pose(name, angles)
        return {"name": name, "angles": angles}

    def apply_pose(self, name: str) -> dict:
        """One-shot interpolated move to a saved/built-in pose. Not an
        operation — finishes in one motion, needs no progress/stop."""
        from orca_ui.hand.operations import hand_ops

        session = self._require_torque()
        self._require_manual_control()
        user = self.library.user_poses()
        if name in user:
            angles = {j: float(v)
                      for j, v in (user[name].get("angles") or {}).items()}
        elif name in BUILTIN_POSES:
            angles = hand_ops.pose_from_fractions(
                session.hand, BUILTIN_POSES[name])
        else:
            raise ServiceError(f"no pose named {name!r}", status_code=404)
        if not angles:
            raise ServiceError(f"pose {name!r} is empty")
        num_steps = self._move_steps(session, angles)
        self.worker.submit_op(
            lambda: session.hand.set_joint_positions(
                angles, num_steps=num_steps, step_size=_MOVE_STEP_S))
        with self._state_lock:
            self._targets.update(angles)
        self._publish_targets()
        return {"name": name, "angles": angles}

    def list_demos(self) -> dict[str, list[dict[str, float]]]:
        from orca_ui.hand.operations import hand_ops

        demos = dict(hand_ops.demo_definitions())
        demos.update(BUILTIN_SEQUENCES)
        return demos

    def demos_listing(self) -> list[dict]:
        from orca_ui.hand.operations import hand_ops

        core = hand_ops.demo_definitions()
        out = []
        for name, poses in self.list_demos().items():
            out.append({
                "name": name,
                "poses": len(poses),
                "source": "orca_core" if name in core else "orca_ui",
            })
        out.sort(key=lambda d: d["name"])
        return out

    def delete_trajectory(self, name: str) -> None:
        try:
            self.library.delete_trajectory(name)
        except LibraryError as e:
            raise ServiceError(str(e), status_code=e.status_code)

    # ----- tactile ---------------------------------------------------------------

    def set_tactile_mode(self, mode: str) -> None:
        if mode not in TACTILE_MODES:
            raise ServiceError(f"invalid mode: {mode!r} "
                               f"(expected {sorted(TACTILE_MODES)})")
        session = self._require_tactile()
        resultant, taxels = TACTILE_MODES[mode]
        session.stop_tactile_stream()
        session.start_tactile_stream(resultant=resultant, taxels=taxels)
        with self._state_lock:
            self._tactile_mode = mode
        self._publish_control_state()

    @property
    def tactile_mode(self) -> str:
        with self._state_lock:
            return self._tactile_mode

    def zero_tactile(self, num_samples: int = 100) -> None:
        session = self._require_tactile()
        zeroing.capture_and_persist(session, num_samples=num_samples)

    def clear_tactile_zero(self) -> None:
        session = self._require_tactile()
        zeroing.clear_offsets(session)

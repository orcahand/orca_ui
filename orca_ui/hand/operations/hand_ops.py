"""The adapter seam: every orca_core call made by operations lives here.

The user plans to refactor orca_core's motor side to a state-based system;
when that lands, this module is the single planned rewrite point — operations
themselves must not import orca_core directly.
"""

from __future__ import annotations

import logging
import os
import threading
import time
from typing import Callable

from orca_ui.hand.operations.events import OperationStopped

logger = logging.getLogger(__name__)

# Mirrors orca_core/scripts/calibrate.py (scripts aren't importable from the
# installed package). Expansion of finger names to joint lists is a frontend
# convenience; this mapping is kept here for validation and reuse.
FINGER_TO_JOINTS: dict[str, list[str]] = {
    "thumb": ["thumb_cmc", "thumb_abd", "thumb_mcp", "thumb_dip"],
    "index": ["index_abd", "index_mcp", "index_pip"],
    "middle": ["middle_abd", "middle_mcp", "middle_pip"],
    "ring": ["ring_abd", "ring_mcp", "ring_pip"],
    "pinky": ["pinky_abd", "pinky_mcp", "pinky_pip"],
    "wrist": ["wrist"],
}


def request_stop(hand) -> None:
    """Interrupt a blocking calibrate()/tension() from another thread.

    orca_core has no public API for this outside stop_task() (which joins a
    background thread we don't use); setting the task stop event is the
    supported interrupt signal — the drive/hold loops poll it.
    """
    hand._task_stop_event.set()


def build_maintenance_hand(
    config,
    stop_event: threading.Event,
    retry_s: float = 2.0,
    motor_port: str | None = None,
    hardware_version: int | None = None,
):
    """Fresh motor-only OrcaHand for a maintenance operation.

    Built from the supervisor's config, so the hardware version in force (and
    the joint map and travel features it selects) carries over, and so does
    the hand's folder: what the operation records is filed under the hand the
    session was connected to. ``hardware_version`` is the session's choice,
    which the hand would otherwise settle afresh at connect. Always the plain
    class — never the feedback subclass, whose joint loop refuses to
    calibrate. Port-open is retried briefly to absorb the OS serial release
    latency after the supervisor closed the session.
    """
    import copy

    from orca_core import OrcaHand

    from orca_ui.hand.hand_store import prepare_hand

    # A copy, so the port pin below never reaches the supervisor's config.
    hand = OrcaHand(config=copy.copy(config))
    prepare_hand(hand, hardware_version)
    if motor_port and getattr(hand.config, "port", None) == "auto":
        # The lease already resolved the motor port, scoped to the pinned
        # board when one is pinned; connect() must not look beyond it.
        object.__setattr__(hand.config, "port", motor_port)
    deadline = time.monotonic() + retry_s
    last_message = ""
    while True:
        try:
            ok, last_message = hand.connect(interactive=False)
        except Exception as e:
            ok, last_message = False, str(e)
        if ok:
            return hand
        if stop_event.is_set():
            raise OperationStopped()
        if time.monotonic() >= deadline:
            raise RuntimeError(f"maintenance connect failed: {last_message}")
        time.sleep(0.25)


def torque_off(hand) -> None:
    """Leave every motor limp, so the operator can pose the hand by hand."""
    hand.disable_torque()


def disconnect(hand) -> None:
    try:
        hand.disconnect()
    except Exception:
        logger.exception("maintenance hand disconnect failed")


def open_encoder_client(config, presence):
    """UI-owned encoder client for the calibration anchor pass (the
    scripts/calibrate.py pattern). Returns (client, owned_link), or
    (None, None) when feedback isn't configured or no encoder port exists.
    """
    if not getattr(config, "joint_feedback_enabled", False):
        return None, None
    port = getattr(getattr(presence, "sensing", None), "encoder", None)
    if not port:
        return None, None

    from orca_core.hardware.hand_serial_link import HandSerialLink
    from orca_core.hardware.joint_encoder_client import JointEncoderClient

    link = HandSerialLink(port=port, baudrate=config.encoder_baudrate)
    link.connect()
    try:
        client = JointEncoderClient(link)
        client.connect()
        client.start_stream()
    except Exception:
        try:
            link.disconnect()
        except Exception:
            pass
        raise
    return client, link


def close_encoder_client(client, link) -> None:
    if client is not None:
        try:
            client.disconnect()
        except Exception:
            pass
    if link is not None:
        try:
            link.disconnect()
        except Exception:
            pass


def calibrate(
    hand,
    *,
    joints: list[str] | None,
    force_wrist: bool,
    joint_encoder_client,
    progress_callback: Callable[[dict], None],
    prompt_callback: Callable[[dict], str] | None = None,
) -> None:
    """Blocking calibration on the calling thread; interrupt via request_stop.
    A ``prompt_callback`` makes it manual: each hardstop is captured from a hand-held pose."""
    hand.calibrate(
        blocking=True,
        force_wrist=force_wrist,
        joints=joints,
        joint_encoder_client=joint_encoder_client,
        progress_callback=progress_callback,
        manual=prompt_callback is not None,
        prompt_callback=prompt_callback,
    )


def tension(
    hand,
    *,
    move_motors: bool,
    progress_callback: Callable[[dict], None],
    offset_deg: float | None = None,
    pull_more: Callable[[], bool] | None = None,
) -> None:
    """Blocking tension on the calling thread; interrupt via request_stop.

    The blocking path is deliberate: orca_core's background-task path has a
    lost-stop race (the task thread clears the stop event after start) and
    stop_task() joins without a timeout.
    """
    hand.tension(
        move_motors=move_motors,
        blocking=True,
        progress_callback=progress_callback,
        **({} if offset_deg is None else {"offset_deg": offset_deg}),
        **({} if pull_more is None else {"pull_more": pull_more}),
    )


def hand_family(hand) -> str | None:
    """The motor family of an open (maintenance) hand, from its motor client."""
    client = getattr(hand, "motor_client", None)
    family = getattr(type(client), "motor_type", None) if client is not None else None
    return family if isinstance(family, str) else None


def current_ceiling(config, family: str | None, live_ma: float | None = None) -> float | None:
    """The hand's current limit in mA: the console's live ceiling, else config.yaml's,
    else ``family``'s own default for a config left on ``default``; None if none is known."""
    for value in (live_ma, getattr(config, "max_current", None)):
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            return float(value)
    if not family:
        return None
    from orca_core.hardware.motor_factory import motor_client_class

    try:
        default_ma = getattr(motor_client_class(family), "default_max_current_ma", None)
    except ValueError:
        return None
    return float(default_ma) if isinstance(default_ma, (int, float)) and default_ma > 0 else None


def slack_test_supported() -> bool:
    try:
        import orca_core.maintenance.slack_test  # noqa: F401
    except ImportError:
        return False
    return True


def slack_test(hand, *, joints, settings: dict, hold_callback, review_callback, progress_callback, should_stop) -> dict:
    """Blocking slack test on the calling thread (see run_slack_test)."""
    from orca_core.maintenance.slack_test import SlackTestSettings, run_slack_test

    return run_slack_test(
        hand,
        joints=joints,
        settings=SlackTestSettings(**settings),
        hold_callback=hold_callback,
        review_callback=review_callback,
        progress_callback=progress_callback,
        should_stop=should_stop,
    )


def slack_setting_defaults(family: str | None) -> dict:
    """SlackTestSettings defaults, currents from ``family``; unset while it is unknown."""
    import dataclasses

    from orca_core.hardware.motor_factory import motor_client_class
    from orca_core.maintenance.slack_test import SlackTestSettings

    settings = SlackTestSettings()
    return dataclasses.asdict(settings.with_family_currents(motor_client_class(family)) if family else settings)


def tension_sweep_supported() -> bool:
    try:
        import orca_core.maintenance.tension_sweep  # noqa: F401
    except ImportError:
        return False
    return True


def tension_sweep(
    hand, *, joints, settings: dict, repeats: int, progress_callback, should_stop,
    parallel: bool = True,
) -> dict:
    """Blocking tension sweep on the calling thread (see run_tension_sweep)."""
    from orca_core.maintenance.tension_sweep import SweepSettings, run_tension_sweep

    return run_tension_sweep(
        hand,
        joints=joints,
        settings=SweepSettings(**settings),
        repeats=repeats,
        progress_callback=progress_callback,
        should_stop=should_stop,
        parallel=parallel,
    )


def sweep_setting_defaults(family: str | None) -> dict:
    """SweepSettings defaults, currents from ``family``; unset while it is unknown."""
    import dataclasses

    from orca_core.hardware.motor_factory import motor_client_class
    from orca_core.maintenance.tension_sweep import SweepSettings

    settings = SweepSettings()
    return dataclasses.asdict(settings.with_family_currents(motor_client_class(family)) if family else settings)


def guided_tension_supported() -> bool:
    try:
        import orca_core.maintenance.guided_tension  # noqa: F401
    except ImportError:
        return False
    return True


def guided_tension(
    hand,
    *,
    prompt_callback,
    progress_callback,
    should_stop,
    hold_current=None,
    tension_current=None,
    tension_offset_deg=None,
    scoring: str | None = None,
    pass_fraction=None,
    pass_slack_deg=None,
    resume: bool = True,
    any_hardware: bool = False,
    forget=None,
) -> dict:
    """Blocking guided tensioning on the calling thread; prompts block on the operator.

    Settings left as None use orca_core's defaults; each may be a value or a
    callable (see run_guided_tension)."""
    from orca_core.maintenance.guided_tension import run_guided_tension

    settings = {
        k: v
        for k, v in (
            ("hold_current", hold_current),
            ("tension_current", tension_current),
            ("tension_offset_deg", tension_offset_deg),
            ("scoring", scoring),
            ("pass_fraction", pass_fraction),
            ("pass_slack_deg", pass_slack_deg),
            ("forget", forget),
        )
        if v is not None
    }
    result = run_guided_tension(
        hand,
        prompt_callback=prompt_callback,
        progress_callback=progress_callback,
        should_stop=should_stop,
        hand_key=_progress_key(hand.config),
        resume=resume,
        any_hardware=any_hardware,
        **settings,
    )
    return {"completed": result.completed, "rounds": result.rounds}


def reboot_held_motor(hand, motor_id: int):
    """Reboot a latched motor mid-run and hold it again where it stands; the
    bits still latched afterwards ([] when cleared, None if it never answered)."""
    try:
        from orca_core.maintenance.guided_tension import reboot_and_hold
    except ImportError:
        raise RuntimeError("the installed orca_core cannot reboot a held motor")
    return reboot_and_hold(hand, int(motor_id))


def record_hold_tension(config) -> None:
    """Mark the hand tensioned after a plain hold-and-ratchet."""
    from orca_core.maintenance.guided_tension import record_hold_tension as record

    from orca_ui.hand.hand_store import has_folder

    if not has_folder(config):
        logger.warning("hold tension not recorded: no hand folder is known")
        return
    try:
        record(config)
    except Exception:
        logger.exception("recording the hold tension failed")


def range_stages() -> list[dict]:
    """orca_core's per-finger range-check stages (key, title, joints, pose)."""
    try:
        from orca_core.maintenance.guided_tension import DEFAULT_RANGE_STAGES
    except ImportError:
        return []
    return [stage.to_dict() for stage in DEFAULT_RANGE_STAGES]


def override_travel(hand, travel: dict[str, float]) -> None:
    """Score this maintenance hand against ``travel`` (motor degrees per joint)
    instead of the config's baseline. The hand's config is already a copy, so
    the supervisor's stays as loaded."""
    merged = {
        **hand.config.joint_motor_travel_dict,
        **{j: float(t) for j, t in travel.items()},
    }
    object.__setattr__(hand.config, "joint_motor_travel_dict", merged)


def set_max_current(hand, current_ma: float) -> None:
    hand.set_max_current(current_ma)


def set_joint_currents(hand, current_for_joint) -> None:
    """Per-motor current limits from a joint name -> mA function (wrist excluded)."""
    from orca_core.maintenance.guided_tension import joint_currents, per_motor_currents

    hand.set_max_current(
        per_motor_currents(hand.config, joint_currents(hand.config, current_for_joint))
    )


def _progress_key(config) -> str | None:
    """orca_core's key for a hand's tension progress: its folder's name, the id
    the connect filed it under, whatever detection made of the board."""
    return os.path.basename(config.hand_dir) if getattr(config, "hand_dir", "") else None


def tension_progress(config, scoring: str = "fraction") -> dict | None:
    """This hand's unfinished guided tensioning under ``scoring``: the best
    fraction per joint (fraction) or the last round's scores (slack)."""
    from orca_ui.hand.hand_store import has_folder

    try:
        from orca_core.maintenance.guided_tension import read_progress
    except ImportError:
        return None
    if not has_folder(config):
        return None
    try:
        return read_progress(config, _progress_key(config), scoring)
    except Exception:
        logger.exception("reading the tension progress failed")
        return None


def last_tension(config) -> dict | None:
    """The last guided tension that reached 100 %, or None (or a core without it)."""
    from orca_ui.hand.hand_store import has_folder

    try:
        from orca_core.maintenance.guided_tension import read_last_tension
    except ImportError:
        return None
    if not has_folder(config):
        return None
    try:
        return read_last_tension(config)
    except Exception:
        logger.exception("reading the last tension record failed")
        return None


def pose_from_fractions(hand, fractions: dict[str, float]) -> dict[str, float]:
    """Resolve ROM-fraction pose definitions to joint angles in degrees."""
    pose = hand.pose_from_fractions(fractions)
    return {j: float(v) for j, v in pose.as_dict().items() if v is not None}


def demo_definitions() -> dict[str, list[dict[str, float]]]:
    """orca_core's packaged demo poses as fraction-keyframe sequences.

    The presets carry poses only — playback timing is synthesized by the
    player (fixed per-segment duration). Deliberately not re-exported from
    the ``orca_core`` namespace, hence the explicit module import.
    """
    from orca_core.demo_poses import load_demo_poses

    return {
        name: [dict(demo.pose_fractions[pose]) for pose in demo.sequence]
        for name, demo in load_demo_poses().items()
    }


# ----- motor chain configuration (orca_core.maintenance.motor_chain) -----------
#
# Assembly-time motor ID'ing. orca_core ships this as an interaction-free
# library (progress/prompt callbacks + should_stop), so the wrappers here are
# deliberately thin — they exist only to keep every orca_core touchpoint
# inside the seam.


def known_motor_types() -> list[str]:
    from orca_core.constants import SUPPORTED_MOTOR_TYPES

    return list(SUPPORTED_MOTOR_TYPES)


def motor_models(motor_type: str) -> dict[str, str]:
    """{"finger": model, "wrist": model} for a motor family."""
    from orca_core.constants import MOTOR_MODELS

    return dict(MOTOR_MODELS[motor_type])


def chain_error_types() -> tuple[type, type]:
    """(MotorChainError, MotorChainAborted) for except clauses."""
    from orca_core.maintenance.motor_chain import (
        MotorChainAborted,
        MotorChainError,
    )

    return MotorChainError, MotorChainAborted


def resolve_motor_port(config, presence) -> str | None:
    """Motor bus port for chain work: the maintenance lease's probe result
    when it saw one, else the config's port / auto-detection."""
    if presence is not None and getattr(presence, "motor_port", None):
        return presence.motor_port
    from orca_core.maintenance.motor_chain import resolve_port

    port = getattr(config, "port", None)
    return resolve_port(
        None if port == "auto" else port, getattr(config, "motor_type", None)
    )


def detect_motor_type(port: str, progress_callback=None, chain_config: dict | None = None) -> str | None:
    """The family on ``port``: from a motor at factory defaults, else — given
    ``chain_config`` — from the configured chain that config describes."""
    from orca_core.maintenance.motor_chain import detect_motor_type as detect

    return detect(port, progress_callback=progress_callback, chain_config=chain_config)


def chain_config_mapping(config) -> dict:
    """The raw config mapping the motor-chain library works from."""
    return {
        "motor_ids": list(config.motor_ids),
        "joint_to_motor_map": dict(config.joint_to_motor_map or {}),
        "baudrate": getattr(config, "baudrate", None),
    }


def scan_bus(motor_type: str, port: str, baudrate: int,
             id_range: tuple[int, int]) -> list[dict]:
    """Ping ``id_range`` at one baud rate; rows of id / model_name / baud_rate.
    Opens and closes the port itself — the caller must hold the bus free."""
    from orca_core.maintenance.motor_chain import scan_motors

    return scan_motors(motor_type, port, baudrate, id_range)


def baud_rates(motor_type: str) -> list[int]:
    from orca_core.maintenance.motor_chain import valid_baudrates

    return list(valid_baudrates(motor_type))


def change_motor_id(motor_type: str, port: str, baudrate: int,
                    current_id: int, new_id: int) -> bool:
    """Re-program one motor's ID (EEPROM; torque goes off). The caller must
    hold the bus free."""
    from orca_core.maintenance.motor_chain import _config_session

    with _config_session(motor_type, [current_id], port, baudrate) as client:
        return bool(client.change_motor_id(current_id, new_id))


def change_motor_baud(motor_type: str, port: str, baudrate: int,
                      motor_id: int, new_baud: int) -> bool:
    """Re-program one motor's baud rate; it answers only at ``new_baud`` after."""
    from orca_core.maintenance.motor_chain import _config_session

    with _config_session(motor_type, [motor_id], port, baudrate) as client:
        return bool(client.change_motor_baudrate(motor_id, new_baud))


def build_chain_plan(config, port: str, motor_type: str):
    """MotorChainPlan from an OrcaHandConfig (the library takes the raw
    config mapping)."""
    from orca_core.maintenance.motor_chain import plan_motor_chain

    return plan_motor_chain(
        chain_config_mapping(config),
        port,
        motor_type,
    )


def run_chain_configure(
    plan, *, progress_callback, prompt_callback, should_stop
) -> list[int]:
    """Blocking guided assembly; returns the configured motor IDs."""
    from orca_core.maintenance.motor_chain import configure_motor_chain

    return configure_motor_chain(
        plan,
        progress_callback=progress_callback,
        prompt_callback=prompt_callback,
        should_stop=should_stop,
    )


def reset_motor(plan, motor: dict) -> bool:
    """Revert one motor, as scanned (id, baud_rate), to factory defaults."""
    from orca_core.maintenance.motor_chain import reset_motor_to_factory

    return reset_motor_to_factory(plan, motor["id"], motor["baud_rate"])


def reset_motors_once(plan, *, progress_callback, prompt_callback,
                      should_stop, all_rates: bool = False) -> list[dict]:
    """One reset pass over whatever is on the bus (the caller loops);
    ``all_rates`` also sweeps the baud rates hands never use."""
    from orca_core.maintenance.motor_chain import reset_all_motors

    return reset_all_motors(
        plan,
        progress_callback=progress_callback,
        prompt_callback=prompt_callback,
        all_rates=all_rates,
        should_stop=should_stop,
    )


# ----- fingertip numbering ---------------------------------------------------

_simulated_fingertip_bus: dict = {}


def open_tactile_link(presence, finger_to_sensor_id: dict | None = None,
                      mock: bool = False, retry_s: float = 0.0,
                      stop_event: threading.Event | None = None, probe=None):
    """(client, link) on the hand's tactile port for fingertip numbering.

    ``retry_s`` keeps re-discovering and reopening the port, for after the
    operator power-cycles the hand. ``probe`` returns the sensing ports
    (the supervisor's pinned-board probe); without it discovery is global.
    In mock mode a simulated board with one fresh fingertip (module 2)
    stands in; it persists across calls.
    """
    if mock:
        from orca_core.hardware.mock_hand_serial_link import MockHandSerialLink
        from orca_core.hardware.sensing.tactile_mock import (
            TactileMockState,
            install_tactile_mock,
        )

        state = _simulated_fingertip_bus.setdefault("state", None)
        if state is None:
            state = TactileMockState(connected_fingers=[])
            state.numbering.modules = [2]
            state.numbering.parts = {2: "PXSR-CMDDP18A"}
            _simulated_fingertip_bus["state"] = state
        link = MockHandSerialLink()
        install_tactile_mock(link, state)
    else:
        from orca_core.hardware.hand_serial_link import HandSerialLink
        from orca_core.hardware.sensing.serial_discovery import discover_sensing_ports

        deadline = time.monotonic() + retry_s
        sensing = getattr(presence, "sensing", None)
        while True:
            if stop_event is not None and stop_event.is_set():
                raise OperationStopped()
            if not getattr(sensing, "tactile", None):
                sensing = probe() if probe else discover_sensing_ports()
            error = None
            if getattr(sensing, "tactile", None):
                link = HandSerialLink(port=sensing.tactile, baudrate=sensing.tactile_baudrate)
                try:
                    return _connect_tactile(link, finger_to_sensor_id)
                except Exception as e:
                    error = e
                    sensing = None
            if time.monotonic() >= deadline:
                if error is not None:
                    raise RuntimeError(f"could not open the tactile sensor port: {error}") from error
                raise RuntimeError("no tactile sensor port found — is the hand plugged in and powered?")
            time.sleep(0.5)
    return _connect_tactile(link, finger_to_sensor_id)


def _connect_tactile(link, finger_to_sensor_id):
    from orca_core.hardware.tactile_client import TactileClient

    link.connect()
    try:
        client = TactileClient(link, finger_to_sensor_id=finger_to_sensor_id)
        client.connect()
    except Exception:
        link.disconnect()
        raise
    return client, link


def close_tactile_link(client, link) -> None:
    for closer in (getattr(client, "disconnect", None), getattr(link, "disconnect", None)):
        if closer is None:
            continue
        try:
            closer()
        except Exception:
            logger.exception("tactile link close failed")


def simulate_power_cycle() -> None:
    """Mock mode: apply a staged renumbering, as a real power cycle would."""
    from orca_core.hardware.sensing.tactile_mock import power_cycle

    state = _simulated_fingertip_bus.get("state")
    if state is not None:
        power_cycle(state)


def fingertip_numbering():
    """orca_core's fingertip-numbering module."""
    from orca_core.maintenance import fingertip_numbering as numbering

    return numbering


def fingertip_identities(tactile_client) -> dict | None:
    """{'identities': {finger: name}, 'mismatches': {finger: [expected, found]}},
    or None when the board's firmware doesn't report slot identities."""
    numbering = fingertip_numbering()
    try:
        identities = numbering.read_slot_identities(tactile_client)
    except numbering.FingertipNumberingUnsupported:
        return None
    mismatches = numbering.identity_mismatches(identities)
    return {
        "identities": identities,
        "mismatches": {f: list(pair) for f, pair in mismatches.items()},
    }

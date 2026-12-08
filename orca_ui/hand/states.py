"""Connection state machine vocabulary shared by supervisor, API, and frontend."""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum


class HandState(str, Enum):
    DISCONNECTED = "disconnected"
    DETECTING = "detecting"
    CONNECTING = "connecting"
    CONNECTED = "connected"
    DEGRADED = "degraded"       # connected, but with fewer capabilities than declared
    RECONNECTING = "reconnecting"
    MAINTENANCE = "maintenance"  # session closed, hardware lent to an operation


class ControlSource(str, Enum):
    """Who owns the joint-target channel. Exactly one owner at a time.

    TELEOP is reserved for the planned orca_teleop integration (a separate
    process streaming retargeted joint targets); engaging it will acquire
    control the same way an operation does.
    """

    MANUAL = "manual"
    OPERATION = "operation"
    TELEOP = "teleop"


@dataclass(frozen=True)
class Capabilities:
    """What the current session can actually do (vs. ``declared`` = config)."""

    motors: bool = False
    tactile: bool = False
    encoders: bool = False
    feedback_loop: bool = False
    declared: dict = field(default_factory=dict)

    @property
    def degraded(self) -> bool:
        return (
            self.declared.get("motors", False) > self.motors
            or self.declared.get("tactile", False) > self.tactile
            or self.declared.get("encoders", False) > self.encoders
        )


@dataclass(frozen=True)
class StatusSnapshot:
    state: HandState
    # True from the moment maintenance hands the bus back until a session is
    # live again. The reconnect that follows is routine, not a fault, and a
    # front-end that cannot tell the two apart makes a normal exit from
    # calibration look like an unstable hand.
    leaving_maintenance: bool
    capabilities: Capabilities | None
    torque_enabled: bool
    message: str
    ports: dict
    since: float
    # Which hand config is in force. Streamed because it is not fixed for the
    # process: with no model pinned on the command line, the supervisor
    # re-derives it from the hardware, and the browser refetches /hand/info
    # when it sees this change.
    model: str = ""
    side: str = ""
    # False while the model is still detection's to revise; True once the
    # command line or the browser named one. The picker shows which of the
    # two is in force, so it rides along here rather than being polled.
    model_pinned: bool = True
    # True while a human has asked for the hardware back: the auto-connect
    # ladder is suspended and DISCONNECTED is a resting state, not a search.
    released: bool = False
    # Device path of the board this console is pinned to; None = first board
    # to answer. Rides along for the same reason model_pinned does: the
    # picker shows which policy is in force.
    board_pinned: str | None = None
    # Device classes the config declares that this session did not get, and
    # whether the supervisor is still probing for them. It stops after a few
    # attempts, so the UI offers an explicit rescan instead of implying the
    # console is still looking.
    missing: tuple[str, ...] = ()
    # Of those, the ones the hand itself refused (port answered, device did
    # not) as opposed to simply absent. The two need different words in the
    # UI and only the absent ones are worth probing for.
    refused: tuple[str, ...] = ()
    rescanning: bool = False
    # Hardware version in force (200 = v2.0, 210 = v2.1; None = unknown), the
    # one chosen in the console for this session (None = not chosen), and what
    # the board reports (None with no board).
    hardware_version: int | None = None
    hardware_version_override: int | None = None
    board_hardware_version: int | None = None
    # Bare motor mode: the config was synthesised from a bus scan, so there is
    # no hand behind it. Views that pose a hand or map joints are meaningless
    # here and the browser hides them.
    bare: bool = False
    # What the board says about running alone (orca_ui.hand.boardrun.survey),
    # as last asked while its port was free; None when no board answered.
    board_run: dict | None = None

    def as_dict(self) -> dict:
        caps = None
        if self.capabilities is not None:
            caps = {
                "motors": self.capabilities.motors,
                "tactile": self.capabilities.tactile,
                "encoders": self.capabilities.encoders,
                "feedback_loop": self.capabilities.feedback_loop,
                "declared": dict(self.capabilities.declared),
                "degraded": self.capabilities.degraded,
            }
        return {
            "state": self.state.value,
            "leaving_maintenance": self.leaving_maintenance,
            "capabilities": caps,
            "torque_enabled": self.torque_enabled,
            "message": self.message,
            "ports": dict(self.ports),
            "since": self.since,
            "model": self.model,
            "side": self.side,
            "model_pinned": self.model_pinned,
            "released": self.released,
            "board_pinned": self.board_pinned,
            "missing": list(self.missing),
            "refused": list(self.refused),
            "rescanning": self.rescanning,
            "bare": self.bare,
            "hardware_version": self.hardware_version,
            "hardware_version_override": self.hardware_version_override,
            "board_hardware_version": self.board_hardware_version,
            "board_run": self.board_run,
        }

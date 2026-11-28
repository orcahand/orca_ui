"""Background thread owning the hand lifecycle: detect → connect → watch.

The supervisor is the only place sessions are created or destroyed. It
publishes :class:`StatusSnapshot` on every transition via ``on_status`` and
hands the live session to callers through the thread-safe :attr:`session`
property. Auto-connect never enables torque or moves the hand.

It also owns the *model*. Unless the command line pinned one, which hand
config is in force is a running conclusion rather than a startup decision:
every detection pass re-reads the side and sensing capabilities the boards
report, so a hand that was powered off at startup — or a different hand
plugged in later — is adopted rather than forced into the guess the CLI made
against an empty bus.

:meth:`HandSupervisor.select_model` is the other way in: a hand with no ORCA
board to answer ``ORCA_ID?`` can be told apart from an empty bus but never
sided, so the operator names it instead and the choice is pinned exactly as
``--model`` would have pinned it.
"""

from __future__ import annotations

import logging
import os
import threading
import time
from dataclasses import dataclass, replace
from typing import Callable, Optional

from orca_core import HandDetection
from orca_core.constants import normalize_hardware_version
from orca_core.hand_config import (
    OrcaHandConfig,
    OrcaHandTouchConfig,
    _resolve_config_path,
)
from orca_core.utils.utils import read_yaml

from orca_core.hardware.sensing.serial_discovery import (
    SensingPorts,
    oh_board_ports,
)

from orca_ui.hand.boards import SeveralHandsError, detect_pinned_board
from orca_ui.hand.hand_store import hardware_version_in_force, settled_config
from orca_ui.hand.detection import (
    HardwarePresence,
    names_a_hand,
    presence_from_detection,
    probe_hardware,
    run_detection,
)
from orca_ui.hand.sessions import (
    HandSession,
    SessionConnectError,
    connect_session,
    declared_capabilities,
)
from orca_ui.hand.states import HandState, StatusSnapshot
from orca_ui.settings import UiSettings

logger = logging.getLogger(__name__)

DETECT_BACKOFF_START_S = 2.0
DETECT_BACKOFF_MAX_S = 10.0
HEALTH_PERIOD_S = 2.0
UPGRADE_PROBE_PERIOD_S = 10.0
MOTOR_FAILURES_BEFORE_RECONNECT = 3

UPGRADE_PROBE_ATTEMPTS = 2
"""Probes for declared hardware the connect ladder could not reach, after
which the supervisor stops looking until a human asks again.

A device that is declared but absent is usually absent for a reason the
console cannot fix by looking again — an uncalibrated encoder pass, an
unplugged sensor chain, a board flashed without its sensing tier. Retrying
forever means opening serial ports every
:data:`UPGRADE_PROBE_PERIOD_S` for the life of the session, which is both
noise in the log and traffic on a shared bus.

Two: one on the first health tick after connecting, one a period later to
catch a device that was still coming up, and then the operator's call. More
than that is a minute of scanning to reach the same answer."""

MODEL_CONFIRM_PROBES = 3
"""Model re-checks to run after connecting at a model that could still be an
understatement. A hand that has just been powered on can answer on the motor
bus a moment before its encoder stream is flowing, which reads as a simpler
hand than it is; these probes (one per :data:`UPGRADE_PROBE_PERIOD_S`) catch
the late arrival. Bounded because the probe opens serial ports, and a hand
that genuinely has no sensors would otherwise be probed forever."""


def _board_serials() -> dict[str, str]:
    """Every controller board CDC's USB serial by device path, from the system's listing (no port
    is opened). A board re-plugged into another port keeps its serial, not its path."""
    import serial.tools.list_ports
    from orca_core.constants import KNOWN_VIDS
    return {p.device: p.serial_number for p in serial.tools.list_ports.comports()
            if p.vid in KNOWN_VIDS["oh_board"] and p.serial_number}


def load_config(config_path: str):
    """Load the model config with the same class selection as the factory.

    Current limits the yaml leaves to ``default`` resolve here when it names
    the motor family; otherwise they stay ``default`` until a session connects
    and orca_core learns the family from the bus.
    """
    raw = read_yaml(config_path) or {}
    config_cls = OrcaHandTouchConfig if "sensors" in raw else OrcaHandConfig
    config = config_cls.from_config_path(config_path=config_path)
    if config.motor_type is not None and hasattr(config, "with_family_currents"):
        from orca_core.hardware.motor_factory import motor_client_class

        config = config.with_family_currents(motor_client_class(config.motor_type))
    return config


def model_name_of(config) -> str:
    """The bundled-model name a config came from (its directory name)."""
    return os.path.basename(os.path.dirname(config.config_path))


RELEASED_MESSAGE = "disconnected on request — press Reconnect to search again"


class HandBusyError(RuntimeError):
    """An operation holds the hardware, so the request cannot be honoured."""


class ModelSelectError(RuntimeError):
    """A requested model cannot be put in force."""


@dataclass(frozen=True)
class MaintenanceLease:
    """Proof that the supervisor released the hardware to an operation.

    ``presence`` is the post-teardown port probe (None in mock mode, where
    real serial discovery is skipped)."""

    kind: str
    presence: object | None = None


class HandSupervisor(threading.Thread):
    def __init__(
        self,
        settings: UiSettings,
        on_status: Callable[[StatusSnapshot], None] | None = None,
        on_session_ready: Callable[[HandSession], None] | None = None,
        on_error: Callable[[str], None] | None = None,
        on_model_changed: Callable[[object], None] | None = None,
        on_connection_lost: Callable[[str], None] | None = None,
    ):
        super().__init__(name="HandSupervisor", daemon=True)
        self._settings = settings
        self._on_status = on_status or (lambda snapshot: None)
        self._on_session_ready = on_session_ready or (lambda session: None)
        self._on_error = on_error or (lambda message: None)
        # A lost or failed connection: a front-end drops it once a session is up again.
        self._on_connection_lost = on_connection_lost or self._on_error
        self._on_model_changed = on_model_changed or (lambda config: None)

        self.config = load_config(settings.config_path)
        self._declared = declared_capabilities(
            self.config, settings.engage_feedback,
            motors_enabled=settings.motors_enabled)
        # Mock mode has no bus to ask, so its model is its own answer.
        self._model_pinned = bool(settings.model_pinned or settings.mock)
        self._model_probes_left = 0
        # Probes left for hardware the config declares but this session did
        # not get; re-armed by request_rescan().
        self._upgrade_probes_left = 0
        # Board pin: None = auto, the one hand board (asks with several). Read/written under the
        # GIL only (str swap), like _model_pinned.
        self._board_pinned: str | None = settings.board or None
        self._pinned_identity = None
        # Unpinned: the board the last session connected to. The rescan and a
        # maintenance lease ask that board; a reconnect looks machine-wide again.
        self._auto_board: str | None = None
        # The pinned board's USB serial, learnt while it is on its path: where it is found
        # again after a replug moved it to another port (_follow_pin).
        self._pinned_serial: str | None = None
        # The connected hand's serial (or board id) from its last connect;
        # None in mock mode, without a board, and for boards that report no identity.
        self._hand_id: str | None = None
        self._identity = None  # the full OrcaBoardInfo behind _hand_id
        # The hardware version the board last reported; None with no board.
        self._board_hardware_version: int | None = None
        # A version chosen in the console for this session only, and the board
        # id of the hand it was chosen for: "" for a hand with no board, None
        # when chosen with no hand connected (the next hand to connect takes it).
        self._version_override: int | None = None
        self._override_hand: str | None = None
        # Bumped whenever the config in force or the version choice changes, so
        # a connect that raced one is never published.
        self._config_generation = 0
        # Set while maintenance hands the bus back and the session is being
        # rebuilt, so a front-end can say so instead of showing the hand as
        # lost.
        self._leaving_maintenance = False

        self._lock = threading.Lock()
        self._session: Optional[HandSession] = None
        self._ready_session: Optional[HandSession] = None  # its ready hook has run
        self._state = HandState.DISCONNECTED
        self._message = "starting"
        self._ports: dict = {}
        self._torque_enabled = False
        self._since = time.time()

        self._wake = threading.Event()
        self._stop_event = threading.Event()
        self._backoff = DETECT_BACKOFF_START_S
        self._motor_failures = 0
        self._last_upgrade_probe = 0.0
        self._tactile_health = (0, time.time())  # (frames_ok, last_progress_ts)

        # Maintenance lease: teardown always executes on the supervisor
        # thread (the single owner of sessions) so lease entry serializes
        # with connect/health by construction — no fresh session can appear
        # while an operation holds the hardware.
        self._maintenance_kind: str | None = None
        self._in_maintenance = False
        self._maintenance_ack = threading.Event()

        # Set by disconnect(): the ladder stops climbing until someone asks
        # for the hand back.
        self._released = False

    # ----- public API -------------------------------------------------------

    @property
    def session(self) -> Optional[HandSession]:
        with self._lock:
            return self._session

    @property
    def session_ready(self) -> bool:
        """True once the current session's ready hook (stream autostart and
        the like) has finished; a session is published before that runs."""
        with self._lock:
            return self._session is not None and self._ready_session is self._session

    @property
    def model_name(self) -> str:
        return model_name_of(self.config)

    @property
    def hand_id(self) -> str | None:
        return self._hand_id

    @property
    def identity(self):
        return self._identity

    @property
    def board_hardware_version(self) -> int | None:
        return self._board_hardware_version

    @property
    def hardware_version_override(self) -> int | None:
        return self._version_override

    def set_hardware_version(self, version: int | None) -> None:
        """Run the connected hand as ``version`` for this session, or
        (``None``) go back to the board's. Nothing is written anywhere.
        Reconnects when the version in force changes: the joint↔motor map is
        installed by connect.
        """
        with self._lock:
            if self._maintenance_kind is not None or self._in_maintenance:
                raise HandBusyError(
                    "an operation holds the hand — stop it before changing "
                    "the hardware version")
            self._version_override = normalize_hardware_version(version)
            connected = self._session is not None
            self._override_hand = (self._hand_id or "") if connected and version is not None else None
            self._config_generation += 1
        logger.info("hardware version %s for this session",
                    "back to the board's" if version is None else f"set to {self._version_override}")
        if self._apply_hardware_version(self._board_hardware_version):
            self._teardown_session("hardware version changed — reconnecting")
            self._backoff = DETECT_BACKOFF_START_S
            self._wake.set()
        self._publish()

    def _settle_override_owner(self, board_id: str | None) -> bool:
        """The hand with board id ``board_id`` (None: no board) connected: a
        version chosen with no hand connected becomes its; one chosen for a
        hand with another board id is dropped. A hand with no board never
        drops one. True when one was dropped."""
        if self._version_override is None:
            return False
        if self._override_hand is None:
            self._override_hand = board_id or ""
            return False
        if board_id is None or board_id == self._override_hand:
            return False
        logger.info("hardware version choice for %s dropped: %s connected",
                    self._override_hand or "a hand with no board", board_id)
        self._version_override = None
        self._override_hand = None
        return True

    def _version_in_force(self, board_version: int | None, config=None) -> tuple[int | None, object]:
        """(the version in force, the model's config fresh from its file)."""
        fresh = load_config((config or self.config).config_path)
        return hardware_version_in_force(
            override=self._version_override, board=board_version,
            model=fresh.hardware_version), fresh

    def _apply_hardware_version(self, board_version: int | None) -> bool:
        """Put in force the session's choice, else the board's version, else
        the model's. Returns True when that changed the config in force."""
        board_version = normalize_hardware_version(board_version)
        self._board_hardware_version = board_version
        if self._settings.bare:
            return False
        version, fresh = self._version_in_force(board_version)
        if version == self.config.hardware_version:
            return False
        self._install_config(self._in_hand_folder(fresh.with_hardware_version(version)))
        return True

    def _forget_hand(self) -> None:
        """No hand known: the config in force is the model's, filed under no folder."""
        if self._settings.bare:
            self._set_hand_folder("", "")
            return
        _version, fresh = self._version_in_force(self._board_hardware_version)
        with self._lock:
            self.config = replace(fresh.with_hardware_version(self.config.hardware_version),
                                  hand_dir="", calibration_path="")

    def _in_hand_folder(self, config):
        """``config`` filed under the folder of the hand the config in force is filed under."""
        return replace(config, hand_dir=self.config.hand_dir,
                       calibration_path=self.config.calibration_path)

    def _set_hand_folder(self, hand_dir: str, calibration_path: str) -> None:
        """File the config in force under a hand's folder: setup records and the
        fresh hands operations build go there. Empty strings: no hand known."""
        with self._lock:
            if (self.config.hand_dir, self.config.calibration_path) != (hand_dir, calibration_path):
                self.config = replace(self.config, hand_dir=hand_dir,
                                      calibration_path=calibration_path)

    def _probeable_devices(self, session) -> tuple[str, ...]:
        """Missing devices a probe could still find: the ones whose port was
        absent, not the ones whose device answered and refused."""
        refused = set(getattr(session, "refused", ()))
        return tuple(name for name in self._missing_devices(session.caps)
                     if name not in refused)

    def _missing_devices(self, caps) -> tuple[str, ...]:
        """Device classes the config declares that this session did not get,
        in the order the badges read."""
        if caps is None:
            return ()
        return tuple(
            name for name in ("motors", "tactile", "encoders")
            if self._declared.get(name) and not getattr(caps, name, False)
        )

    def status(self) -> StatusSnapshot:
        config = self.config
        with self._lock:
            caps = self._session.caps if self._session else None
            return StatusSnapshot(
                missing=self._missing_devices(caps),
                refused=tuple(sorted(
                    set(getattr(self._session, "refused", ()))
                    & set(self._missing_devices(caps)))),
                rescanning=self._upgrade_probes_left > 0,
                bare=self._settings.bare,
                research=self._settings.research_ui,
                state=self._state,
                leaving_maintenance=self._leaving_maintenance,
                capabilities=caps,
                torque_enabled=self._torque_enabled,
                message=self._message,
                ports=dict(self._ports),
                since=self._since,
                model=model_name_of(config),
                side=str(config.type),
                model_pinned=self._model_pinned,
                released=self._released,
                board_pinned=self._board_pinned,
                hardware_version=config.hardware_version,
                hardware_version_override=self._version_override,
                board_hardware_version=self._board_hardware_version,
            )

    def set_torque_flag(self, enabled: bool) -> None:
        with self._lock:
            self._torque_enabled = enabled
        self._publish()

    def request_rescan(self) -> None:
        """Look again for declared hardware this session did not get.

        The automatic probes stop after :data:`UPGRADE_PROBE_ATTEMPTS` so a
        permanently short-handed hand is not scanned forever; this is how an
        operator says "I plugged it in / calibrated it, try again" without
        dropping the session the way a reconnect would.
        """
        session = self.session
        refused = set(getattr(session, "refused", ())) if session else set()
        self._upgrade_probes_left = UPGRADE_PROBE_ATTEMPTS
        # Probe on the next health tick rather than waiting out the period.
        self._last_upgrade_probe = 0.0
        if refused:
            # No probe can undo a refusal — the tier has to be attempted
            # again, which means a fresh connection. This is the operator
            # saying "I calibrated it / plugged it in, try properly".
            self._released = False
            self._teardown_session(
                f"rescan: re-attempting {', '.join(sorted(refused))}")
            self._backoff = DETECT_BACKOFF_START_S
        self._publish()
        self._wake.set()

    def request_reconnect(self) -> None:
        """Drop the session and redial. Also the way back from
        :meth:`disconnect` — it lifts the hold."""
        self._released = False
        self._teardown_session("reconnect requested")
        self._wake.set()

    def disconnect(self) -> None:
        """Close the session and stay closed until asked to reconnect.

        The connect ladder is relentless by design: it exists so a hand that
        was powered off, or briefly unplugged, comes back without anyone
        touching the console. That is the wrong behaviour when a human wants
        the ports *free* — to power the hand down, to move the USB cable, or
        to run orca_core's own scripts against the same bus while the console
        stays open. This is how they get them.

        Torque goes off on the way out: closing the session disables it, and
        a released supervisor never opens another.
        """
        with self._lock:
            if self._maintenance_kind is not None or self._in_maintenance:
                raise HandBusyError(
                    "an operation holds the hand — stop it before "
                    "disconnecting")
            self._released = True
            session, self._session = self._session, None
            self._torque_enabled = False
        self._set_state(HandState.DISCONNECTED, RELEASED_MESSAGE, ports={})
        if session is not None:
            try:
                session.close()
            except Exception:
                logger.exception("session close failed on disconnect")
        self._wake.set()

    def select_model(self, model_name: str | None,
                     model_version: str | None = None) -> str:
        """Put a model in force by name, or (``None``) hand the choice back
        to detection. Returns the model name now in force.

        A named model is *pinned*: detection stops revising it, exactly as
        ``--model`` does. That is the point of the call — the hands that need
        it are the ones detection cannot name, and a guess must not be
        allowed to overwrite the answer.

        Whatever session exists was opened against the old config, so a
        change reconnects: the joint↔motor map, gains and ROMs are installed
        by ``connect()`` and nothing short of a fresh one replaces them.
        Selecting the model already pinned is a no-op instead, so re-picking
        it never costs a live hand its torque.
        """
        with self._lock:
            if self._maintenance_kind is not None or self._in_maintenance:
                raise HandBusyError(
                    "an operation holds the hand — stop it before changing "
                    "the model")
            was_pinned = self._model_pinned

        if model_name is None:
            if self._settings.mock:
                # Nothing to ask: mock mode has no bus, so its model can only
                # ever be the one it was told to simulate.
                raise ModelSelectError(
                    "mock mode has no hardware to detect a model from")
            self._model_pinned = False
            self._model_probes_left = 0
            logger.info("model choice handed back to detection")
        else:
            if model_name == self.model_name:
                # Already the config in force. All that can be left to do is
                # take it out of detection's hands; the session stays up.
                if was_pinned:
                    return self.model_name
                self._model_pinned = True
                self._model_probes_left = 0
                logger.info("model %s pinned", model_name)
                self._publish()
                return self.model_name
            try:
                config = load_config(
                    self._config_path_for(
                        model_name,
                        model_version or self._settings.model_version))
            except Exception as e:
                raise ModelSelectError(
                    f"could not load model {model_name!r}: {e}")
            logger.info("model selected: %s (was %s)",
                        model_name, self.model_name)
            self._model_pinned = True
            self._model_probes_left = 0
            self._install_config(config)

        # Naming a model is an ask to run it, so it lifts a disconnect hold
        # like select_board() does.
        self._released = False
        self._teardown_session("model changed — reconnecting")
        self._backoff = DETECT_BACKOFF_START_S
        self._publish()
        self._wake.set()
        return self.model_name

    def select_board(self, device: str | None) -> None:
        """Pin the console to one board by device path, or (``None``) let it
        take the one board that answers as a hand. Reconnects on any change.

        The pin is what makes two consoles on one machine deterministic:
        a pinned supervisor probes and opens only that board's CDCs, so two
        dashboards can never trade hands behind the operators' backs. It is
        deliberately orthogonal to :meth:`select_model` — the pin says which
        *hardware* is ours, the model says what to run it as.
        """
        if self._settings.mock:
            raise ModelSelectError("mock mode has no boards to pin")
        with self._lock:
            if self._maintenance_kind is not None or self._in_maintenance:
                raise HandBusyError(
                    "an operation holds the hand — stop it before changing "
                    "the board")
            if device == self._board_pinned:
                return
            self._board_pinned = device
            self._pinned_serial = None
            self._auto_board = None
            # Naming a board is an ask to connect to it, so it also lifts a
            # disconnect hold — same contract as request_reconnect().
            self._released = False
        logger.info("board %s",
                    f"pinned to {device}" if device else "handed back to auto")
        self._teardown_session("board changed — reconnecting")
        self._backoff = DETECT_BACKOFF_START_S
        self._publish()
        self._wake.set()

    def enter_maintenance(self, kind: str, timeout: float = 15.0,
                          probe: bool = True) -> MaintenanceLease:
        """Hand the hardware to an operation: the run loop tears the session
        down, suspends health checks and reconnects, and acks. Blocks the
        calling (operation) thread until the hardware is actually free.
        ``probe=False`` skips the port probe that follows, for an operation
        that only needs the motor port and resolves it itself."""
        with self._lock:
            if self._released:
                raise RuntimeError(
                    "hand released — reconnect before running an operation")
            if self._maintenance_kind is not None or self._in_maintenance:
                raise RuntimeError("maintenance already active")
            self._maintenance_kind = kind
            self._maintenance_ack.clear()
        self._wake.set()
        if not self._maintenance_ack.wait(timeout=timeout):
            with self._lock:
                self._maintenance_kind = None
                # The run loop may have flipped to MAINTENANCE in the same
                # instant we gave up — with no lease holder left, roll the
                # supervisor back or it idles in MAINTENANCE forever.
                entered_anyway = self._in_maintenance
            if entered_anyway:
                self.exit_maintenance()
            raise RuntimeError("supervisor did not release the hand in time")
        presence = None
        if self._settings.bare:
            presence = self._bare_presence()
        elif not self._settings.mock and probe:
            # Ports are closed now — a probe finally sees the real picture.
            try:
                presence = self._probe_hardware()
            except Exception:
                logger.exception("maintenance port probe failed")
        return MaintenanceLease(kind=kind, presence=presence)

    def _bare_presence(self) -> "HardwarePresence":
        """Presence for bare motor mode, taken from the config rather than probed.

        The bus scan at startup already resolved the port, family and rate, and
        a bare config declares no sensing at all. Probing again could only
        wander onto another adapter and contradict what the operator was shown.
        """
        return HardwarePresence(motor_port=self.config.port,
                                sensing=SensingPorts(tactile=None, encoder=None))

    def _probe_hardware(self):
        """Port probe for a maintenance lease, scoped to the pinned board
        when one is pinned — an operation drives the pinned hand or nothing.
        The global probe would happily resolve another console's hand the
        moment its ports were free, and calibration would then drive it."""
        if self._follow_pin(say=False):
            return presence_from_detection(
                self.config, detect_pinned_board(self._board_pinned),
                fallback_motor_scan=False)
        if self._auto_board:
            return presence_from_detection(
                self.config, self._detect_auto_board(identity=self._identity),
                fallback_motor_scan=False)
        try:
            return probe_hardware(self.config)
        except SeveralHandsError as e:
            logger.warning("maintenance port probe: %s", e)
            return presence_from_detection(self.config, None, fallback_motor_scan=False)

    def _detect_auto_board(self, identity=None):
        """Scoped detection of the board the last unpinned session ran, None
        when another board (another identity) is on that path now. A dedicated
        tactile adapter stays this hand's, as at connect."""
        from orca_core.hardware.sensing.serial_discovery import find_tactile_port
        detection = detect_pinned_board(self._auto_board, identity=identity,
                                        tactile_port=find_tactile_port())
        own = getattr(self._identity, "hand_id", None)
        if detection is not None and own and getattr(detection.identity, "hand_id", None) != own:
            return None
        return detection

    def exit_maintenance(self) -> None:
        """Return the hardware; the supervisor reconnects via the normal ladder."""
        with self._lock:
            self._maintenance_kind = None
            self._in_maintenance = False
            released = self._released
        self._backoff = DETECT_BACKOFF_START_S
        if released:
            self._set_state(HandState.DISCONNECTED, RELEASED_MESSAGE, ports={})
        else:
            # Flagged so a front-end can tell this reconnect apart from a
            # hand that dropped: it is the expected end of an operation.
            with self._lock:
                self._leaving_maintenance = True
            self._set_state(HandState.DETECTING, "leaving maintenance")
        self._wake.set()

    def _config_path_for(self, model_name: str,
                         model_version: str | None) -> str:
        """The config.yaml a selected model name resolves to.

        The mock's own model is not one of orca_core's, so it does not
        resolve — but it is re-materializable, which keeps it a choice after
        switching the simulated hand to a bundled model and back.
        """
        from orca_ui.mock import MOCK_MODEL_NAME, materialize_mock_model

        if self._settings.mock and model_name == MOCK_MODEL_NAME:
            return materialize_mock_model()
        return _resolve_config_path(None, model_version=model_version,
                                    model_name=model_name)

    def shutdown(self) -> None:
        self._stop_event.set()
        self._wake.set()
        self.join(timeout=5.0)
        self._teardown_session("shutdown")

    # ----- thread body ------------------------------------------------------

    def run(self) -> None:
        self._set_state(HandState.DETECTING, "searching for hardware")
        while not self._stop_event.is_set():
            if self._process_maintenance_request():
                continue
            if self._maintenance_active():
                self._wake.wait(timeout=1.0)
                self._wake.clear()
                continue
            if self._released:
                # Hands off: no probing, no connecting, no port opening at
                # all — the point of the hold is that the bus is someone
                # else's until request_reconnect() lifts it.
                self._wake.wait(timeout=1.0)
                self._wake.clear()
                continue
            if self.session is None:
                delay = self._try_connect()
            else:
                delay = self._health_tick()
            self._wake.wait(timeout=delay)
            self._wake.clear()

    def _maintenance_active(self) -> bool:
        with self._lock:
            return self._in_maintenance

    def _process_maintenance_request(self) -> bool:
        """Run-loop-owned lease entry: close the session, flip to
        MAINTENANCE, and ack the waiting operation thread."""
        with self._lock:
            pending = self._maintenance_kind is not None and not self._in_maintenance
            kind = self._maintenance_kind
        if not pending:
            return False
        with self._lock:
            session, self._session = self._session, None
            self._torque_enabled = False
        if session is not None:
            try:
                session.close()
            except Exception:
                logger.exception("session close failed entering maintenance")
        with self._lock:
            # The waiting operation may have timed out mid-teardown and
            # cleared the request (enter_maintenance raised) — entering
            # MAINTENANCE now would strand the supervisor with no lease
            # holder to ever call exit_maintenance.
            if self._maintenance_kind is None:
                logger.warning(
                    "maintenance request for %s abandoned mid-teardown — "
                    "resuming the detection ladder", kind)
                abandoned = True
            else:
                abandoned = False
                self._in_maintenance = True
        if abandoned:
            self._backoff = DETECT_BACKOFF_START_S
            self._set_state(HandState.DETECTING,
                            "maintenance request abandoned — reconnecting")
            return True
        self._set_state(HandState.MAINTENANCE, f"hand handed to {kind}")
        self._maintenance_ack.set()
        return True

    # ----- internals --------------------------------------------------------

    def _publish(self) -> None:
        self._on_status(self.status())

    def _set_state(self, state: HandState, message: str, ports: dict | None = None) -> None:
        with self._lock:
            self._state = state
            self._message = message
            if ports is not None:
                self._ports = ports
            self._since = time.time()
        logger.info("hand state -> %s: %s", state.value, message)
        self._publish()

    def _follow_pin(self, say: bool = True) -> str | None:
        """The pinned board's path now. Its USB serial is learnt while it is there; once its path
        is gone (unplugged, or re-plugged into another port), a board with that serial on another
        path is the pinned board: the pin moves there, said in the log and (`say`; not during a
        maintenance lease) the status line."""
        pin = self._board_pinned
        if not pin or self._settings.mock:
            return pin
        try:
            serials = _board_serials()
        except Exception:                      # no listing: the pin as it is
            return pin
        if pin in serials:
            with self._lock:                   # learnt for this pin only: another chosen meanwhile is not it
                if self._pinned_serial is None and self._board_pinned == pin:
                    self._pinned_serial = serials[pin]
            if serials[pin] == self._pinned_serial:
                return pin
        moved = sorted(d for d, s in serials.items() if s == self._pinned_serial and d != pin)
        if not self._pinned_serial or not moved:
            return pin
        with self._lock:
            if self._board_pinned != pin:      # changed meanwhile: that choice stands
                return self._board_pinned
            self._board_pinned = moved[0]
        note = (f"pinned board (USB serial {self._pinned_serial[:12]}…) moved from {pin} to {moved[0]} "
                "(re-plugged): following it")
        logger.warning(note)
        if say:
            self._set_state(HandState.DETECTING, note)
        return moved[0]

    def _try_connect(self) -> float:
        self._follow_pin()
        pin = self._board_pinned
        self._set_state(HandState.DETECTING,
                        f"searching for board {pin}" if pin
                        else "searching for hardware")
        presence = None
        if self._settings.bare:
            presence = self._bare_presence()
        elif not self._settings.mock:
            # Nothing is connected, so every port is free and this detection
            # sees the whole hand — the one moment its answer is authoritative
            # about which model this is. Adopting it here also means the
            # presence below is resolved against the *new* config's declared
            # capabilities, off the same probe.
            if pin:
                detection = detect_pinned_board(pin)
                if detection is None:
                    # The pin means this board or nothing: no wider probe, no
                    # VID fallback — just wait for it to come back.
                    self._set_state(
                        HandState.DETECTING,
                        f"pinned board {pin} not answering (unplugged, "
                        "powered off, or held by another process) — retrying")
                    delay = self._backoff
                    self._backoff = min(self._backoff * 1.5,
                                        DETECT_BACKOFF_MAX_S)
                    return delay
                self._adopt_model(detection)
                presence = presence_from_detection(self.config, detection,
                                                   fallback_motor_scan=False)
            else:
                try:
                    detection = run_detection(self.config,
                                              force=not self._model_pinned)
                except SeveralHandsError as e:
                    # Never the first to answer: the operator pins one.
                    self._set_state(HandState.DETECTING, str(e))
                    delay = self._backoff
                    self._backoff = min(self._backoff * 1.5,
                                        DETECT_BACKOFF_MAX_S)
                    return delay
                if self._board_motor_bus_unresolved(detection):
                    # A board answered but its motor CDC is held by another
                    # process: connecting now would leave it out, or (via a
                    # fallback) wire this board's sensors to another hand's motors.
                    self._set_state(
                        HandState.DETECTING,
                        "controller board answered but its motor port did "
                        "not — retrying")
                    delay = self._backoff
                    self._backoff = min(self._backoff * 1.5,
                                        DETECT_BACKOFF_MAX_S)
                    return delay
                self._adopt_model(detection)
                presence = presence_from_detection(self.config, detection)
        detection = getattr(presence, "detection", None)
        identity = getattr(detection, "identity", None)
        # Every connect says which hand this is: a board without an identity, or
        # no board, must not inherit the last board's records.
        hand_id = getattr(identity, "hand_id", None) or None
        if hand_id != self._hand_id:
            logger.info("hand identity %s -> %s", self._hand_id or "none", hand_id or "none")
            # Another hand: the last one's folder and measured ranges are not this one's.
            self._forget_hand()
        self._hand_id = hand_id
        self._identity = identity if hand_id else None
        if identity is not None and self._board_pinned:
            # Kept so a later probe can start from it once the pinned CDC is held.
            self._pinned_identity = identity
        if not self._board_pinned:
            self._auto_board = (
                (presence.motor_port or detection.sensing_port)
                if hand_id and presence is not None else None)
        self._apply_hardware_version(getattr(identity, "hw_version", None))
        with self._lock:
            config, generation = self.config, self._config_generation
        try:
            session = connect_session(self._settings, config, presence=presence,
                                      hardware_version=self._version_override)
        except SessionConnectError as e:
            detail = "; ".join(e.attempts) if e.attempts else str(e)
            self._set_state(HandState.DETECTING,
                            f"no connection: {detail} — retrying")
            delay = self._backoff
            self._backoff = min(self._backoff * 1.5, DETECT_BACKOFF_MAX_S)
            return delay
        except Exception as e:
            logger.exception("unexpected connect failure")
            self._on_connection_lost(f"connect failed unexpectedly: {e}")
            self._set_state(HandState.DETECTING, f"connect error: {e} — retrying")
            delay = self._backoff
            self._backoff = min(self._backoff * 1.5, DETECT_BACKOFF_MAX_S)
            return delay

        if self._stale(generation, pin):
            self._close_stale_session(session)
            return 0.1

        # Enforce the auto-connect contract physically, not just in the flag:
        # motor clients historically enabled torque inside connect().
        if session.caps.motors:
            try:
                session.hand.disable_torque()
            except Exception:
                logger.exception("post-connect torque disable failed")
        session.read_fingertip_identities()
        # orca_core's connect asks the board itself, so it has the identity
        # even when detection missed it.
        self._hand_id = getattr(session.hand, "board_hand_id", None) or self._hand_id
        self._settle_override_owner(self._hand_id)
        settled, agrees = self._settled_config(config, session)
        if not agrees:
            if self._apply_hardware_version(self._board_hardware_version):
                # The hand settled on another version than the one now in force
                # (a choice made for another hand was dropped): reconnect as this one.
                self._close_stale_session(session)
                return 0.1
            logger.warning("the hand runs hardware version %s, not %s; running it as it is",
                           session.hand.config.hardware_version, config.hardware_version)

        with self._lock:
            # Re-checked under the lock: a model, version or board change that
            # landed during the connect must not see this session published.
            stale = self._stale_locked(generation, pin)
            if not stale:
                self.config = settled
                self._session = session
                self._torque_enabled = False
                self._motor_failures = 0
                self._tactile_health = (0, time.time())
        if stale:
            self._close_stale_session(session)
            return 0.1
        self._backoff = DETECT_BACKOFF_START_S
        self._model_probes_left = (
            0 if self._model_pinned or self._model_is_maximal()
            else MODEL_CONFIRM_PROBES)
        # A fresh session gets a fresh allowance, but only for devices a probe
        # could actually find. A sensor chain that answered with nothing, or an
        # encoder stream the loop refused, needs a calibration or a reconnect —
        # scanning for it just churns the ports.
        probeable = self._probeable_devices(session)
        self._upgrade_probes_left = (
            UPGRADE_PROBE_ATTEMPTS if probeable else 0)
        if session.caps.degraded and not probeable:
            # Warning, like the give-up notice: the console logs at WARNING
            # and this explains why it will now sit still.
            logger.warning(
                "%s missing and already refused by the hand — not probing "
                "for it; use the rescan control to re-attempt the connection",
                ", ".join(self._missing_devices(session.caps)))

        with self._lock:
            self._leaving_maintenance = False
        state = HandState.DEGRADED if session.caps.degraded else HandState.CONNECTED
        message = f"[{session.tier}] {session.message}"
        self._set_state(state, message, session.ports)

        try:
            self._on_session_ready(session)
        except Exception as e:
            logger.exception("session-ready hook failed")
            self._on_error(f"session init: {e}")
        with self._lock:
            self._ready_session = session
        return HEALTH_PERIOD_S

    def _board_motor_bus_unresolved(self, detection: HandDetection | None) -> bool:
        """True when a controller board identified itself but its motor bus
        cannot be had now: one of its own CDCs is held by another process, or
        the motor port is not a board CDC at all (some other hand's adapter)."""
        if (not self._settings.motors_enabled or detection is None
                or detection.identity is None):
            return False
        if detection.busy_ports:
            return True
        return (detection.motor_port is not None
                and detection.motor_port not in set(oh_board_ports()))

    def _stale_locked(self, generation: int, pin: str | None) -> bool:
        """A disconnect, model, version or board change landed since a connect
        began with ``generation`` and ``pin``: its session belongs to the old state."""
        return (self._released or self._config_generation != generation
                or self._board_pinned != pin)

    def _stale(self, generation: int, pin: str | None) -> bool:
        with self._lock:
            return self._stale_locked(generation, pin)

    def _settled_config(self, config, session: HandSession) -> tuple[object, bool]:
        """(``config`` with what the connected hand settled at connect, whether
        the hand runs the version now in force). Settled: its folder and, when
        its motors connected, the board's version, the map and the ranges
        measured on it."""
        hand = session.hand
        hand_dir = getattr(hand, "hand_dir", None)
        if self._settings.bare or not session.caps.motors:
            if not hand_dir:
                return config, True
            return replace(config, hand_dir=hand_dir,
                           calibration_path=hand.config.calibration_path), True
        board = normalize_hardware_version(getattr(hand, "board_hardware_version", None))
        if board is not None:
            self._board_hardware_version = board
        version, _fresh = self._version_in_force(self._board_hardware_version, config)
        return settled_config(config, hand.config), version == hand.config.hardware_version

    def _close_stale_session(self, session: HandSession) -> None:
        try:
            session.close()
        except Exception:
            logger.exception("closing a superseded session failed")

    def _health_tick(self) -> float:
        session = self.session
        if session is None:
            return 0.1

        reason = self._check_health(session)
        if reason:
            self._on_connection_lost(reason)
            self._teardown_session(reason)
            return 0.1  # go straight back to detection

        probes_left = (self._model_probes_left > 0
                       or self._upgrade_probes_left > 0)
        if not self._settings.mock and probes_left:
            now = time.time()
            if now - self._last_upgrade_probe > UPGRADE_PROBE_PERIOD_S:
                self._last_upgrade_probe = now
                reason = self._rescan(session)
                if reason:
                    self._teardown_session(reason)
                    return 0.1
        return HEALTH_PERIOD_S

    def _check_health(self, session: HandSession) -> str | None:
        if session.caps.motors:
            try:
                session.hand.get_motor_pos()
                self._motor_failures = 0
            except Exception as e:
                self._motor_failures += 1
                logger.warning("motor health read failed (%d): %s",
                               self._motor_failures, e)
                if self._motor_failures >= MOTOR_FAILURES_BEFORE_RECONNECT:
                    return f"motor bus unresponsive: {e}"

        if session.caps.feedback_loop:
            try:
                stats = session.loop_stats() or {}
                if stats.get("fallback_active"):
                    return "joint loop e-stopped (encoder stream stalled)"
            except Exception:
                pass

        if session.caps.tactile:
            try:
                stats = session.tactile_stats()
                if stats is not None:
                    frames_ok, last_ts = self._tactile_health
                    if stats.frames_ok > frames_ok:
                        self._tactile_health = (stats.frames_ok, time.time())
                    elif (
                        stats.frames_ok > 0
                        and stats.stream_rearms >= 2
                        and time.time() - last_ts > 5.0
                    ):
                        # The client's own re-arm keeps failing: device gone.
                        return "tactile stream dead despite re-arms"
            except Exception:
                pass
        return None

    def _rescan(self, session: HandSession) -> str | None:
        """Has the hand more to offer than this session took? Returns the
        reconnect reason, or None to stay put.

        Two ways to be short-changed: the config declares hardware the connect
        ladder couldn't reach (the session is ``degraded``), or the *config
        itself* understates the hand — the model was derived while a capability
        was still coming up. The second is only re-checked for a bounded window
        after connecting; see :data:`MODEL_CONFIRM_PROBES`.
        """
        confirming_model = self._model_probes_left > 0
        looking_for_missing = (session.caps.degraded
                               and self._upgrade_probes_left > 0)
        if not (looking_for_missing or confirming_model):
            return None
        if confirming_model:
            self._model_probes_left -= 1
        if looking_for_missing:
            self._upgrade_probes_left -= 1
            if self._upgrade_probes_left == 0:
                missing = self._missing_devices(session.caps)
                # Warning, not info: the console configures logging at
                # WARNING, and this is the one line that tells an operator
                # the search has ended and the next move is theirs.
                logger.warning(
                    "%s still missing after %d probes — no longer looking; "
                    "use the rescan control once it is plugged in or "
                    "calibrated", ", ".join(missing) or "hardware",
                    UPGRADE_PROBE_ATTEMPTS)
                self._publish()
        try:
            pin = self._board_pinned
            if pin:
                detection = detect_pinned_board(pin, identity=self._pinned_identity)
            elif self._auto_board:
                detection = self._detect_auto_board(identity=self._identity)
            else:
                detection = run_detection(self.config, force=confirming_model)
            if confirming_model and self._adopt_model(detection, upgrade_only=True):
                return ("hand reports more hardware than the model declared — "
                        f"switching to {self.model_name}")
            if not looking_for_missing:
                return None
            presence = presence_from_detection(
                self.config, detection,
                fallback_motor_scan=not (pin or self._auto_board))
        except SeveralHandsError as e:
            logger.info("upgrade probe: %s", e)
            return None
        except Exception:
            logger.exception("upgrade probe failed")
            return None
        caps = session.caps
        # A capability the device itself refused is not something a port probe
        # can resolve: the port is right there, and reconnecting on the
        # strength of finding it is what turned this into a loop.
        refused = set(getattr(session, "refused", ()))

        def appeared(name: str, present) -> bool:
            return bool(self._declared[name] and not getattr(caps, name)
                        and present and name not in refused)

        if (appeared("motors", presence.motor_port)
                or appeared("tactile", presence.sensing.tactile)
                or appeared("encoders", presence.sensing.encoder)):
            return "missing hardware appeared — upgrading"
        return None

    # ----- model adoption ---------------------------------------------------

    def _model_is_maximal(self) -> bool:
        """True when no richer bundled model exists than the current one, so
        re-checking the model while connected could only ever confirm it."""
        return (isinstance(self.config, OrcaHandTouchConfig)
                and bool(self.config.has_joint_encoders))

    def _is_upgrade(self, detection: HandDetection) -> bool:
        """True when ``detection`` names a strictly more capable model of the
        same side.

        The only model change that is safe to make while a session holds
        ports: probes can't see through a link we own ourselves, so a
        *poorer* answer describes our own connection, not the hardware.
        """
        if detection.side != self.config.type:
            return False
        tactile = isinstance(self.config, OrcaHandTouchConfig)
        encoders = bool(self.config.has_joint_encoders)
        if detection.has_tactile < tactile or detection.has_encoders < encoders:
            return False
        return detection.has_tactile > tactile or detection.has_encoders > encoders

    def _adopt_model(self, detection: HandDetection | None, *,
                     upgrade_only: bool = False) -> bool:
        """Swap in the model the hardware reports. Returns True when the
        config changed.

        No-ops when the command line pinned a model, and when nothing
        answered — detection degrades to the plain right-hand model on
        an empty bus, and adopting that would throw away what we know about
        the hand that was just unplugged.
        """
        if self._model_pinned or not names_a_hand(detection):
            return False
        if detection.model_name == self.model_name:
            return False
        if detection.identity is None and detection.side != self.config.type:
            # A hand with no board cannot report its side, so detection
            # defaulted it; the side in force was chosen by a human.
            return False
        if upgrade_only and not self._is_upgrade(detection):
            return False
        try:
            path = _resolve_config_path(
                None, model_version=self._settings.model_version,
                model_name=detection.model_name)
            config = load_config(path)
        except Exception:
            logger.exception("could not load detected model %r",
                             detection.model_name)
            return False

        logger.info("hand identifies as %s (was %s) — switching model",
                    detection.model_name, self.model_name)
        self._install_config(config)
        return True

    def install_bare_config_object(self, config) -> None:
        """Swap in a freshly scanned bare config and reconnect.

        Bare mode resolves its config once at startup from a bus scan, so a
        motor that changed id leaves it describing a bus that is no longer
        there. This is how that gets corrected without restarting.

        Takes a loaded config rather than a path because the caller has to
        read it while the bus is free, and the bus is free only inside the
        maintenance window it opened to scan.
        """
        self._release_bus_for_reidentify()
        self._install_config(config)
        self.request_reconnect()

    def _release_bus_for_reidentify(self) -> None:
        """Close the port before the reconnect that follows an id or baud change.

        This teardown is provoked by a bus transaction, so unlike every other
        one it starts with the bus live. The clients' own ``disconnect`` reads
        the SDK in-use flag before taking the bus lock and abandons the close
        when it is set, which here is likely to be a true answer about the
        telemetry sampler -- and abandoning it leaves the port open, so the
        reconnect cannot replace the handler and the bench stays down.
        ``disconnect_fixed_lock_order`` waits for the bus instead.

        Best-effort: the session close that follows is still the thing that
        guarantees teardown, and a core without this method keeps its own
        behaviour.
        """
        session = self._session
        client = getattr(getattr(session, "hand", None), "motor_client", None)
        close = getattr(client, "disconnect_fixed_lock_order", None)
        if close is None:
            return
        try:
            close()
        except Exception:
            logger.exception("could not release the bus before reconnecting")

    def _install_config(self, config) -> None:
        """Put ``config`` in force and repoint everything keyed by the model."""
        with self._lock:
            self.config = config
            self._config_generation += 1
            self._declared = declared_capabilities(
                config, self._settings.engage_feedback,
                motors_enabled=self._settings.motors_enabled)
        try:
            self._on_model_changed(config)
        except Exception:
            logger.exception("model-change hook failed")
        # The model rides on the status snapshot, so the browser learns about
        # the swap even while there is still no session to connect.
        self._publish()

    def _teardown_session(self, reason: str) -> None:
        with self._lock:
            session, self._session = self._session, None
            self._torque_enabled = False
        if session is not None:
            self._set_state(HandState.RECONNECTING, reason)
            try:
                session.close()
            except Exception:
                logger.exception("session close failed")

"""Board inventory and board-scoped detection — which hand this console owns.

Unpinned, a console runs the one controller board on the machine that answers
as a hand (:func:`detect_auto`): the calibration rig's board is never one, and
with several hand boards it connects none and asks. With two hands on one
machine (one console per hand) the operator pins a board: a pinned
supervisor probes and opens only that board's CDCs and never touches another
hand's ports, and :func:`scan_boards` feeds the picker that offers the choice.

The pin key is a device path — the motor CDC of an ORCA controller board, or
the adapter path of a legacy motor adapter. A board's two CDCs are grouped by
the USB serial they share, else by its identity reply (hand serial, falling
back to the MCU id), which is also what keeps a pinned console off everything
else.
"""

from __future__ import annotations

from dataclasses import dataclass
import logging
from typing import Optional

from orca_core import HandDetection
from orca_core.hand_factory import (
    SENSING_CONFIG_CAPS,
    _classic_motor_ports,
    _detect_motor_family,
    _MODEL_BY_CAPS,
)
from orca_core.hardware.sensing.constants import DEFAULT_ENCODER_BAUDRATE
from orca_core.hardware.sensing.serial_discovery import (
    OrcaBoardInfo,
    _tactile_responds_at,
    detect_encoder_stream,
    find_tactile_port,
    oh_board_ports,
    port_in_use,
    probe_orca_info,
)

logger = logging.getLogger(__name__)

_PROBE_PASSES = 3
"""Identity-probe passes; the probe is racy on macOS composite CDC devices
(same allowance orca_core's detect_hand makes)."""


@dataclass(frozen=True)
class BoardEntry:
    """One selectable board: an ORCA controller board (both CDCs grouped by
    the identity they report) or a legacy motor adapter (VID-matched only).

    ``device`` is the pin key. ``busy`` means the ports stayed silent but are
    held open by some process — which includes this console's own session;
    the service layer overlays which ports are ours.
    """

    device: str
    kind: str  # "oh_board" | "motor_adapter"
    side: Optional[str]
    hand_id: Optional[str]
    serial: Optional[str]  # assigned when the hand is provisioned
    board_id: Optional[str]  # MCU-derived, fixed per board
    model_name: Optional[str]  # from the provisioned CFG code, when declared
    ports: tuple[str, ...]
    busy: bool
    role: str = "hand"  # "rig": the calibration rig's board, never a hand (rig_detect)
    rig_reason: str = ""

    def as_dict(self) -> dict:
        return {
            "device": self.device,
            "kind": self.kind,
            "side": self.side,
            "hand_id": self.hand_id,
            "serial": self.serial,
            "board_id": self.board_id,
            "model_name": self.model_name,
            "ports": list(self.ports),
            "busy": self.busy,
            "role": self.role,
            "rig_reason": self.rig_reason,
        }


def _declared_model(info: OrcaBoardInfo) -> Optional[str]:
    caps = SENSING_CONFIG_CAPS.get(info.config) if info.config else None
    if caps is None:
        return None
    return _MODEL_BY_CAPS[caps].format(side=info.side or "right")


def _probe_boards(ports) -> tuple[dict[str, OrcaBoardInfo], list[str]]:
    """``ORCA_INFO?`` on every port: (the answers by port, the ports that stayed silent)."""
    infos: dict[str, OrcaBoardInfo] = {}
    unanswered = set(ports)
    for _ in range(_PROBE_PASSES):
        for port in sorted(unanswered):
            info = probe_orca_info(port)
            if info is not None:
                infos[port] = info
                unanswered.discard(port)
        if not unanswered:
            break
    return infos, sorted(unanswered)


def _group_boards(infos: dict[str, OrcaBoardInfo], usb: dict[str, str]) -> list[dict]:
    """One ``{"motor", "sensor", "info"}`` per board. Both CDCs of a board share
    its USB serial, which groups them even when two boards claim one hand
    serial; without one, by the identity both report. A board with neither
    (legacy firmware, no USB serial) is grouped only when it is unambiguous:
    one id-less motor CDC and one id-less sensor CDC on the whole machine."""
    groups: dict[str, dict] = {}
    for port, info in sorted(infos.items()):
        key = (f"usb:{usb[port]}" if usb.get(port)
               else info.hand_id or f"anon:{info.role}:{port}")
        group = groups.setdefault(key, {"motor": None, "sensor": None,
                                        "info": info})
        group[info.role] = port
        best = group["info"]
        if (info.side and not best.side) or (info.config and not best.config):
            group["info"] = info
    anon = [key for key in groups if key.startswith("anon:")]
    if len(anon) == 2:
        a, b = (groups[key] for key in anon)
        if a["motor"] and b["sensor"] and not (a["sensor"] or b["motor"]):
            a["sensor"] = b["sensor"]
            del groups[anon[1]]
        elif b["motor"] and a["sensor"] and not (b["sensor"] or a["motor"]):
            b["sensor"] = a["sensor"]
            del groups[anon[0]]
    return list(groups.values())


def _group_entry(group: dict) -> BoardEntry:
    info: OrcaBoardInfo = group["info"]
    return BoardEntry(
        device=group["motor"] or group["sensor"], kind="oh_board", side=info.side,
        hand_id=info.hand_id, serial=info.serial,
        board_id=info.board_id, model_name=_declared_model(info),
        ports=tuple(p for p in (group["motor"], group["sensor"]) if p), busy=False)


def scan_boards() -> list[BoardEntry]:
    """Every board on this machine, identified where possible.

    Probes only ports nothing holds open: a CDC in use — another console's,
    or our own session's — is listed busy and unidentified rather than
    disturbed.
    """
    candidates = list(oh_board_ports())
    infos, unanswered = _probe_boards(candidates)
    entries = [_group_entry(group) for group in _group_boards(infos, _usb_serials())]
    for port in sorted(unanswered):
        entries.append(BoardEntry(
            device=port, kind="oh_board", side=None, hand_id=None, serial=None, board_id=None,
            model_name=None, ports=(port,), busy=port_in_use(port)))
    for port in _classic_motor_ports():
        if port in candidates:
            continue
        entries.append(BoardEntry(
            device=port, kind="motor_adapter", side=None, hand_id=None, serial=None, board_id=None,
            model_name=None, ports=(port,), busy=port_in_use(port)))
    entries.sort(key=lambda entry: entry.device)
    return [_with_role(e, infos.get(e.device)) for e in entries]


def _usb_serials() -> dict[str, str]:
    import serial.tools.list_ports
    return {p.device: p.serial_number for p in serial.tools.list_ports.comports() if p.serial_number}


def _with_role(entry: BoardEntry, info: Optional[OrcaBoardInfo]) -> BoardEntry:
    """Mark the calibration rig's board (by USB serial or identity; no bus scan here)."""
    from dataclasses import replace
    from orca_ui.hand.rig_detect import classify, rig_serials
    serials = _usb_serials()
    known = rig_serials(*_rig_yaml())
    for port in entry.ports:
        v = classify(serials.get(port), info, serials=known)
        if v.rig:
            return replace(entry, role="rig", rig_reason=v.reason)
    return entry


def _rig_yaml() -> list[dict]:
    """The rig's turntable.yaml and turntable_calibration.yaml, when the experiment is there."""
    try:
        from orca_ui.api.visual_calibration import rig_yaml
        return rig_yaml()
    except Exception:
        return []


def is_rig_board(device: str) -> Optional[str]:
    """The reason when this device is on the rig's board (by USB serial), else None."""
    from orca_ui.hand.rig_detect import classify, rig_serials
    v = classify(_usb_serials().get(device), serials=rig_serials(*_rig_yaml()))
    return v.reason if v.rig else None


class SeveralHandsError(RuntimeError):
    """More than one board answered as a hand: which one this console runs is
    the operator's call (the board menu), never the first to answer."""

    def __init__(self, boards: list[BoardEntry]):
        self.boards = tuple(boards)
        listed = ", ".join(
            f"{b.hand_id or 'unidentified'} ({b.model_name or 'model not declared'}) "
            f"on {b.device.split('/')[-1]}" for b in self.boards)
        super().__init__(
            f"{len(self.boards)} hands found: {listed}. Choose this console's in the board "
            "menu (a rig's board among them: write it a rig ID, serial rig-<n>)")


def _rig_verdict(ports, infos: dict, usb: dict, known) -> Optional[str]:
    from orca_ui.hand.rig_detect import classify
    for port in ports:
        v = classify(usb.get(port), infos.get(port), serials=known)
        if v.rig:
            return v.reason
    return None


def detect_auto() -> HandDetection:
    """The hand on this machine when no board is pinned, named by its own board.

    Every controller board is probed and its two CDCs grouped (:func:`_group_boards`),
    so the motor port, the sensing port and the identity that names the model
    always come from one board. The rig's board is no hand: a known rig USB
    serial is not even asked, a rig flag in the identity drops the board after.
    Exactly one hand board is the hand. Several raise :class:`SeveralHandsError`
    rather than take the first to answer. None leaves the bare motor adapters
    (a hand with no controller board).

    A CDC that stays silent because another process holds it is not a
    candidate (another console's hand, the rig under a run); one on the chosen
    board's own USB device is reported in ``busy_ports``.
    """
    from orca_ui.hand.rig_detect import rig_serials
    ports = list(oh_board_ports())
    usb = _usb_serials()
    known = rig_serials(*_rig_yaml())
    rig_ports = {p for p in ports if usb.get(p) in known}
    infos, silent = _probe_boards([p for p in ports if p not in rig_ports])
    hands = []
    for group in _group_boards(infos, usb):
        own = [p for p in (group["motor"], group["sensor"]) if p]
        reason = _rig_verdict(own, infos, usb, known)
        if reason:
            logger.info("%s is the calibration rig's board (%s), not a hand", own[0], reason)
            rig_ports.update(own)
            continue
        hands.append(group)
    if len(hands) > 1:
        raise SeveralHandsError([_group_entry(group) for group in hands])
    if hands:
        group = hands[0]
        board_usb = {usb.get(p) for p in (group["motor"], group["sensor"])} - {None}
        busy = [p for p in silent if usb.get(p) in board_usb and port_in_use(p)]
        return _board_detection(group["info"], group["motor"], group["sensor"], busy,
                                tactile_port=find_tactile_port())
    held = [p for p in silent if p not in rig_ports and usb.get(p) not in known and port_in_use(p)]
    return _adapter_detection(set(ports), held)


def _adapter_detection(board_ports: set, held: list[str]) -> HandDetection:
    """A hand with no controller board: the first free bare motor adapter whose
    bus answers a family probe, plus a dedicated tactile adapter. Nothing to
    tell its side by, so right; nothing answering, the plain right model."""
    tactile_port = find_tactile_port()
    adapters = [p for p in _classic_motor_ports() if p not in board_ports and p != tactile_port]
    motor_port = motor_type = motor_baudrate = None
    for port in adapters:
        if port_in_use(port):
            continue
        motor_type, motor_baudrate = _detect_motor_family(port)
        if motor_type is not None:
            motor_port = port
            break
    has_tactile = tactile_port is not None
    return HandDetection(
        model_name=_MODEL_BY_CAPS[(has_tactile, False)].format(side="right"),
        side="right", has_tactile=has_tactile, has_encoders=False,
        motor_port=motor_port, tactile_port=tactile_port,
        motor_type=motor_type, motor_baudrate=motor_baudrate,
        busy_ports=tuple(held) + tuple(p for p in adapters if p != motor_port and port_in_use(p)),
        probed_tactile=has_tactile)


def _find_mate(pin: str, info: OrcaBoardInfo) -> tuple[Optional[str], list[str]]:
    """The pinned board's other CDC, plus the ports that probed busy.

    An id match is required whenever the pinned CDC has one. Without an id
    (legacy firmware) only a lone id-less opposite-role candidate is safe —
    with two id-less boards there is no telling whose CDC it would be.
    """
    busy: list[str] = []
    matches: list[str] = []
    others = [p for p in oh_board_ports() if p != pin and not is_rig_board(p)]
    for _ in range(_PROBE_PASSES):
        for port in others:
            if port in matches or port in busy:
                continue
            other = probe_orca_info(port)
            if other is None:
                if port_in_use(port):
                    busy.append(port)
                continue
            if other.role == info.role:
                continue
            if info.hand_id:
                if other.hand_id == info.hand_id:
                    matches.append(port)
            elif not other.hand_id:
                matches.append(port)
        if matches:
            break
    if info.hand_id:
        mate = matches[0] if matches else None
    else:
        mate = matches[0] if len(matches) == 1 else None
    return mate, busy


def detect_pinned_board(pin: str, identity: Optional[OrcaBoardInfo] = None,
                        tactile_port: Optional[str] = None) -> Optional[HandDetection]:
    """Probe only the pinned board and name what it is.

    The scoped counterpart of orca_core's ``detect_hand()``: with a board
    pinned the console must never open — let alone connect — another hand's
    ports, so discovery starts at the pinned device and widens only to the
    CDC reporting the same identity. Returns ``None`` when the pinned device
    is absent, silent, or held by another process; callers decide how loudly
    to say so and must not fall back to a global probe.

    ``identity`` is the board's answer from an earlier detection. Once a
    session holds the pinned CDC it cannot be probed again, so a later probe
    for a sensing port that was busy at connect starts from that identity.
    ``tactile_port``: a dedicated tactile adapter the caller ties to this board.
    """
    rig = is_rig_board(pin)
    if rig:
        logger.warning("%s is the calibration rig's board (%s), not a hand: not connecting", pin, rig)
        return None
    info: Optional[OrcaBoardInfo] = None
    for _ in range(_PROBE_PASSES):
        info = probe_orca_info(pin)
        if info is not None:
            break
    if info is None and identity is not None and port_in_use(pin):
        info = identity
    if info is None:
        if pin not in oh_board_ports() and pin in _classic_motor_ports() \
                and not port_in_use(pin):
            # A legacy adapter has no identity to answer with; being openable
            # and VID-matched is all the confirmation there is. It resolves
            # to the default model, exactly as global detection would.
            return HandDetection(
                model_name=_MODEL_BY_CAPS[(False, False)].format(side="right"),
                side="right", has_tactile=False, has_encoders=False,
                motor_port=pin)
        return None
    from orca_ui.hand.rig_detect import identity_flags_rig
    if identity_flags_rig(info):
        logger.warning("%s is the calibration rig's board (rig flag in the board ID), not a hand: "
                       "not connecting", pin)
        return None

    mate, busy = _find_mate(pin, info)
    if mate is None and busy:
        logger.warning(
            "controller board %s answered on %s but its other port is held by "
            "another process (%s); sensors not probed, retrying on the next probe",
            info.hand_id or "?", pin, ", ".join(busy))
    if info.role == "motor":
        motor_port, sensing_port = pin, mate
    else:
        motor_port, sensing_port = mate, pin

    return _board_detection(info, motor_port, sensing_port, busy, tactile_port)


def _board_detection(info: OrcaBoardInfo, motor_port: Optional[str],
                     sensing_port: Optional[str], busy,
                     tactile_port: Optional[str] = None) -> HandDetection:
    """What one board's CDCs say the hand is: its declared CFG names the
    model; probing its sensing CDC (and ``tactile_port``, a dedicated tactile
    adapter) says what answers."""
    probed_encoders = (sensing_port is not None
                       and detect_encoder_stream(sensing_port))
    probed_tactile = tactile_port is not None or (
        sensing_port is not None
        and _tactile_responds_at(sensing_port, DEFAULT_ENCODER_BAUDRATE))

    declared = SENSING_CONFIG_CAPS.get(info.config) if info.config else None
    has_tactile, has_encoders = (
        declared if declared is not None else (probed_tactile, probed_encoders))
    probed = {"tactile": probed_tactile, "encoders": probed_encoders}
    declared_caps = {"tactile": has_tactile, "encoders": has_encoders}
    side = info.side or "right"
    return HandDetection(
        model_name=_MODEL_BY_CAPS[(has_tactile, has_encoders)].format(side=side),
        side=side,
        has_tactile=has_tactile,
        has_encoders=has_encoders,
        motor_port=motor_port,
        sensing_port=sensing_port,
        tactile_port=tactile_port,
        identity=info,
        busy_ports=tuple(busy),
        declared_config=info.config,
        probed_tactile=probed_tactile,
        probed_encoders=probed_encoders,
        missing_capabilities=tuple(
            n for n, on in declared_caps.items() if on and not probed[n]),
        undeclared_capabilities=tuple(
            n for n, on in probed.items() if on and not declared_caps[n]),
    )

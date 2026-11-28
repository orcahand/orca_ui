"""Pinning the console to one board — two consoles, two hands, one machine.

The pin's contract is ownership: a pinned supervisor probes and opens only
the pinned board's ports. The dangerous failure is silent fallback — the
pinned board is unplugged or held, a global probe finds the *other*
console's hand, and this console connects to (or hands an operation) a hand
it does not own.
"""

from orca_ui.hand import supervisor as supervisor_mod

from test_model_detection import build


def test_a_maintenance_hand_connects_on_the_leased_port(monkeypatch):
    """The lease resolved the motor port (scoped to a pinned board); the
    maintenance hand must not re-resolve it machine-wide."""
    import threading
    from types import SimpleNamespace

    import orca_core

    from orca_ui.hand.operations import hand_ops

    class FakeHand:
        def __init__(self, config):
            self.config = config

        def connect(self, interactive=False):
            return True, "ok"

    monkeypatch.setattr(orca_core, "OrcaHand", FakeHand)
    supervisor_config = SimpleNamespace(port="auto")
    hand = hand_ops.build_maintenance_hand(supervisor_config, threading.Event(),
                                           motor_port="/dev/cu.usbmodemPINNED")
    assert hand.config.port == "/dev/cu.usbmodemPINNED"
    assert supervisor_config.port == "auto"


def test_a_pinned_board_never_falls_back_to_another_hand(monkeypatch):
    sup, _ = build("orcahand-right")
    sup.select_board("/dev/cu.usbmodemPINNED")
    assert sup.status().board_pinned == "/dev/cu.usbmodemPINNED"

    # The pinned board is gone; every machine-global probe is a trap.
    monkeypatch.setattr(supervisor_mod, "detect_pinned_board",
                        lambda pin: None)

    def forbidden(*args, **kwargs):
        raise AssertionError("machine-global probe while a board is pinned")

    monkeypatch.setattr(supervisor_mod, "run_detection", forbidden)
    monkeypatch.setattr(supervisor_mod, "probe_hardware", forbidden)
    monkeypatch.setattr("orca_ui.hand.detection.adapter_port", forbidden)

    # Connect ladder: wait for the pinned board, never take another hand.
    delay = sup._try_connect()
    assert sup.session is None
    assert delay > 0

    # Maintenance lease probe: an operation gets the pinned hand or nothing.
    presence = sup._probe_hardware()
    assert presence.motor_port is None
    assert presence.sensing.tactile is None
    assert presence.sensing.encoder is None



def test_a_held_pin_is_re_detected_from_its_known_identity(monkeypatch):
    """Once the session holds the pinned motor CDC it cannot be probed, so a
    sensing port that was busy at connect is found from the board's identity."""
    from orca_core.hardware.sensing.serial_discovery import OrcaBoardInfo

    from orca_ui.hand import boards

    pin, mate = "/dev/cu.usbmodemAAA1", "/dev/cu.usbmodemAAA3"
    motor = OrcaBoardInfo(role="motor", side="right", hw_version=21, fw_version=2,
                          serial=None, board_id="0123456789ABCDEF", config=2000)
    sensor = OrcaBoardInfo(role="sensor", side="right", hw_version=21, fw_version=2,
                           serial=None, board_id="0123456789ABCDEF", config=2000)
    monkeypatch.setattr(boards, "oh_board_ports", lambda: [pin, mate])
    monkeypatch.setattr(boards, "probe_orca_info", lambda port: sensor if port == mate else None)
    monkeypatch.setattr(boards, "port_in_use", lambda port: port == pin)
    monkeypatch.setattr(boards, "detect_encoder_stream", lambda port: False)
    monkeypatch.setattr(boards, "_tactile_responds_at", lambda port, baud: True)

    assert boards.detect_pinned_board(pin) is None, "nothing known: a held pin stays unresolved"
    detection = boards.detect_pinned_board(pin, identity=motor)
    assert detection is not None
    assert detection.motor_port == pin and detection.sensing_port == mate
    assert detection.has_tactile and detection.probed_tactile



def test_a_pinned_console_starts_on_the_pinned_boards_model_not_another_hands(monkeypatch, tmp_path):
    """With two hands attached, the global probe answers with whichever board
    it meets first; a console pinned to one board must ask that board alone."""
    from types import SimpleNamespace

    from orca_ui import cli
    from orca_ui.hand import boards

    asked = []
    monkeypatch.setattr(boards, "detect_pinned_board",
                        lambda pin: asked.append(pin) or SimpleNamespace(model_name="orcahand-right"))
    import orca_core.hand_factory as factory
    global_probe = lambda: (_ for _ in ()).throw(AssertionError("global detection must not run"))
    monkeypatch.setattr(factory, "detect_hand", global_probe)
    monkeypatch.setattr(boards, "detect_auto", global_probe)
    args = SimpleNamespace(config=None, bare=False, mock=False, model=None, side=None,
                           model_version=None, board="/dev/cu.usbmodemXXXX")
    path, pinned = cli.resolve_config_path(args)
    assert asked == ["/dev/cu.usbmodemXXXX"]
    assert path.endswith("orcahand-right/config.yaml") and not pinned


def test_a_hand_with_no_board_identity_is_not_judged_by_another_hands_slack_test(monkeypatch, tmp_path):
    """The identity follows every connect: a hand with no board (or one that
    reports no identity) plugged in after a board hand must not inherit that
    board's folder, so another hand's slack test neither blocks nor clears it."""
    import dataclasses
    from types import SimpleNamespace

    from orca_core.hardware.sensing.serial_discovery import OrcaBoardInfo

    from orca_ui.hand import slack_tests
    from test_model_detection import PLAIN_LEFT

    sup, _ = build("orcahand-left")
    connects = []
    monkeypatch.setattr(supervisor_mod, "oh_board_ports", lambda: ["/dev/motor"])
    monkeypatch.setattr(supervisor_mod, "connect_session",
                        lambda *a, **k: connects.append(1) or (_ for _ in ()).throw(supervisor_mod.SessionConnectError("stop here")))
    board_hand = dataclasses.replace(
        PLAIN_LEFT, identity=OrcaBoardInfo(role="motor", side="left", serial="ser-0001"))
    plain_adapter = dataclasses.replace(PLAIN_LEFT, identity=None)
    board_folder = tmp_path / "ser-0001"
    board_folder.mkdir()
    for detected, port, hand_id, connected in ((board_hand, "/dev/motor", "ser-0001", 1),
                                               (plain_adapter, "/dev/usb-adapter", None, 2)):
        monkeypatch.setattr(supervisor_mod, "run_detection", lambda config, force=False: detected)
        monkeypatch.setattr(supervisor_mod, "presence_from_detection",
                            lambda config, detection, **k: SimpleNamespace(detection=detection, motor_port=port))
        sup._try_connect()
        assert (sup.hand_id, len(connects)) == (hand_id, connected)
        if hand_id:
            # What a connected session of the board hand files the config under.
            sup._set_hand_folder(str(board_folder), str(board_folder / "calibration.yaml"))
            slack_tests.save(sup.config, {"blocked": True, "results": [
                {"joint": "index_mcp", "status": "fail"}]})
            assert slack_tests.calibration_block(sup.config)
        else:
            assert not sup.config.hand_dir
            assert slack_tests.calibration_block(sup.config) is None



def test_a_pinned_board_re_plugged_elsewhere_is_followed_by_its_usb_serial(monkeypatch):
    """A replug moves a board to another device path; its USB serial (read from the system's
    listing, no port opened) stays. The pin follows it; another board is never taken."""
    sup, _ = build("orcahand-right")
    listing = {"/dev/cu.usbmodem201": "HANDSERIAL", "/dev/cu.usbmodem203": "HANDSERIAL",
               "/dev/cu.usbmodem301": "OTHERHAND"}
    monkeypatch.setattr(supervisor_mod, "_board_serials", lambda: dict(listing))
    probed = []
    monkeypatch.setattr(supervisor_mod, "detect_pinned_board", lambda pin: probed.append(pin))
    sup.select_board("/dev/cu.usbmodem201")
    sup._try_connect()                                            # learns the board's serial
    assert probed == ["/dev/cu.usbmodem201"] and sup._pinned_serial == "HANDSERIAL"

    for k in ("/dev/cu.usbmodem201", "/dev/cu.usbmodem203"):     # unplugged ...
        listing.pop(k)
    sup._try_connect()
    assert probed[-1] == "/dev/cu.usbmodem201" and sup.status().board_pinned == "/dev/cu.usbmodem201"
    listing.update({"/dev/cu.usbmodem1101": "HANDSERIAL", "/dev/cu.usbmodem1103": "HANDSERIAL"})   # ... and back
    sup._try_connect()
    assert probed[-1] == "/dev/cu.usbmodem1101" and sup.status().board_pinned == "/dev/cu.usbmodem1101"
    assert sup._probe_hardware().motor_port is None and probed[-1] == "/dev/cu.usbmodem1101"
    statuses = []
    sup._on_status = statuses.append
    listing.pop("/dev/cu.usbmodem1101"), listing.pop("/dev/cu.usbmodem1103")
    listing["/dev/cu.usbmodem201"] = "HANDSERIAL"
    sup._try_connect()
    assert any("moved from /dev/cu.usbmodem1101 to /dev/cu.usbmodem201" in s.message for s in statuses)
    sup.select_board("/dev/cu.usbmodem301")                       # another board chosen: its own serial
    sup._try_connect()
    assert sup._pinned_serial == "OTHERHAND" and probed[-1] == "/dev/cu.usbmodem301"


# ----- auto (unpinned): the one hand board, never the rig's -------------------

HAND_USB, RIG_USB = "HANDUSB2161", "RIGUSB7F08"
HAND_PORTS = ("/dev/cu.usbmodem3101", "/dev/cu.usbmodem3103")
RIG_PORTS = ("/dev/cu.usbmodem101", "/dev/cu.usbmodem103")


def _hand_and_turntable(monkeypatch, *, rig_pinned=True, turntable_sn="turntable-7f08",
                        turntable_motor_held=True, hand_motor_silent=False):
    """The 28 Nov bench as the serial layer sees it, no port opened: the hand's board
    (ser-2161, touch, CFG 2000) and the rig's turntable board (CFG 1000, right), whose
    motor CDC a rig run holds, plus another hand's bare U2D2. Returns the ports asked
    ORCA_INFO?/ORCA_ID?."""
    from types import SimpleNamespace

    import serial
    import serial.tools.list_ports
    import orca_core.hand_factory as factory
    from orca_core.constants import KNOWN_VIDS
    from orca_core.hardware.sensing import serial_discovery
    from orca_core.hardware.sensing.serial_discovery import OrcaBoardInfo

    from orca_ui.hand import boards

    def board(role, **kw):
        return OrcaBoardInfo(role=role, side="right", **kw)

    hand = dict(hw_version=21, fw_version=4, serial="ser-2161", board_id="66820677AA2B3D11", config=2000)
    table = dict(hw_version=2, fw_version=3, serial=turntable_sn, board_id="2F3893D7AA2D2D00", config=1000)
    infos = {RIG_PORTS[0]: board("motor", **table), RIG_PORTS[1]: board("sensor", **table),
             HAND_PORTS[0]: board("motor", **hand), HAND_PORTS[1]: board("sensor", **hand)}
    held = {RIG_PORTS[0]} if turntable_motor_held else set()
    silent = {HAND_PORTS[0]} if hand_motor_silent else set()
    usb = {RIG_PORTS[0]: RIG_USB, RIG_PORTS[1]: RIG_USB, HAND_PORTS[0]: HAND_USB, HAND_PORTS[1]: HAND_USB}
    vid = next(iter(KNOWN_VIDS["oh_board"]))
    asked = []

    def probe(port, *a, **k):
        asked.append(port)
        return None if port in held | silent else infos.get(port)

    def probe_id(port, *a, **k):
        info = probe(port)
        return info and (b"ORCA:MOTOR\n" if info.role == "motor" else b"ORCA:SENSOR\n")

    def no_port(*a, **k):
        raise AssertionError("a test opened a serial port")

    monkeypatch.setattr(serial, "Serial", no_port)
    monkeypatch.setattr(serial.tools.list_ports, "comports", lambda: [
        SimpleNamespace(device=d, serial_number=s, vid=vid, product="ORCA", manufacturer="ORCA")
        for d, s in usb.items()] + [SimpleNamespace(device="/dev/cu.usbserial-U2D2", serial_number="FT1",
                                                    vid=0x0403, product="USB <-> Serial", manufacturer="FTDI")])
    monkeypatch.setattr(boards, "_rig_yaml", lambda: [{"board": {"usb_serial": RIG_USB if rig_pinned else None}}])
    tactile = lambda port, *a, **k: port == HAND_PORTS[1]
    for module in (boards, factory, serial_discovery):
        monkeypatch.setattr(module, "probe_orca_info", probe, raising=False)
        monkeypatch.setattr(module, "port_in_use", lambda port: port in held, raising=False)
        monkeypatch.setattr(module, "detect_encoder_stream", lambda port, *a, **k: False, raising=False)
        monkeypatch.setattr(module, "_tactile_responds_at", tactile, raising=False)
        monkeypatch.setattr(module, "_detect_motor_family", lambda port: (None, None), raising=False)
    monkeypatch.setattr(serial_discovery, "_probe_orca_id", probe_id)
    return asked


def _connects(monkeypatch):
    """What the supervisor connects: (model, motor port, tactile port) per attempt."""
    seen = []

    def connect(settings, config, presence=None, **k):
        seen.append((supervisor_mod.model_name_of(config), presence.motor_port, presence.sensing.tactile))
        raise supervisor_mod.SessionConnectError("stop here")

    monkeypatch.setattr(supervisor_mod, "connect_session", connect)
    return seen


def _start(monkeypatch):
    """The console started with no --model/--board: (the startup model, its supervisor)."""
    from types import SimpleNamespace

    from orca_ui import cli
    path, pinned = cli.resolve_config_path(SimpleNamespace(
        config=None, bare=False, mock=False, model=None, side=None, model_version=None, board=None))
    assert not pinned
    sup, _ = build(path.split("/")[-2])
    return path.split("/")[-2], sup


def test_auto_connect_runs_the_hand_board_by_its_own_identity_never_the_rigs(monkeypatch):
    """28 Nov: the console came up as orcahand-right, motors only, on the touch hand
    ser-2161. The global probe took the turntable's free CDC as the hand's sensing port
    and its identity (CFG 1000) as the hand's; the rig check then threw that detection
    away and the motor-port fallback took the hand's motor CDC under the startup guess."""
    asked = _hand_and_turntable(monkeypatch)
    seen = _connects(monkeypatch)
    model, sup = _start(monkeypatch)
    assert model == "orcahand-touch-right"
    sup._try_connect()
    assert seen == [("orcahand-touch-right", *HAND_PORTS)]
    assert sup.hand_id == "ser-2161" and not set(RIG_PORTS) & set(asked)   # the rig's board is not even asked
    asked.clear()
    assert sup._probe_hardware().motor_port == HAND_PORTS[0]              # a lease probe asks this board only
    assert set(asked) == set(HAND_PORTS)

    _hand_and_turntable(monkeypatch, hand_motor_silent=True)             # its motor CDC missed every pass
    seen.clear()
    model, sup = _start(monkeypatch)
    sup._try_connect()
    assert seen == [("orcahand-touch-right", None, HAND_PORTS[1])]        # sensors only, never the U2D2


def test_auto_connect_asks_between_two_hands_and_drops_a_rig_id(monkeypatch):
    """A board that cannot be told from a hand (the turntable before it has a rig ID, its USB
    serial pinned nowhere) makes two candidates: no guess, the console says so and waits."""
    _hand_and_turntable(monkeypatch, rig_pinned=False, turntable_motor_held=False)
    seen = _connects(monkeypatch)
    model, sup = _start(monkeypatch)
    statuses = []
    sup._on_status = statuses.append
    sup._try_connect()
    assert seen == [] and sup.session is None
    assert "2 hands found" in statuses[-1].message and "ser-2161" in statuses[-1].message \
        and "turntable-7f08" in statuses[-1].message and statuses[-1].state.value == "detecting"
    sup.select_board(HAND_PORTS[0])                                       # the operator picks
    sup._try_connect()
    assert seen == [("orcahand-touch-right", *HAND_PORTS)]

    _hand_and_turntable(monkeypatch, rig_pinned=False, turntable_motor_held=False, turntable_sn="rig-2")
    seen.clear()
    model, sup = _start(monkeypatch)
    sup._try_connect()
    assert model == "orcahand-touch-right" and seen == [("orcahand-touch-right", *HAND_PORTS)]

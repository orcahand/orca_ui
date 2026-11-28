"""The calibration rig: found by USB serial or board identity only, never the hand's board;
the dashboard's rig API under --mock; the hand and the plate never move together."""
from types import SimpleNamespace

import pytest

from orca_ui.hand import boards
from orca_ui.hand.rig_detect import KNOWN_RIG_SERIALS, check_model, classify, rig_serials
from orca_ui.hand.service import HandService, ServiceError
from orca_ui.mock import materialize_mock_model
from orca_ui.settings import UiSettings

RIG = next(iter(KNOWN_RIG_SERIALS))


def info(serial=None, config=None, role="motor"):
    return SimpleNamespace(serial=serial, config=config, role=role)


def test_classify():
    v = classify(RIG, info("ser-3526"))
    assert v.rig and "serial" in v.reason and "ser-3526" in v.warnings[0]     # today's board claims a hand
    assert classify("other", info("rig-1")).rig and classify("other", info("x", "RIG")).rig
    assert classify("other", info("ser-4485")).rig is False
    assert not classify("other", None).rig and not classify(None, None).rig
    assert "pinned" in rig_serials({"board": {"usb_serial": "pinned"}}, None)


def test_check_model():
    assert check_model("XC330-T288-T", "auto") == []
    assert check_model("XC430-T240BB-T", "XC430-T240BB-T") == []
    assert "control table" in check_model("XC330-T288-T", "XC430-T240BB-T")[0]
    assert "not a known rig model" in check_model("XM430-W350", None)[0]


def test_a_rig_board_is_never_a_hand(monkeypatch):
    monkeypatch.setattr(boards, "_usb_serials", lambda: {"/dev/rig": RIG, "/dev/hand": "HANDSERIAL"})
    monkeypatch.setattr(boards, "_rig_yaml", lambda: [])
    assert boards.is_rig_board("/dev/rig") and boards.is_rig_board("/dev/hand") is None
    assert boards.detect_pinned_board("/dev/rig") is None
    e = boards._with_role(boards.BoardEntry("/dev/rig", "oh_board", None, None, "ser-3526", None, None,
                                            ("/dev/rig",), False), info("ser-3526"))
    assert e.role == "rig" and e.as_dict()["role"] == "rig"

    svc = HandService(UiSettings(config_path=materialize_mock_model(), mock=True, open_browser=False),
                      publish_status=lambda s: None, publish_error=lambda e: None)
    with pytest.raises(ServiceError) as exc:
        svc.select_board("/dev/rig")
    assert exc.value.status_code == 409 and "rig" in str(exc.value)


def test_hand_waits_for_the_plate_and_the_plate_for_the_hand():
    svc = HandService(UiSettings(config_path=materialize_mock_model(), mock=True, open_browser=False),
                      publish_status=lambda s: None, publish_error=lambda e: None)
    assert svc.hand_motion_blocker() is None
    svc._note_motion(5.0)
    assert "moving" in svc.hand_motion_blocker()
    svc.plate_motion_guard = lambda: "the rig's plate is turning"
    with pytest.raises(ServiceError) as exc:
        svc._refuse_while_plate_moves()
    assert exc.value.status_code == 409


cv2 = pytest.importorskip("cv2")


def test_rig_presence_park_tiles_and_interlock(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from orca_ui.api.visual_calibration import EXPERIMENT, build_router
    if not (EXPERIMENT / "visual_calibration").is_dir():
        pytest.skip("no visual calibration experiment")
    router = build_router(tmp_path, mock=True)
    app = FastAPI()
    app.include_router(router)
    c = TestClient(app)
    base = "/api/visual-calibration"
    assert c.get(f"{base}/rig/presence").json()["connected"] is False
    monkeypatch.delenv("ORCA_MOCK_RIG", raising=False)
    assert router.start_rig_watcher() is False                     # mock: only with ORCA_MOCK_RIG=1
    p = c.post(f"{base}/rig/scan").json()
    assert p["connected"] and p["model"] == "mock" and p["turntable"]["connected"]

    blocker = {"why": None}
    router.attach_hand(lambda: set(), lambda: blocker["why"])
    c.post(f"{base}/turntable/home")
    blocker["why"] = "the hand is moving"
    r = c.post(f"{base}/turntable/move", json={"angle": 30})
    assert r.status_code == 409 and "hand" in r.json()["detail"]
    assert c.post(f"{base}/turntable/torque-off").status_code == 200   # never blocked
    blocker["why"] = None
    seen = []
    import visual_calibration.turntable as T
    move = T.Turntable.move
    monkeypatch.setattr(T.Turntable, "move", lambda self, *a, **k: (seen.append(router.plate_motion_guard()),
                                                                     move(self, *a, **k))[1])
    st = c.post(f"{base}/turntable/park").json()
    swap = c.get(f"{base}/rig").json()["swap_angle"]
    assert abs(st["angle"] - swap) < 0.2 and st["torque"] is False
    assert seen and "plate" in seen[0] and router.plate_motion_guard() is None

    tw = c.get(f"{base}/twin/state").json()
    assert len(tw["hand"]["rig_from_hand"]) == 4 and tw["swap_angle"] == swap
    png = c.get(f"{base}/twin/tiles/tile_r1_s0.png")
    assert png.status_code == 200 and png.content[:4] == b"\x89PNG"
    assert c.get(f"{base}/twin/tiles/nope.png").status_code == 404


def test_a_rig_board_unplugged_or_re_plugged_is_found_again_by_its_usb_serial(tmp_path, monkeypatch):
    """26 Nov: the turntable kept its dead /dev/cu.usbmodem101 until a restart. The watcher lets go
    of a board whose port left the listing, or whose link stopped answering (re-plugged into the same
    port), and finds it again by its USB serial; the presence says so."""
    import threading

    import serial.tools.list_ports
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from orca_core.constants import KNOWN_VIDS
    from orca_core.hardware.sensing import serial_discovery
    from orca_ui.api.visual_calibration import EXPERIMENT, build_router
    if not (EXPERIMENT / "visual_calibration").is_dir():
        pytest.skip("no visual calibration experiment")
    vid = next(iter(KNOWN_VIDS["oh_board"]))
    ports = {"/dev/cu.usbmodem101": RIG}
    monkeypatch.setattr(serial.tools.list_ports, "comports", lambda: [
        SimpleNamespace(device=d, serial_number=s, vid=vid) for d, s in ports.items()])
    monkeypatch.setattr(serial_discovery, "port_in_use", lambda port: False)
    monkeypatch.setattr(serial_discovery, "probe_orca_info", lambda port, **k: info("ser-3526"))
    opened = []

    class Table:
        def __init__(self, port):
            self.port, self.dead, self.closed = port, False, False
            self.client = SimpleNamespace(port_name=port, read_position_velocity_current=self.read)
            self.bus = SimpleNamespace(usb_serial=RIG, model="XC430-T240BB-T")
            self.lock, self.torque, self.zero = threading.Lock(), False, None

        def read(self):
            if self.dead:
                raise OSError("write failed: [Errno 6] Device not configured")

        def state(self):
            return SimpleNamespace(as_dict=lambda: {"connected": not self.closed, "port": self.port})

        def close(self):
            self.closed = True

    import visual_calibration.turntable as T
    monkeypatch.setattr(T.Turntable, "open", classmethod(lambda cls, cfg, port=None, **k: opened.append(Table(port)) or opened[-1]))
    app = FastAPI()
    app.include_router(build_router(tmp_path, mock=False))
    scan = lambda: TestClient(app).post("/api/visual-calibration/rig/scan").json()      # one watcher tick

    p = scan()
    assert p["connected"] and p["port"] == "/dev/cu.usbmodem101" and p["lost"] is None
    opened[-1].dead = True                                     # re-plugged into the same port: the old link is dead
    assert scan()["connected"]                                 # one failed read is not yet a dead link
    p = scan()
    assert not p["connected"] and opened[-1].closed and "stopped answering" in p["warnings"][0]
    assert p["lost"]["port"] == "/dev/cu.usbmodem101" and RIG[:12] in p["lost"]["why"]
    p = scan()
    assert p["connected"] and len(opened) == 2 and p["found_again"]["lost_port"] == "/dev/cu.usbmodem101"
    assert "found again on /dev/cu.usbmodem101" in p["reason"] and p["lost"] is None

    opened[-1].client.last_read_ok = False                     # reads that come back with nothing, twice
    scan()
    p = scan()
    assert not p["connected"] and "no answer" in p["warnings"][0]
    assert scan()["connected"] and len(opened) == 3

    ports.clear()
    ports["/dev/cu.usbmodem1101"] = RIG                        # re-plugged into another port
    p = scan()
    assert not p["connected"] and "left /dev/cu.usbmodem101 (unplugged?)" in p["warnings"][0] and opened[-1].closed
    p = scan()
    assert p["connected"] and p["port"] == "/dev/cu.usbmodem1101" and opened[-1].port == "/dev/cu.usbmodem1101"
    assert p["found_again"]["lost_port"] == "/dev/cu.usbmodem101"


def test_a_rig_whose_folders_conflict_is_not_connected_and_says_why(tmp_path, monkeypatch, caplog):
    """Review 28 Nov: rig_home.RigConflictError (a rig.yaml that does not parse, a rig ID another board
    has) only reached the presence warnings through the watcher's catch-all. The board is now not
    connected, the conflict is the rig's state, and the log says it once, by name."""
    import logging

    import serial.tools.list_ports
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from orca_core.constants import KNOWN_VIDS
    from orca_core.hardware.sensing import serial_discovery
    from orca_ui.api.visual_calibration import EXPERIMENT, build_router, _experiment_on_path
    if not (EXPERIMENT / "visual_calibration").is_dir():
        pytest.skip("no visual calibration experiment")
    _experiment_on_path()
    from visual_calibration import rig_home
    if not hasattr(rig_home, "RigConflictError"):
        pytest.skip("an experiment without rig_home.RigConflictError")
    vid = next(iter(KNOWN_VIDS["oh_board"]))
    monkeypatch.setattr(serial.tools.list_ports, "comports",
                        lambda: [SimpleNamespace(device="/dev/cu.usbmodemXXXX", serial_number=RIG, vid=vid)])
    monkeypatch.setattr(serial_discovery, "port_in_use", lambda port: False)
    monkeypatch.setattr(serial_discovery, "probe_orca_info", lambda port, **k: info("rig-2"))
    opened, closed = [], []

    def open_(cls, cfg, port=None, **k):
        opened.append(port)
        return SimpleNamespace(bus=SimpleNamespace(usb_serial=RIG), close=lambda: closed.append(port))
    import visual_calibration.turntable as T
    monkeypatch.setattr(T.Turntable, "open", classmethod(open_))
    why = "board X says rig ID rig-2, but rig folder Y is board Z's"

    def conflicting(usb_serial, identity):
        raise rig_home.RigConflictError(why)
    monkeypatch.setattr(rig_home, "remember", conflicting)
    app = FastAPI()
    app.include_router(build_router(tmp_path, mock=False))
    scan = lambda: TestClient(app).post("/api/visual-calibration/rig/scan").json()
    with caplog.at_level(logging.ERROR, logger="orca_ui.api.visual_calibration"):
        p = scan()
        scan()
    assert not p["connected"] and p["present"] and p["conflict"] == why and opened == []
    assert p["reason"] == "rig folders conflict" and p["warnings"] == [f"not connected: {why}"]
    assert p["identity_claim"] == "rig-2" and p["usb_serial"] == RIG
    logged = [r for r in caplog.records if "RigConflictError" in r.getMessage()]
    assert len(logged) == 1 and why in logged[0].getMessage(), "said once, by name"
    res = TestClient(app).post("/api/visual-calibration/turntable/connect", json={})
    assert res.status_code == 409 and opened == closed, "a manual connect is refused too, its board let go"
    assert res.json()["detail"] == f"turntable: not connected: {why}" and opened == closed == [None]


@pytest.fixture
def rig_code(monkeypatch):
    """The rig code on sys.path and rig_yaml's cache empty, as at a console's start."""
    from orca_ui.api import visual_calibration as vc
    if not (vc.EXPERIMENT / "visual_calibration").is_dir():
        pytest.skip("no visual calibration experiment")
    vc._experiment_on_path()
    from visual_calibration import rig_home
    if not hasattr(rig_home, "board_serials"):
        pytest.skip("an experiment before rig IDs")
    monkeypatch.setattr(vc, "_rig_yaml_cache", {})
    return vc, rig_home


def test_a_rig_id_board_is_a_rig_board_before_its_first_motor_calibration(rig_code, monkeypatch):
    """Review 28 Nov: rig_home.remember records a rig-ID board's USB serial at the top of its rig.yaml
    (`usb_serial`, which the rig config strips), not under turntable.board. The rig's board is still
    known by it: never a hand's candidate, never a motor port."""
    vc, rig_home = rig_code
    new = "AAAA1111BBBB2222"
    assert rig_home.remember(new, "rig-5") == "rig-5"
    assert new in rig_serials(*vc.rig_yaml())
    monkeypatch.setattr(boards, "_usb_serials", lambda: {"/dev/rig": new, "/dev/hand": "HANDSERIAL"})
    assert boards.is_rig_board("/dev/rig") and boards.is_rig_board("/dev/hand") is None


def test_the_rig_boards_last_pins_stay_when_the_rig_config_does_not_load(rig_code, monkeypatch, caplog):
    """Review 28 Nov: a rig config that failed to load left only rig_detect's built-in serial (rig v1's),
    so a pinned rig board could be taken for a hand. Its last pins stay, and every rig.yaml's board."""
    import logging
    from conftest import TEST_RIG_BOARD
    vc, rig_home = rig_code
    from visual_calibration import rig_config
    assert TEST_RIG_BOARD in rig_serials(*vc.rig_yaml())          # the tests' rig.yaml pins it (turntable.board)

    def broken(*a, **k):
        raise rig_config.RigConfigError("rig.yaml: not a mapping")
    monkeypatch.setattr(rig_config.RigConfig, "load", classmethod(broken))
    rig_home.remember("CCCC3333DDDD4444", "rig-6")
    vc.forget_rig_pins()
    with caplog.at_level(logging.WARNING, logger="orca_ui.api.visual_calibration"):
        known = rig_serials(*vc.rig_yaml())
        vc.forget_rig_pins()
        vc.rig_yaml()
    assert {TEST_RIG_BOARD, "CCCC3333DDDD4444"} <= known
    assert [r.getMessage() for r in caplog.records].count(
        "the rig config does not load (rig.yaml: not a mapping): the rig boards' last known pins stay") == 1
    monkeypatch.setattr(vc, "_rig_yaml_cache", {})                # no last pins: still every rig.yaml's board
    assert {TEST_RIG_BOARD, "CCCC3333DDDD4444"} <= rig_serials(*vc.rig_yaml())


@pytest.mark.no_rig
def test_a_fresh_install_with_no_rig_folder_reads_its_pins_quietly(rig_code, monkeypatch, caplog):
    """Re-review 28 Nov: with no rig folder the rig has no id, and an installed rig code (no checkout
    file to fall back to) has no motor calibration path: rig_yaml reads none, and logs no failed load."""
    import logging
    vc, rig_home = rig_code
    from visual_calibration import rig_config
    if hasattr(rig_config, "in_checkout"):
        monkeypatch.setattr(rig_config, "in_checkout", lambda: False)     # as installed
    with caplog.at_level(logging.WARNING, logger="orca_ui.api.visual_calibration"):
        pins = vc.rig_yaml()
    assert not [r for r in caplog.records if "does not load" in r.getMessage()]
    assert pins[1] == {} and "board" in pins[0]                           # turntable.yaml's section, no calibration

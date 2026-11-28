import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

cv2 = pytest.importorskip("cv2")

from orca_ui.api.visual_calibration import EXPERIMENT, build_router

if not (EXPERIMENT / "visual_calibration").is_dir():
    pytest.skip(f"no visual calibration experiment at {EXPERIMENT}", allow_module_level=True)


def client_for(path, mock=False, cameras=None):
    app = FastAPI()
    app.include_router(build_router(path, mock=mock, cameras=cameras))
    return TestClient(app)


class TileCameras:
    """The rig's camera service, both cameras seeing the rendered tile (camera b turned 90°)."""

    names = ["a", "b"]

    def __init__(self):
        self.streams = {}

    def image(self, cam):
        img = cv2.imdecode(np.frombuffer(tile_png(), np.uint8), cv2.IMREAD_COLOR)
        return np.ascontiguousarray(np.rot90(img, -1)) if cam == "b" else img

    def stills(self):
        img = self.image("a")
        return {"a": img, "b": img}

    def stream(self, cam, busy=None, detect=None):
        from visual_calibration.preview import PreviewStream
        if cam not in self.streams:
            self.streams[cam] = PreviewStream(lambda since: ((since or 0) + 1, self.image(cam)), busy=busy,
                                              detect=detect)
        return self.streams[cam]


def live_tiles(c, cam):
    """The tiles the backend finds in `cam`'s live view (the page's overlay), once it found some."""
    for _ in range(100):
        t = c.get(f"/api/visual-calibration/cameras/tiles?cameras={cam}").json()[cam]
        if t["frame"] is not None:
            return t
        __import__("time").sleep(0.05)
    raise AssertionError(f"no tiles from camera {cam}")


def tile_png(first_marker=0):
    """One rendered tile (tile_r0_s0's markers) on a white page, PNG bytes."""
    board = cv2.aruco.CharucoBoard((5, 5), 14.0, 10.5, cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_250),
                                   np.arange(first_marker, first_marker + 12))
    page = np.full((1000, 1400), 255, np.uint8)
    page[150:850, 350:1050] = board.generateImage((700, 700), marginSize=0)
    return cv2.imencode(".png", page)[1].tobytes()


def test_session_photo_detect_and_solve_errors(tmp_path):
    c = client_for(tmp_path, cameras=TileCameras())
    rig = c.get("/api/visual-calibration/rig").json()
    assert rig["stops"][0] == 0 and "tile_r0_s0" in rig["tiles"]
    assert rig["mountings"] == [0.0, 90.0, 180.0, 270.0] and rig["coverage_warnings"] == []
    assert 0 < rig["swap_angle"] < rig["travel"] and rig["rig_board"]["usb_serial"]

    sid = c.post("/api/visual-calibration/sessions", json={"step": "camera"}).json()["id"]
    r = c.post(f"/api/visual-calibration/sessions/{sid}/photos?stop=0", content=tile_png()).json()
    assert r["photo"]["corners"] == 16 and r["detections"][0]["tile"] == "tile_r0_s0" and r["size"] == [1400, 1000]
    assert c.get(f"/api/visual-calibration/sessions/{sid}").json()["photos"][0]["stop_deg"] == 0
    assert c.get("/api/visual-calibration/sessions").json()[0]["photos"] == 1

    # A sweep's stop: the backend's own stills, one photo per camera, tagged (the page posts none).
    r = c.post(f"/api/visual-calibration/sessions/{sid}/capture?stop=30").json()
    assert set(r["cameras"]) == {"a", "b"} and r["size"] == [1400, 1000]
    assert r["cameras"]["b"]["photo"]["camera"] == "b" and r["cameras"]["b"]["detections"][0]["tile"] == "tile_r0_s0"
    assert "camera" not in r["cameras"]["a"]["photo"] and len(c.get(f"/api/visual-calibration/sessions/{sid}").json()["photos"]) == 3

    live = live_tiles(c, "a")                                                      # found in the live view
    assert len(live["detections"]) == 1 and len(live["detections"][0]["uv"]) == 16 and live["size"] == [1280, 914]

    assert c.post(f"/api/visual-calibration/sessions/{sid}/solve").status_code == 400     # one photo is not enough
    assert c.post(f"/api/visual-calibration/sessions/{sid}/apply").status_code == 400     # nothing solved
    assert c.post(f"/api/visual-calibration/sessions/{sid}/photos?stop=15", content=b"").status_code == 400
    assert c.get("/api/visual-calibration/sessions/nope").status_code == 404


def test_turntable_mock_home_and_move(tmp_path):
    c = client_for(tmp_path, mock=True)
    assert c.get("/api/visual-calibration/turntable").json()["connected"] is False
    assert c.post("/api/visual-calibration/turntable/home").status_code == 409            # not connected
    assert c.post("/api/visual-calibration/turntable/connect", json={}).json()["mock"] is True
    assert c.post("/api/visual-calibration/turntable/move", json={"angle": 30}).status_code == 409   # not homed
    assert c.post("/api/visual-calibration/turntable/home").json()["homed"] is True
    assert abs(c.post("/api/visual-calibration/turntable/move", json={"angle": 45}).json()["angle"] - 45) < 0.1
    cal = c.post("/api/visual-calibration/turntable/calibrate").json()
    assert cal["zero_from"] == "calibration" and abs(cal["calibration"]["travel_deg"] - 320) < 1
    off = c.post("/api/visual-calibration/turntable/torque-off").json()
    assert off["connected"] and not off["torque"] and off["angle"] is not None          # free, still read
    assert c.post("/api/visual-calibration/turntable/release").json()["connected"] is False


def test_overlay_before_calibration(tmp_path, monkeypatch):
    c = client_for(tmp_path)
    c.get("/api/visual-calibration/rig")                                           # puts the experiment on sys.path
    from visual_calibration.rig_config import RigConfig
    monkeypatch.setattr(RigConfig, "load_calibration", lambda self: {})          # the real rig may be calibrated
    o = c.get("/api/visual-calibration/overlay?angle=180&rotation=90").json()
    assert o["source"]["camera"] == "nominal" and len(o["camera_from_plate"]) == 4
    assert any(t["facing"] and t["tile"] == "tile_r1_s0" for t in o["tiles"])
    turned = c.get("/api/visual-calibration/overlay?angle=180&rotation=270").json()
    assert turned["camera_from_plate"] == o["camera_from_plate"]                # raw pixels: the page's turn is the page's


@pytest.mark.no_rig
def test_a_rig_with_no_id_is_a_409_on_every_page_that_reads_its_files(monkeypatch):
    """A fresh install (no rig folder, installed rig code): GET /rig, /overlay and /twin/state said 500,
    an uncaught RigConfigError; RigRoute answers 409 with its reason, as /status does."""
    from orca_ui.api import visual_calibration as vc
    vc._experiment_on_path()
    from visual_calibration import rig_config
    monkeypatch.setattr(rig_config, "in_checkout", lambda: False)                # as installed: no checkout files
    c = client_for(None, mock=True)
    for path in ("rig", "status", "overlay?angle=0", "twin/state"):
        r = c.get(f"/api/visual-calibration/{path}")
        assert r.status_code == 409 and "no id" in r.json()["detail"], (path, r.status_code, r.text)


def test_any_other_value_error_stays_an_error():
    """Only the rig config's errors become a 409."""
    from orca_ui.api.visual_calibration import RigRoute
    from fastapi import APIRouter
    router = APIRouter(route_class=RigRoute)

    @router.get("/boom")
    def boom():
        raise ValueError("a bug")
    app = FastAPI()
    app.include_router(router)
    assert TestClient(app, raise_server_exceptions=False).get("/boom").status_code == 500


def test_status_twin_and_orientation(tmp_path, monkeypatch):
    c = client_for(tmp_path, mock=True)
    assert c.post("/api/visual-calibration/camera/uvc").json()["ok"] is True       # no camera to set in mock mode
    s = c.get("/api/visual-calibration/status").json()
    assert [x["id"] for x in s["steps"]] == ["motor", "camera", "rotation", "hand"] and s["turntable"]["connected"] is False

    tiles = client_for(tmp_path, cameras=TileCameras())                            # the live view's tiles turn it
    assert live_tiles(tiles, "a")["orientation"]["rotation"] == 0
    assert live_tiles(tiles, "b")["orientation"]["rotation"] == 270

    assert c.get("/api/visual-calibration/twin/state").json()["angle_source"] == "none"
    c.post("/api/visual-calibration/turntable/connect", json={})
    c.post("/api/visual-calibration/turntable/home")
    c.post("/api/visual-calibration/turntable/move", json={"angle": 45})
    st = c.get("/api/visual-calibration/twin/state").json()
    assert st["angle_source"] == "turntable" and abs(st["angle"] - 45) < 0.2 and len(st["groups"]["rotor"]) == 4
    assert c.get("/api/visual-calibration/twin/state?angle=90").json()["angle"] == 90

    twin = tmp_path / "twin"
    twin.mkdir()
    (twin / "twin.json").write_text('{"groups": {"rotor": "Rz"}}')
    (twin / "rig_plate.glb").write_bytes(b"glTF")
    monkeypatch.setenv("ORCA_RIG_TWIN", str(twin))
    t = c.get("/api/visual-calibration/twin").json()
    assert t["groups"]["rotor"] == "Rz" and t["files"] == ["rig_plate.glb"]
    assert c.get("/api/visual-calibration/twin/files/rig_plate.glb").content == b"glTF"
    assert c.get("/api/visual-calibration/twin/files/..%2Fsecret.glb").status_code == 404
    monkeypatch.setenv("ORCA_RIG_TWIN", str(tmp_path / "nothing"))
    assert c.get("/api/visual-calibration/twin").status_code == 404


def test_photos_take_the_turntables_read_back_angle(tmp_path):
    c = client_for(tmp_path, mock=True)
    sid = c.post("/api/visual-calibration/sessions", json={"step": "camera"}).json()["id"]
    c.post("/api/visual-calibration/turntable/connect", json={})
    c.post("/api/visual-calibration/turntable/home")
    at = c.post("/api/visual-calibration/turntable/move", json={"angle": 15}).json()["angle"]
    r = c.post(f"/api/visual-calibration/sessions/{sid}/photos?stop=15", content=tile_png()).json()
    assert r["photo"]["stop_deg"] == 15 and abs(r["photo"]["plate_deg"] - at) < 0.01
    assert c.post(f"/api/visual-calibration/sessions/{sid}/photos?stop=90", content=tile_png()).status_code == 409
    r = c.post(f"/api/visual-calibration/sessions/{sid}/photos?stop=30&plate=30.2", content=tile_png()).json()
    assert r["photo"]["plate_deg"] == 30.2


def test_live_hand_fit_debug(tmp_path):
    c = client_for(tmp_path, mock=True)
    assert c.post("/api/visual-calibration/live-fit/freeze").status_code == 409                # nothing yet
    frame = cv2.imencode(".jpg", np.full((540, 960), 90, np.uint8))[1].tobytes()
    r = c.post("/api/visual-calibration/live-fit/frame?angle=180&source=zeros&iters=1", content=frame)
    if r.status_code == 500 and "orcahand_description" in r.text:
        pytest.skip("orcahand_description checkout not found")
    r = r.json()
    assert set(r["delta"]) == {"rotation_deg", "translation_mm"} and r["outlines"]["cad"] and r["joints_source"] == "zeros"
    assert c.post("/api/visual-calibration/live-fit/freeze").json()["path"].startswith(str(tmp_path))
    # camera only: the joints too, a kept view, and what the fit sees
    r = c.post("/api/visual-calibration/live-fit/frame?angle=180&iters=1&solve_joints=true&search=true", content=frame).json()
    assert r["joints_source"] == "camera" and len(r["joint_table"]) == 17 and r["segmentation"]["png"]
    assert c.post("/api/visual-calibration/live-fit/keep-view").json() == {"views": 1}
    assert c.post("/api/visual-calibration/live-fit/clear-views").json() == {"views": 0}


def test_the_turntable_torque_is_off_whenever_it_stops(tmp_path, monkeypatch):
    from orca_ui.api import visual_calibration as vc
    monkeypatch.setattr(vc, "HOLD_LEASE_S", 0.5)
    router = build_router(tmp_path, mock=True)
    app = FastAPI()
    app.include_router(router)
    c = TestClient(app)
    api = "/api/visual-calibration/turntable"
    assert not c.post(f"{api}/connect", json={}).json()["torque"]
    assert not c.post(f"{api}/home", json={}).json()["torque"]
    assert not c.post(f"{api}/move", json={"angle": 30}).json()["torque"]
    assert c.post(f"{api}/move", json={"angle": 45, "hold": True}).json()["torque"]          # a sweep's stop
    assert not c.post(f"{api}/torque-off").json()["torque"]                                  # the sweep's end
    assert c.post(f"{api}/move", json={"angle": 60, "hold": True}).json()["torque"]
    import time
    time.sleep(2.5)                                                     # no next move: the page went away
    assert not c.get(api).json()["torque"]
    c.post(f"{api}/move", json={"angle": 70, "hold": True})
    assert router.release_turntable() and not c.get(api).json()["torque"]                   # E-STOP


def test_a_move_without_hold_leaves_it_to_turntable_yaml(tmp_path, monkeypatch):
    """`hold` not sent: motor.hold_after_move decides (the request's default False used to win, so
    the yaml never applied); sent, true or false wins either way. A hold the yaml asked for is leased
    like a sweep's: the watchdog still drops it once the moves stop."""
    import time

    from orca_ui.api import visual_calibration as vc
    vc._experiment_on_path()
    from visual_calibration.rig_config import RigConfig
    monkeypatch.setattr(vc, "HOLD_LEASE_S", 0.5)
    api = "/api/visual-calibration/turntable"
    load = RigConfig.load

    def console(hold_after_move):
        def holding(*a, **k):
            r = load(*a, **k)
            r.raw["turntable"]["motor"]["hold_after_move"] = hold_after_move
            return r
        monkeypatch.setattr(RigConfig, "load", holding)
        c = client_for(tmp_path, mock=True)
        c.post(f"{api}/connect", json={})
        c.post(f"{api}/home", json={})
        return c

    c = console(False)                                                  # the rig's turntable.yaml
    assert not c.post(f"{api}/move", json={"angle": 30}).json()["torque"]
    assert c.post(f"{api}/move", json={"angle": 45, "hold": True}).json()["torque"]
    assert not c.post(f"{api}/move", json={"angle": 50, "hold": False}).json()["torque"]
    c = console(True)
    assert c.post(f"{api}/move", json={"angle": 30}).json()["torque"]           # the yaml holds it
    assert not c.post(f"{api}/move", json={"angle": 40, "hold": False}).json()["torque"]
    assert c.post(f"{api}/move", json={"angle": 45}).json()["torque"]
    time.sleep(2.5)                                                     # no next move: the lease ran out
    assert not c.get(api).json()["torque"]
    assert c.post(f"{api}/move", json={"angle": 60}).json()["torque"]
    assert not c.post(f"{api}/torque-off").json()["torque"]


def test_the_hold_lease_is_taken_by_the_move_that_runs_and_counts_from_its_end(tmp_path, monkeypatch):
    """A request refused (the hand moving, the turntable busy) dropped the running hold's lease, so
    the watchdog let a held plate go; a long move used up its lease turning, so it could run out
    mid-photo. The lease is taken as the move runs and again at its end, unless a torque-off came
    during it."""
    import threading
    import time

    from orca_ui.api import visual_calibration as vc
    monkeypatch.setattr(vc, "HOLD_LEASE_S", 60.0)
    router = build_router(tmp_path, mock=True)
    app = FastAPI()
    app.include_router(router)
    c = TestClient(app)
    api = "/api/visual-calibration/turntable"
    held = lambda: "holding the plate" in c.post("/api/visual-calibration/rig-check").text
    c.post(f"{api}/connect", json={})
    c.post(f"{api}/home", json={})
    assert c.post(f"{api}/move", json={"angle": 30, "hold": True}).json()["torque"]
    router.attach_hand(lambda: set(), lambda: "the hand is moving")
    assert c.post(f"{api}/move", json={"angle": 40, "hold": False}).status_code == 409
    router.attach_hand(lambda: set(), lambda: None)
    time.sleep(1.5)                                                     # the watchdog's tick
    assert c.get(api).json()["torque"] and held()                       # still held, still leased
    monkeypatch.setattr(vc, "HOLD_LEASE_S", 0.6)
    from visual_calibration.turntable import Turntable
    ramp = Turntable._ramp
    monkeypatch.setattr(Turntable, "_ramp", lambda self, *a, **k: (time.sleep(0.8), ramp(self, *a, **k))[1])
    assert c.post(f"{api}/move", json={"angle": 45, "hold": True}).json()["torque"]
    assert held()                                                       # the lease counts from the move's end
    out = {}
    w = threading.Thread(target=lambda: out.update(r=c.post(f"{api}/move", json={"angle": 50, "hold": True})))
    w.start()
    time.sleep(0.3)
    c.post(f"{api}/torque-off")                                         # during the move: it ends it, released
    w.join(5)
    assert out["r"].status_code == 409 and not held() and not c.get(api).json()["torque"]


def test_lookup_table_command(tmp_path, monkeypatch):
    import json
    import sys

    from orca_ui import research
    monkeypatch.setattr(research, "_enabled", True)
    sys.path.insert(0, str(EXPERIMENT))
    from hand_study import lut as L
    from hand_study.configs import JOINTS, ROM
    monkeypatch.setattr(L, "STUDY", tmp_path)
    c = client_for(tmp_path / "vc")
    assert c.get("/api/visual-calibration/lut").json()["available"] is False
    assert c.post("/api/visual-calibration/lut/command", json={"angles": {"index_mcp": 10}}).status_code == 409
    rng = np.random.default_rng(0)
    C = {j: rng.uniform(*ROM[j], 80) for j in JOINTS}
    tables = {}
    for j in JOINTS:
        t = L.JointTable(j, [])
        t.fit(C, 0.9 * C[j] + 2.0)
        tables[j] = t
    (tmp_path / "lut_model.json").write_text(json.dumps(L.Lut(tables).to_json()))
    assert c.get("/api/visual-calibration/lut").json()["available"] is True
    r = c.post("/api/visual-calibration/lut/command", json={"angles": {"index_mcp": 20.0}}).json()
    assert abs(r["command"]["index_mcp"] - (20.0 - 2.0) / 0.9) < 0.5
    assert abs(r["reached"]["index_mcp"] - 20.0) < 0.3
    r = c.post("/api/visual-calibration/lut/command", json={"angles": {"index_mcp": 40.0}, "use_lut": False}).json()
    assert r["command"]["index_mcp"] == 40.0 and abs(r["reached"]["index_mcp"] - 38.0) < 0.3



def test_a_torque_off_the_motor_did_not_take_is_tried_again(tmp_path, monkeypatch):
    """set_torque_enabled names the ids it could not set without raising: the plate's torque flag
    said off while the motor held it, and the watchdog (started only by a held move) skipped it. The
    flag stays on now and the watchdog, running from the connection, tries again every second."""
    import time

    from orca_ui.api import visual_calibration as vc
    vc._experiment_on_path()
    from visual_calibration.turntable import MockTurntableClient
    set_torque, fails, motors = MockTurntableClient.set_torque_enabled, [], []

    def flaky(self, ids, on, *a, **kw):
        motors.append(self)
        return list(ids) if not on and fails and fails.pop() else set_torque(self, ids, on, *a, **kw)
    monkeypatch.setattr(MockTurntableClient, "set_torque_enabled", flaky)
    c = client_for(tmp_path, mock=True)
    api = "/api/visual-calibration/turntable"
    c.post(f"{api}/connect", json={})
    c.post(f"{api}/home", json={})
    fails[:] = [1, 1]
    assert c.post(f"{api}/move", json={"angle": 30}).json()["torque"]          # the off did not take
    held = lambda: any(motors[-1]._torque_enabled.values())
    assert held()
    deadline = time.monotonic() + 5.0
    while held() and time.monotonic() < deadline:
        time.sleep(0.1)
    assert not held() and not c.get(api).json()["torque"]


def test_the_plate_motor_s_temperature_and_fault_are_shown_and_a_hot_one_holds_nothing(tmp_path, monkeypatch):
    """Hand runs hold the plate for minutes at a stop and nothing read the turntable motor's
    temperature: GET /turntable shows it and any latched hardware error (orca_core's tests: by name);
    a held move above 60 °C is refused, so a hand run's next stop waits for it."""
    from orca_ui.api import visual_calibration as vc
    vc._experiment_on_path()
    from visual_calibration import turntable as tt
    from visual_calibration.turntable import MockTurntableClient
    monkeypatch.setattr(tt, "HEALTH_EVERY_S", 0.0)                     # every reading fresh
    c = client_for(tmp_path, mock=True)
    api = "/api/visual-calibration/turntable"
    off = c.get(api).json()
    assert off["temperature_c"] is None and off["hardware_error"] is None
    c.post(f"{api}/connect", json={})
    c.post(f"{api}/home", json={})
    s = c.get(api).json()
    assert s["temperature_c"] == 35.0 and s["hardware_error"] == []
    monkeypatch.setattr(MockTurntableClient, "temperature_c", 64.0)
    r = c.post(f"{api}/move", json={"angle": 30, "hold": True})
    assert r.status_code == 409 and r.json()["detail"] == "turntable motor at 64 °C: let it cool"
    assert c.get(api).json()["temperature_c"] == 64.0 and not c.get(api).json()["torque"]
    assert c.post(f"{api}/move", json={"angle": 30}).status_code == 200      # one that releases still runs


def test_the_motor_calibration_waits_for_the_operator_after_estop_and_ends_on_one(tmp_path, monkeypatch):
    """The motor calibration was neither latched by E-STOP nor abortable: it ran while latched, and
    one landing mid-run let it go on homing (and measuring) for its whole length."""
    import threading
    import time

    from orca_ui.api import visual_calibration as vc
    vc._experiment_on_path()
    from visual_calibration.turntable import Turntable
    router = build_router(tmp_path, mock=True)
    app = FastAPI()
    app.include_router(router)
    c = TestClient(app)
    api = "/api/visual-calibration/turntable"
    c.post(f"{api}/connect", json={})
    c.post(f"{api}/home", json={})
    router.latch_estop()
    r = c.post(f"{api}/calibrate")
    assert r.status_code == 409 and "E-STOP is active" in r.json()["detail"]
    ramp, ramps = Turntable._ramp, []
    monkeypatch.setattr(Turntable, "_ramp", lambda self, *a, **k: (ramps.append(1), time.sleep(0.05), ramp(self, *a, **k))[2])
    out = {}
    seen = c.get(api).json()["estop_count"]
    w = threading.Thread(target=lambda: out.update(r=c.post(f"{api}/calibrate", json={"operator": seen})))
    w.start()
    time.sleep(0.12)
    router.latch_estop()
    router.release_turntable()
    n = len(ramps)
    w.join(30)
    assert out["r"].status_code == 409 and "E-STOP is active" in out["r"].json()["detail"]
    assert len(ramps) - n <= 1 and not c.get(api).json()["torque"]


def test_a_move_waits_a_moment_for_a_poll_holding_the_turntable(tmp_path, monkeypatch):
    """A poll's read holds the turntable's lock for a moment: a move arriving then was refused as
    busy. It waits up to BUSY_WAIT_S; a real motion still makes it busy."""
    import threading
    import time

    from orca_ui.api import visual_calibration as vc
    vc._experiment_on_path()
    from visual_calibration.turntable import Turntable
    opened, open_ = [], Turntable.open
    monkeypatch.setattr(Turntable, "open", lambda *a, **k: opened.append(open_(*a, **k)) or opened[-1])
    c = client_for(tmp_path, mock=True)
    api = "/api/visual-calibration/turntable"
    c.post(f"{api}/connect", json={})
    c.post(f"{api}/home", json={})
    t = opened[-1]

    def poll(hold_s):
        with t.lock:
            time.sleep(hold_s)
    w = threading.Thread(target=poll, args=(0.15,))
    w.start()
    time.sleep(0.02)
    assert c.post(f"{api}/move", json={"angle": 30}).status_code == 200
    w.join()
    w = threading.Thread(target=poll, args=(1.0,))
    w.start()
    time.sleep(0.02)
    r = c.post(f"{api}/move", json={"angle": 40})
    assert r.status_code == 409 and r.json()["detail"] == "the turntable is busy"
    w.join()


def test_a_dead_link_s_torque_off_is_retried_every_few_seconds_after_three_tries(tmp_path, monkeypatch):
    """A torque-off that never takes (the link dead) was retried every second, each try holding the
    turntable's lock for the write's retries (~0.75 s): the bus was nobody else's. After OFF_RETRIES
    failed tries the watchdog backs off to every OFF_BACKOFF_S."""
    import time

    from orca_ui.api import visual_calibration as vc
    vc._experiment_on_path()
    from visual_calibration.turntable import MockTurntableClient
    monkeypatch.setattr(vc, "OFF_BACKOFF_S", 60.0, raising=False)
    set_torque, dead, offs = MockTurntableClient.set_torque_enabled, [False], []

    def link(self, ids, on, *a, **kw):
        if not on and dead[0]:
            offs.append(time.monotonic())
            return list(ids)
        return set_torque(self, ids, on, *a, **kw)
    monkeypatch.setattr(MockTurntableClient, "set_torque_enabled", link)
    c = client_for(tmp_path, mock=True)
    api = "/api/visual-calibration/turntable"
    c.post(f"{api}/connect", json={})
    c.post(f"{api}/home", json={})
    dead[0] = True
    c.post(f"{api}/move", json={"angle": 30})                          # its torque-off: try 1
    time.sleep(6.5)
    assert 3 <= len(offs) <= 4                                         # the move's, then 3 a second apart
    assert c.get(api).json()["torque"]


def test_a_torque_off_is_never_skipped_while_the_turntable_is_in_use(tmp_path, monkeypatch):
    """Torque off while the turntable's lock was held (a move running, a poll's read) returned the
    state and wrote nothing: a held move kept its torque. It now ends the running move within a
    tick, writes the torque off at once and again under the lock once it is free, and says so."""
    import threading
    import time

    from orca_ui.api import visual_calibration as vc
    vc._experiment_on_path()
    from visual_calibration.turntable import Turntable
    opened, open_ = [], Turntable.open
    monkeypatch.setattr(Turntable, "open", lambda *a, **k: opened.append(open_(*a, **k)) or opened[-1])
    monkeypatch.setattr(vc, "HOLD_LEASE_S", 60.0)
    c = client_for(tmp_path, mock=True)
    api = "/api/visual-calibration/turntable"
    c.post(f"{api}/connect", json={})
    c.post(f"{api}/home", json={})
    t = opened[-1]
    enabled = lambda: t.client._torque_enabled[t.motor_id]
    assert c.post(f"{api}/move", json={"angle": 30, "hold": True}).json()["torque"]

    def poll():
        with t.lock:
            time.sleep(0.3)
    w = threading.Thread(target=poll)
    w.start()
    time.sleep(0.02)
    r = c.post(f"{api}/torque-off").json()
    w.join()
    assert not r["torque"] and r["torque_off"] == {"written": True, "locked": True} and not enabled()
    goal = t._goal
    monkeypatch.setattr(t, "_goal", lambda rad: (time.sleep(0.02), goal(rad))[1])   # a slow held move
    out = {}
    w = threading.Thread(target=lambda: out.update(r=c.post(f"{api}/move", json={"angle": 200, "hold": True})))
    w.start()
    time.sleep(0.3)
    r = c.post(f"{api}/torque-off").json()
    w.join(10)
    assert out["r"].status_code == 409 and not r["torque"] and not enabled()
    assert c.get(api).json()["angle"] < 150.0 and not c.get(api).json()["torque"]


def test_a_click_s_count_from_another_console_never_disables_the_latch(tmp_path):
    """The latch cleared up to whatever count a click sent: a page from before a console restart
    (count 5, the new console 0), or any large number, left every later E-STOP already cleared."""
    router = build_router(tmp_path, mock=True)
    app = FastAPI()
    app.include_router(router)
    c = TestClient(app)
    api = "/api/visual-calibration/turntable"
    c.post(f"{api}/connect", json={})
    assert c.post(f"{api}/home", json={"operator": 5}).status_code == 200
    router.latch_estop()
    assert c.get(api).json()["estopped"] is True
    r = c.post(f"{api}/move", json={"angle": 30})
    assert r.status_code == 409 and "E-STOP is active" in r.json()["detail"]

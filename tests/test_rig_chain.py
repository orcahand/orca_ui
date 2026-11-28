"""The rig's one button (Calibrate the rig): cameras -> light -> 1a -> 1b -> save, each what the operator
does by hand on the page, over the mock turntable and a synthetic rig: two cameras where config.yaml
mounts them, seeing the tower's tiles as the solver's tests make them (the detector is fed the tiles
each frame shows). Its save gate, its refusals against the hand's runs and Stop / E-STOP."""

import threading
import time

import numpy as np
import pytest
import yaml

pytest.importorskip("cv2")

from orca_ui.api.visual_calibration import EXPERIMENT, RIG_STEPS, _experiment_on_path

if not (EXPERIMENT / "visual_calibration" / "camera_tune.py").is_file():
    pytest.skip(f"no rig calibration with camera tuning at {EXPERIMENT}", allow_module_level=True)

from tests.test_hand_run import SLEEPER, VC, _console, _wait_for  # noqa: E402
from tests.conftest import TEST_RIG_BOARD  # noqa: E402
from tests.test_visual_calibration_api import client_for  # noqa: E402

RC = f"{VC}/rig-chain"
SIZE = (1920, 1080)
VIEW_DEG = 78.0                                           # as obliquely as the rig's cameras find a tile
UP = {"a": (0.0, 1.0, 0.0), "b": (1.0, 0.0, 0.0)}           # a on its side, b portrait (the rig's BRIOs)


class Scene:
    """The synthetic rig: per camera its true pose (config.yaml's mount, `off` mm away), the tower on
    the plate at the turntable's angle (+ a small stop error); `noise` px on every corner; `hide`:
    tiles a camera never finds (bad light)."""

    def __init__(self, noise=0.2, off=None, hide=None):
        _experiment_on_path()
        from visual_calibration.calibration_object import CalibrationObject
        from visual_calibration.camera import Lens, look_at
        from visual_calibration.rig_config import RigConfig
        rig = RigConfig.load()
        self.obj = CalibrationObject.from_config(rig.raw["calibration_object"])
        self.lens = Lens(1142.0, 1141.8, 958.0, 541.0, SIZE, (0.03, -0.05, 0.0002, 0.0004, 0.01))
        self.poses = {}
        for c in ("a", "b"):
            n = rig.nominal_of(c)
            self.poses[c] = look_at(np.add(n["position"], (off or {}).get(c, (0.0, 0.0, 0.0))), n["look_at"], up=UP[c])
        self.noise, self.hide = noise, hide or {}
        self.frames: list = []

    def detections(self, cam: str, angle: float):
        from visual_calibration.detect import TileDetection
        from visual_calibration.rig_calibration import _rz
        rng = np.random.default_rng(int(angle * 100) + (0 if cam == "a" else 7))
        Rz = _rz(np.array([angle + 0.2 * np.sin(np.radians(angle))]))[0]
        eye, out = self.poses[cam].translation, []
        for name, tile in self.obj.tiles.items():
            if name in self.hide.get(cam, ()):
                continue
            pose = tile.pose
            normal, centre = Rz @ -pose.rotation[:, 2], Rz @ pose.apply_to_points(self.obj.spec.corners).mean(0)
            if normal @ (eye - centre) / np.linalg.norm(eye - centre) < np.cos(np.deg2rad(VIEW_DEG)):
                continue
            X = (Rz @ pose.apply_to_points(self.obj.spec.corners).T).T
            uv = self.lens.project(self.poses[cam].inverse().apply_to_points(X))
            ok = np.all((uv > 20) & (uv < np.array(SIZE) - 20), axis=1)
            if ok.sum() >= 6:
                ids = np.flatnonzero(ok)
                out.append(TileDetection(name, ids, uv[ok] + rng.normal(0, self.noise, (len(ids), 2)), 12))
        return out

    def frame(self, cam: str, angle: float) -> np.ndarray:
        img = np.zeros((SIZE[1], SIZE[0], 3), np.uint8)
        img[0, 0, :2] = divmod(len(self.frames), 256)
        img[0, 1, 0] = 0xAB                        # a frame of this scene
        self.frames.append((cam, angle))
        return img

    def seen(self, img):
        if img.shape[:2] != (SIZE[1], SIZE[0]) or img[0, 1, 0] != 0xAB:
            return None
        return self.frames[int(img[0, 0, 0]) * 256 + int(img[0, 0, 1])]


class Cameras:
    """The rig's camera service over the scene: identified, tuned (to fixed values), stills of the
    tower at the turntable's angle. `fail`: what preflight raises; `gate`: an Event stills wait on."""

    names = ["a", "b"]

    def __init__(self, scene, plate):
        self.scene, self.plate = scene, plate
        self.ok, self.fail, self.gate, self.in_stills = False, None, None, threading.Event()
        self.preflights, self.tunes = [], 0
        self.tune_extra: dict = {}   # per camera, over tune's answer
        self.streams = {}

    def preflight(self, detector=None, write=True):
        if self.fail:
            from visual_calibration.rig_cameras import CameraIdentityError
            raise CameraIdentityError(self.fail)
        self.preflights.append(detector is not None)
        self.ok = True
        return {"indices": {"a": 0, "b": 1}, "identified_by": "serial", "at": "now"}

    def tune(self, detector, check=None):
        self.tunes += 1
        check and check()
        return {c: {"tuned": True, "absolute_focus": 21 + i, "absolute_exposure_time": 300,
                    "focus": {"ok": True, "why": None},
                    "exposure": {"fixed": True, "ok": True, "why": None, "value": 300},     # never tuned
                    **self.tune_extra.get(c, {})}
                for i, c in enumerate(self.names)}

    def stills(self, after=None):
        self.in_stills.set()
        if self.gate is not None:
            self.gate.wait(30)
        angle = self.plate()
        return {c: self.scene.frame(c, angle) for c in self.names}

    def unverify(self):
        self.ok = False

    def close(self):
        pass


class Usb:
    """Two BRIOs on USB for a real RigCameras: serial SA/SB, OpenCV stream = index, each holding the
    controls uvcc last set (config.yaml's to begin with); a stream's brightness follows its exposure."""

    def __init__(self, tracked):
        from visual_calibration.uvc import wanted
        self.controls = {s: wanted(tracked["cameras"][c]["uvc"]) for c, s in (("a", "SA"), ("b", "SB"))}

    def devices(self):
        return [{"name": "BRIO", "vendor": 1133, "product": 2142, "serial": s, "location": loc, "address": i}
                for i, (s, loc) in enumerate((("SA", 0x14100000), ("SB", 0x14200000)))]

    def av(self):
        return [{"name": "BRIO", "unique_id": f"0x{d['location']:x}{1133:04x}{2142:04x}"} for d in self.devices()]

    def open(self, index, size):
        usb, serial = self, ("SA", "SB")[index]

        class Stream:
            opens = 1

            def still(self, after=None, timeout=10.0):
                return np.full((24, 32, 3), min(250, 1.2 * usb.controls[serial]["absolute_exposure_time"]), np.uint8)

            def close(self):
                pass
        return Stream()

    def uvcc(self, uvc):
        usb, serial = self, uvc["device"]["serial"]

        class Controls:
            def export(self):
                return dict(usb.controls[serial])

            def set(self, control, value):
                usb.controls[serial][control] = value
        return Controls()


@pytest.fixture
def rig(tmp_path, monkeypatch):
    """A console's visual-calibration router over the mock turntable and the synthetic rig."""
    _experiment_on_path()
    from visual_calibration import detect, turntable
    scene = Scene()
    opened = []
    real_open = turntable.Turntable.open.__func__

    def open_(cls, *a, **kw):
        opened.append(real_open(cls, *a, **kw))
        return opened[-1]
    monkeypatch.setattr(turntable.Turntable, "open", classmethod(open_))
    real_detect = detect.TileDetector.detect

    def detect_(self, image):
        seen = rig.scene.seen(image)
        return real_detect(self, image) if seen is None else rig.scene.detections(*seen)
    monkeypatch.setattr(detect.TileDetector, "detect", detect_)
    cams = Cameras(scene, lambda: opened[-1].peek_angle())
    c = client_for(tmp_path / "sessions", mock=True, cameras=cams)
    rig.scene, rig.cams, rig.client, rig.opened, rig.sessions = scene, cams, c, opened, tmp_path / "sessions"
    return rig


def _end(c, timeout=120.0) -> dict:
    assert _wait_for(lambda: c.get(RC).json().get("ended") is not None, timeout=timeout)
    return c.get(RC).json()


def _rig_files():
    """The rig's calibration.yaml and rig.yaml (None: not there, or only the tests' board pin)."""
    from visual_calibration.rig_config import RigConfig
    home = RigConfig.load().home
    read = lambda n: yaml.safe_load(open(f"{home}/{n}").read()) if __import__("os").path.exists(f"{home}/{n}") else None
    local = read("rig.yaml")
    return read("calibration.yaml"), None if local == {"turntable": {"board": {"usb_serial": TEST_RIG_BOARD}}} else local


def test_the_one_button_calibrates_the_rig_and_saves_it_with_the_tuned_controls(rig):
    c = rig.client
    assert c.get(RC).json()["state"] == "idle"
    started = c.post(f"{RC}/start").json()
    assert started["state"] == "running" and [s["name"] for s in started["steps"]] == list(RIG_STEPS)
    assert set(started) >= {"state", "started", "ended", "step", "stopped", "failed_step", "reason", "summary",
                            "steps", "progress"}
    seen = []
    while c.get(RC).json().get("ended") is None:
        p = c.get(RC).json().get("progress")
        if p and p.get("phase") == "photo":
            seen.append(p)
        time.sleep(0.05)
    end = c.get(RC).json()
    assert end["state"] == "done", end
    assert [s["state"] for s in end["steps"]] == ["done"] * 5 and end["progress"] is None
    assert seen and set(seen[0]) >= {"stop", "of", "angle", "session"} and seen[0]["of"] == 22
    s = end["summary"]
    assert s["verdict"] == "saved" and s["next"] == "Saved: the rig is calibrated. Mount the hand."
    assert s["gate"]["verdict"] == "ok" and s["fit_px"] < 1.0 and s["camera_fit_px"] < 1.0
    assert s["light"]["cameras"]["a"]["missing"] == [] and len(s["light"]["stops"]) == 11
    assert rig.cams.preflights[:2] == [True, True], "identity with the tower's tiles, before and after tuning"
    calibration, local = _rig_files()
    assert calibration["rotation_session"] == end["steps"][3]["result"]["session"]
    assert local["cameras"] == {"a": {"uvc": {"absolute_focus": 21}}, "b": {"uvc": {"absolute_focus": 22}}}, \
        "focus only: the exposure is config.yaml's"
    from visual_calibration.rig_config import RigConfig
    assert RigConfig.load().cameras["b"]["uvc"]["absolute_focus"] == 22, "every later preflight locks them"
    # The next preflight of the real camera service sets them: rig.yaml (the tuned values, here also
    # the serials) over config.yaml's.
    from visual_calibration.rig_cameras import RigCameras
    RigConfig.load().save_local({"cameras": {c: {"uvc": {"device": {"serial": s}}} for c, s in (("a", "SA"), ("b", "SB"))}})
    tracked = RigConfig.load().tracked
    usb = Usb(tracked)
    RigCameras(RigConfig.load, open_camera=usb.open, uvcc=usb.uvcc, devices=usb.devices, av_devices=usb.av).preflight()
    assert {s: (v["absolute_focus"], v["absolute_exposure_time"]) for s, v in usb.controls.items()} == \
        {"SA": (21, 300), "SB": (22, 300)}
    assert tracked["cameras"]["b"]["uvc"]["absolute_focus"] != 22, "config.yaml says otherwise: rig.yaml's focus wins"
    assert tracked["cameras"]["b"]["uvc"]["absolute_exposure_time"] == 300, "the exposure is config.yaml's"
    assert RigConfig.load().hand_study == {"mask_only_max": 0.15, "mask_only_max_camera": {"b": 0.20},
                                           "min_views_per_camera": 2, "mask_only": "abort", "plate_speed_deg_s": 30.0,
                                           "plate_settle_s": 0.0, "hand_speed_deg_s": 45.0}, "the mask check's defaults"
    assert not rig.opened[-1].torque, "torque off at the end"
    sid = end["steps"][3]["result"]["session"]
    assert c.get(f"{VC}/sessions/{sid}").json()["gate"]["verdict"] == "ok", "the manual Save to rig sees the gate"


def test_the_cameras_step_warns_of_a_kept_focus_not_of_the_fixed_exposure(rig):
    """The tuner kept config.yaml's focus (the tuned one found fewer corners): its why is among the
    step's warnings. The fixed exposure (ok, no why) is none; an older rig code's kept exposure still is."""
    rig.cams.tune_extra = {
        "a": {"focus": {"ok": False, "why": "focus 30 found 40 tile corners, config.yaml's 21 48: kept 21"}}}
    rig.client.post(f"{RC}/start")
    end = _end(rig.client)
    assert end["steps"][0]["result"]["warnings"] == [
        "camera a: focus 30 found 40 tile corners, config.yaml's 21 48: kept 21"]
    assert end["steps"][0]["result"]["tuned"]["b"]["exposure"] == {"fixed": True, "ok": True, "why": None, "value": 300}
    rig.cams.tune_extra = {
        "b": {"exposure": {"ok": False, "why": "no exposure kept its corners from frame to frame: kept 300"}}}
    rig.client.post(f"{RC}/start")
    end = _end(rig.client)
    assert end["steps"][0]["result"]["warnings"] == [
        "camera b: no exposure kept its corners from frame to frame: kept 300"]


def test_a_chain_session_saved_by_hand_brings_the_controls_its_photos_were_taken_at(rig):
    """The lens and the focus it was solved at go into force together, also through Save to rig."""
    c = rig.client
    c.post(f"{RC}/start")
    end = _end(c)
    sid = end["steps"][3]["result"]["session"]
    assert end["summary"]["verdict"] == "saved"
    from visual_calibration.rig_config import RigConfig, save_rig_local_uvc
    save_rig_local_uvc(RigConfig.load(), {"a": {"absolute_focus": 70}, "b": {"absolute_focus": 60}})   # since changed
    r = c.post(f"{VC}/sessions/{sid}/apply").json()
    assert r["gate"]["verdict"] == "ok" and r["camera_settings"].endswith("rig.yaml")
    assert RigConfig.load().cameras["a"]["uvc"]["absolute_focus"] == 21, "the session's own, back with its lens"


def test_a_calibration_that_cannot_be_written_puts_the_tuned_controls_back(rig, monkeypatch):
    """rig.yaml (the focus) is written before calibration.yaml (the lens): when the lens cannot be
    written, rig.yaml is put back as it was, or the next preflight would set a focus no lens was solved at."""
    from visual_calibration import session
    from visual_calibration.rig_config import RigConfig, save_rig_local_uvc
    c = rig.client
    before = open(save_rig_local_uvc(RigConfig.load(), {"a": {"absolute_focus": 70}})).read()

    def apply(self, rig=None, result=None):
        raise OSError("disk full")
    monkeypatch.setattr(session.Session, "apply", apply)
    c.post(f"{RC}/start")
    end = _end(c)
    assert (end["state"], end["failed_step"]) == ("failed", "save"), end
    assert "disk full" in end["reason"] and "put back as it was" in end["reason"]
    assert open(RigConfig.load().local_path).read() == before and _rig_files()[0] is None
    assert RigConfig.load().cameras["a"]["uvc"]["absolute_focus"] == 70


def test_the_manual_save_applies_the_very_result_its_gate_passed(rig, monkeypatch):
    """The gate and the apply read one result, under the rig lock: a solve landing in between (here
    right after the gate) cannot slip a result past the gate."""
    from visual_calibration import save_gate
    c = rig.client
    c.post(f"{RC}/start")
    sid = _end(c)["steps"][3]["result"]["session"]
    path = __import__("pathlib").Path(rig.sessions) / sid / "result.yaml"
    good = yaml.safe_load(path.read_text())
    real = save_gate.gate

    def gate(result, step):
        verdict = real(result, step)
        bad = {**good, "fit": {**good["fit"], "reprojection_px": 9.0}}
        path.write_text(yaml.safe_dump(bad))    # another solve's result, right after the gate looked
        return verdict
    monkeypatch.setattr(save_gate, "gate", gate)
    r = c.post(f"{VC}/sessions/{sid}/apply")
    assert r.status_code == 200 and r.json()["gate"]["verdict"] == "ok"
    assert _rig_files()[0]["fit"] == good["fit"], "the result the gate passed, not the one written after"


def test_a_save_goes_into_the_connected_rig_s_folder_when_this_computer_has_several(rig, monkeypatch):
    """Two rig folders here: the connected rig (found by its board's USB serial) is the one the
    start checked, and the one the save writes, not the one the session's name would pick."""
    import types
    from visual_calibration import rig_config, rig_home, turntable
    root = rig_home.rigs_root()
    read_tracked = rig_config._read_tracked                # a checkout that pins a board: the rig before the
                                                           # connect (several rigs here, the tracked file pins none)
    monkeypatch.setattr(rig_config, "_read_tracked", lambda path: {**(raw := read_tracked(path)), "turntable": {
        **raw["turntable"], "board": {**raw["turntable"]["board"], "usb_serial": "PINNEDBOARD0001"}}})
    for rid, serial in (("rig-1", "SER1"), ("rig-2", "SER2")):
        (root / rid).mkdir(parents=True)
        (root / rid / "rig.yaml").write_text(f"id: {rid}\nusb_serial: {serial}\n")
    opening = turntable.Turntable.open.__func__

    def open_(cls, *a, **kw):
        t = opening(cls, *a, **kw)
        t.bus = types.SimpleNamespace(usb_serial="SER2", model="mock")
        return t
    monkeypatch.setattr(turntable.Turntable, "open", classmethod(open_))
    c = rig.client
    assert c.post(f"{VC}/turntable/connect", json={}).status_code == 200
    c.post(f"{RC}/start")
    end = _end(c)
    assert end["summary"]["verdict"] == "saved" and end["summary"]["rig"] == "rig-2", end["summary"]
    saved = yaml.safe_load((root / "rig-2" / "calibration.yaml").read_text())
    assert saved["rotation_session"] == end["steps"][3]["result"]["session"]
    assert yaml.safe_load((root / "rig-2" / "rig.yaml").read_text())["cameras"]["a"]["uvc"]["absolute_focus"] == 21
    assert [p.parent.name for p in root.glob("*/calibration.yaml")] == ["rig-2"]


def test_a_fit_over_1_6_px_is_not_saved_and_the_tuned_controls_are_dropped(rig):
    rig.scene.noise = 1.6
    c = rig.client
    c.post(f"{RC}/start")
    end = _end(c)
    assert (end["state"], end["failed_step"]) == ("failed", "save")
    s = end["summary"]
    assert s["verdict"] == "not_saved" and s["gate"]["verdict"] == "block" and "over 1.6 px" in s["next"]
    assert _rig_files() == (None, None), "nothing saved: no calibration, no tuned controls"
    assert not rig.cams.ok, "the cameras need a preflight again (the rig's own controls)"
    sid = end["steps"][3]["result"]["session"]
    r = c.post(f"{VC}/sessions/{sid}/apply")
    assert r.status_code == 409 and r.json()["detail"].startswith("not saved: the fit is"), "the manual save: gated too"


def test_a_fair_fit_saves_with_a_warning_as_does_a_camera_far_from_its_mount(rig):
    rig.scene.noise = 0.9
    c = rig.client
    c.post(f"{RC}/start")
    s = _end(c)["summary"]
    assert s["verdict"] == "saved_with_warning" and 1.0 < s["fit_px"] <= 1.6 and s["next"].startswith("Saved, with a warning")
    rig.scene.noise, rig.scene.poses["b"] = 0.2, Scene(off={"b": (0.0, 40.0, 0.0)}).poses["b"]
    c.post(f"{RC}/start")
    end = _end(c)
    s = end["summary"]
    assert s["verdict"] == "saved_with_warning", end
    assert any("camera b is 40 mm" in w for w in s["gate"]["warnings"])


def test_a_camera_check_or_light_that_fails_ends_it_there_saying_why(rig):
    c = rig.client
    rig.cams.fail = "camera b (serial 81EF970C) is not plugged in"
    c.post(f"{RC}/start")
    end = _end(c)
    assert (end["state"], end["failed_step"]) == ("failed", "cameras")
    assert end["summary"]["verdict"] == "failed" and "not plugged in" in end["summary"]["next"]
    assert [s["state"] for s in end["steps"]] == ["failed", "todo", "todo", "todo", "todo"]
    rig.cams.fail = None
    rig.scene.hide = {"b": ("tile_r2_s1",)}
    c.post(f"{RC}/start")
    end = _end(c)
    assert (end["state"], end["failed_step"]) == ("failed", "light")
    assert end["reason"] == "not every tile is seen by both cameras: camera B never finds K"
    assert end["summary"]["light"]["cameras"]["b"]["missing"] == ["tile_r2_s1"], "per camera"
    assert end["summary"]["light"]["cameras"]["a"]["missing"] == []
    assert not rig.opened[-1].torque and _rig_files() == (None, None)


def test_stop_ends_it_mid_sweep_torque_off_and_the_manual_rig_steps_wait_meanwhile(rig):
    c = rig.client
    rig.cams.gate = threading.Event()
    c.post(f"{RC}/start")
    assert rig.cams.in_stills.wait(30)
    for method, path in (("post", f"{VC}/sessions"), ("post", f"{VC}/turntable/move"), ("post", f"{VC}/cameras/preflight"),
                         ("post", f"{VC}/turntable/home"), ("post", f"{VC}/rig-check"), ("post", f"{RC}/start")):
        r = getattr(c, method)(path, json={"angle": 30.0} if path.endswith("move") else {})
        assert r.status_code == 409, (path, r.text)
    c.post(f"{RC}/stop")
    rig.cams.gate.set()
    end = _end(c)
    assert end["state"] == "stopped" and end["stopped"] == "stopped" and end["failed_step"] == "light"
    assert end["summary"]["verdict"] == "stopped" and end["summary"]["next"].startswith("Stopped during Check the light")
    assert "torque off" in end["summary"]["next"]
    assert not rig.opened[-1].torque and _rig_files() == (None, None)
    rig.cams.gate, rig.cams.in_stills = threading.Event(), threading.Event()
    c.post(f"{RC}/start")
    assert rig.cams.in_stills.wait(30)
    r = c.post(f"{VC}/turntable/torque-off?unload=1")     # a page closing: the chain goes on
    assert r.status_code == 409 and "rig calibration is running" in r.json()["detail"]
    assert c.get(RC).json()["state"] == "running"
    c.post(f"{VC}/turntable/torque-off")                  # the operator letting the plate go: a stop
    rig.cams.gate.set()
    end = _end(c)
    assert end["stopped"] == "torque off" and end["summary"]["next"].startswith("Stopped (torque off) during")


def test_a_sweep_holding_the_plate_refuses_it(rig):
    c = rig.client
    c.post(f"{VC}/turntable/connect", json={})
    c.post(f"{VC}/turntable/home", json={"hold": True})
    r = c.post(f"{RC}/start")
    assert r.status_code == 409 and "a sweep is holding the plate" in r.json()["detail"]


@pytest.fixture
def console(monkeypatch):
    monkeypatch.setenv("ORCA_RIG_AUTODETECT", "0")
    with _console() as c:
        assert _wait_for(lambda: c.get("/api/status").json()["state"] == "connected")
        yield c


def test_estop_ends_it_and_it_never_runs_beside_the_hands_runs(console, monkeypatch):
    """The whole console (mock hand, mock rig): no rig chain while a hand run runs, no hand run or one
    button while the rig chain runs; E-STOP ends it, torque off."""
    _experiment_on_path()
    from visual_calibration import rig_cameras
    visual = console.app.state.visual
    visual.hand_run.start("ser-0001", command=SLEEPER)
    r = console.post(f"{RC}/start")
    assert r.status_code == 409 and "a hand run is measuring" in r.json()["detail"]
    r = console.post(f"{VC}/turntable/torque-off?unload=1")
    assert r.status_code == 409 and "hand run is measuring" in r.json()["detail"], "a page closing never stops it"
    assert visual.hand_run.alive()
    visual.hand_run.stop("stopped")
    assert _wait_for(lambda: not visual.hand_run.alive())

    held, entered = threading.Event(), threading.Event()
    real = rig_cameras.RigCameras.stills

    def stills(self, after=None):
        entered.set()
        held.wait(30)
        return real(self, after)
    monkeypatch.setattr(rig_cameras.RigCameras, "stills", stills)
    assert console.post(f"{RC}/start").status_code == 200
    assert entered.wait(30)
    for path in (f"{VC}/hand-run/start", f"{VC}/hand-chain/start"):
        r = console.post(path, json={})
        assert r.status_code == 409 and "rig calibration is running" in r.json()["detail"], (path, r.text)
    report = console.post("/api/estop").json()["report"]
    held.set()
    assert report["rig_chain_stopped"] is True and report["turntable_released"] is True
    end = _end(console)
    assert (end["state"], end["stopped"], end["failed_step"]) == ("stopped", "e-stop", "light")
    assert console.get(f"{VC}/turntable").json()["torque"] is False


def _rig_chain_held(console, monkeypatch):
    """Start the rig's one button in a thread and hold it inside its start, past its refusal (where it
    checks the rig's calibration.yaml has a folder): (the thread, an Event that lets it go on)."""
    from visual_calibration.rig_config import CALIBRATION_FILE, RigConfig
    real, held, go = RigConfig.own_file, threading.Event(), threading.Event()
    once = {"armed": True}

    def own_file(self, name):
        if name == CALIBRATION_FILE and once.pop("armed", False):
            held.set()
            go.wait(30)
        return real(self, name)
    monkeypatch.setattr(RigConfig, "own_file", own_file)
    result = {}
    t = threading.Thread(target=lambda: result.update(r=console.post(f"{RC}/start")))
    t.start()
    assert held.wait(30)
    t.result = result
    return t, go


def _rig_chain_ended(console, t, go):
    go.set()
    t.join(30)
    console.app.state.visual.stop_rig_chain("stopped")
    _end(console)


def test_a_rig_check_waits_for_a_rig_calibration_being_started(console, monkeypatch):
    t, go = _rig_chain_held(console, monkeypatch)
    try:
        r = console.post(f"{VC}/rig-check")
        assert r.status_code == 409 and "rig calibration is starting" in r.json()["detail"], r.text
    finally:
        _rig_chain_ended(console, t, go)
    assert t.result["r"].status_code == 200


def test_a_hand_run_start_sees_a_rig_calibration_start_that_finishes_during_its_guard(console, monkeypatch):
    """The handshake: the rig chain's start sets `starting` before its chain runs and clears it after;
    the run's guard reads it before the chain's alive(), so a start finishing between the two reads
    is never missed (the trap: the start finishes right after the guard's alive())."""
    from tests.test_hand_run import _hand_on_file
    from visual_calibration.rig_cameras import RigCameras
    visual = console.app.state.visual
    _hand_on_file(console)
    console.post(f"{VC}/turntable/connect", json={})
    monkeypatch.setattr(visual, "run_command", lambda check_of: SLEEPER)
    held = {}
    real_preflight, real_alive = RigCameras.preflight, visual.rig_chain.alive

    def preflight(self, detector=None, write=True):  # between the run's first look and its guard
        held["t"], held["go"] = _rig_chain_held(console, monkeypatch)
        return real_preflight(self, detector, write)

    def alive():
        was = real_alive()
        if "t" in held and not held.get("done"):      # the start finishes right after this read
            held["done"] = True
            held["go"].set()
            held["t"].join(30)
        return was
    monkeypatch.setattr(RigCameras, "preflight", preflight)
    monkeypatch.setattr(visual.rig_chain, "alive", alive)
    try:
        r = console.post(f"{VC}/hand-run/start", json={"dry": True})
        assert r.status_code == 409 and "rig calibration is starting" in r.json()["detail"], r.text
        assert not visual.hand_run.alive()
    finally:
        monkeypatch.setattr(visual.rig_chain, "alive", real_alive)
        visual.hand_run.stop("stopped")
        _rig_chain_ended(console, held["t"], held["go"])


def test_a_refused_rig_calibration_start_never_stops_the_hand_chain_s_measure(console, monkeypatch):
    """The hand chain's measure starts its run while a click on Calibrate the rig, refused, holds the
    starts' lock: only a rig calibration start past its checks keeps a run from starting."""
    from orca_ui.api import visual_calibration
    from tests.test_hand_run import _hand_on_file
    visual = console.app.state.visual
    chain = visual.hand_chain
    _hand_on_file(console)
    monkeypatch.setattr(visual_calibration, "rig_dependencies", lambda: ("numpy",))
    monkeypatch.setattr(visual, "run_command", lambda check_of: SLEEPER)
    taken = threading.Event()

    def calibrate(ch):                              # done; meanwhile a rig chain start is being refused
        visual.rig_starting.acquire()
        taken.set()
        return {}
    monkeypatch.setitem(chain.steps, "calibrate", calibrate)
    try:
        assert console.post(f"{VC}/hand-chain/start").status_code == 200
        assert _wait_for(lambda: visual.hand_run.alive() or chain.status()["state"] != "running", timeout=30)
        status = chain.status()
        assert (status["state"], status["step"]) == ("running", "measure"), status
        assert visual.hand_run.alive()
    finally:
        chain.stop("stopped")
        if taken.wait(5):
            visual.rig_starting.release()
    assert _wait_for(lambda: chain.status()["ended"] is not None, timeout=30)


def test_shutdown_waits_for_the_rig_chain_s_step_under_way(monkeypatch):
    """The console shutting down stops the rig chain and waits for its thread: a step under way that
    cannot be cut (a save) completes before the console is gone, and none starts after it."""
    monkeypatch.setenv("ORCA_RIG_AUTODETECT", "0")
    done, entered = [], threading.Event()

    def saving(chain):
        entered.set()
        time.sleep(0.5)                            # writing its files: not stopped half-way
        done.append("cameras")
        return {}
    with _console() as c:
        visual = c.app.state.visual
        monkeypatch.setitem(visual.rig_chain.steps, "cameras", saving)
        monkeypatch.setitem(visual.rig_chain.steps, "light", lambda chain: done.append("light"))
        assert c.post(f"{RC}/start").status_code == 200
        assert entered.wait(10)
    assert done == ["cameras"] and not visual.rig_chain.alive()
    end = visual.rig_chain.status()
    assert (end["state"], end["stopped"]) == ("stopped", "the console shut down") and end["summary"]

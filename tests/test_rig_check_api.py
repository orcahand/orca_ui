"""The quick rig check behind the console: one still per camera (the camera preflight first when it
has not passed), the result kept in the rig's folder and shown by the page's status line; refused
while a sweep holds the plate, and when the check cannot run."""
import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from orca_ui.api.visual_calibration import EXPERIMENT, build_router

if not (EXPERIMENT / "visual_calibration" / "rig_check.py").is_file():
    pytest.skip(f"no rig check at {EXPERIMENT}", allow_module_level=True)

API = "/api/visual-calibration/rig-check"


class Cameras:
    """The rig's camera service: a preflight, then a still from each camera."""

    def __init__(self):
        self.ok, self.calls = False, []

    def preflight(self, detector=None, write=True):
        self.calls.append(("preflight", detector is not None))
        self.ok = True
        return {}

    def stills(self, after=None):
        self.calls.append(("stills", self.ok))
        return {c: np.zeros((4, 4, 3), np.uint8) for c in "ab"}


@pytest.fixture
def console(tmp_path, monkeypatch):
    cams = Cameras()
    app = FastAPI()
    router = build_router(tmp_path, mock=True, cameras=cams)
    app.include_router(router)
    c = TestClient(app)
    c.vc = router
    c.get(API)                                                       # puts the experiment on sys.path
    from visual_calibration import rig_check
    seen = []

    def check_frames(rig, frames, detector, now=None):
        seen.append(sorted(frames))
        return {"at": f"2026-11-26T10:0{len(seen)}:00", "target": "tower", "rotation_deg": 0.02,
                "translation_mm": 0.15, "reprojection_px": {"b": 0.6, "a": 0.7}, "thresholds": "off", "warnings": []}
    monkeypatch.setattr(rig_check, "check_frames", check_frames)
    monkeypatch.setattr(rig_check, "saved_cameras", lambda rig, calibration=None: (("a", "b"), {}, {}))
    return c, cams, seen


def test_the_check_takes_one_still_per_camera_and_the_status_line_shows_it(console):
    c, cams, seen = console
    s = c.get(API).json()
    assert s["last_check"] is None and s["calibrated_at"] is None and s["due"] is True     # never calibrated
    assert s["recalibrate_every_days"] == 3.5 and s["thresholds_on"] is False
    r = c.post(API)
    assert r.status_code == 200, r.text
    assert cams.calls == [("preflight", True), ("stills", True)] and seen == [["a", "b"]]   # the tower's height too
    assert r.json()["check"]["rotation_deg"] == 0.02 and r.json()["last_check"]["at"] == "2026-11-26T10:01:00"
    c.post(API)
    assert cams.calls[2:] == [("stills", True)]                                            # checked once
    assert c.get(API).json()["last_check"]["at"] == "2026-11-26T10:02:00"
    from visual_calibration import rig_check
    from visual_calibration.rig_config import RigConfig
    assert [x["at"] for x in rig_check.history(RigConfig.load())] == ["2026-11-26T10:01:00", "2026-11-26T10:02:00"]


def test_a_check_that_cannot_run_is_a_409_and_nothing_is_kept(console, monkeypatch):
    c, cams, seen = console
    from visual_calibration import rig_check

    def no_tower(rig, frames, detector, now=None):
        raise rig_check.RigCheckError("camera b sees 0 target corners (needs 12): the tower on the plate?")
    monkeypatch.setattr(rig_check, "check_frames", no_tower)
    r = c.post(API)
    assert r.status_code == 409 and "camera b sees 0 target corners" in r.json()["detail"]
    assert c.get(API).json()["last_check"] is None


def test_an_uncalibrated_rig_is_refused_before_the_cameras_open(console, monkeypatch):
    c, cams, seen = console
    from visual_calibration import rig_check

    def uncalibrated(rig, calibration=None):
        raise rig_check.RigCheckError("camera a is not calibrated: calibrate the rig (1a + 1b with both cameras) first")
    monkeypatch.setattr(rig_check, "saved_cameras", uncalibrated)
    r = c.post(API)
    assert r.status_code == 409 and "camera a is not calibrated" in r.json()["detail"] and cams.calls == []


def test_the_check_waits_while_a_sweep_holds_the_plate(console):
    c, cams, seen = console
    vc = "/api/visual-calibration"
    c.post(f"{vc}/turntable/connect", json={})
    c.post(f"{vc}/turntable/home")
    assert c.post(f"{vc}/turntable/move", json={"angle": 30, "hold": True}).status_code == 200
    r = c.post(API)
    assert r.status_code == 409 and "a sweep is holding the plate" in r.json()["detail"] and cams.calls == []


def test_a_released_plate_ends_its_hold_so_the_check_no_longer_waits(console):
    """E-STOP, a hand run's stop or end (release_turntable): the torque goes off and the hold's lease
    with it, so nothing waits out a hold that is gone."""
    c, cams, seen = console
    vc = "/api/visual-calibration"
    c.post(f"{vc}/turntable/connect", json={})
    c.post(f"{vc}/turntable/home")
    assert c.post(f"{vc}/turntable/move", json={"angle": 30, "hold": True}).json()["torque"]
    assert c.post(API).status_code == 409
    assert c.vc.release_turntable() and not c.get(f"{vc}/turntable").json()["torque"]
    assert c.post(API).status_code == 200


def test_no_plate_move_or_hand_run_while_the_check_takes_its_photos(console):
    c, cams, seen = console
    vc = "/api/visual-calibration"
    c.post(f"{vc}/turntable/connect", json={})
    c.post(f"{vc}/turntable/home")
    during = {}
    stills = cams.stills

    def stills_and_try(after=None):
        during["move"] = c.post(f"{vc}/turntable/move", json={"angle": 10})
        during["check"] = c.post(API)
        return stills(after)
    cams.stills = stills_and_try
    assert c.post(API).status_code == 200
    assert during["move"].status_code == 409 and "rig check is taking its photos" in during["move"].json()["detail"]
    assert during["check"].status_code == 409 and "rig check is taking its photos" in during["check"].json()["detail"]
    assert c.post(f"{vc}/turntable/move", json={"angle": 10}).status_code == 200          # free again after


def test_no_photos_when_the_check_could_not_be_kept(console, monkeypatch):
    c, cams, seen = console
    from visual_calibration.rig_config import RigConfig, RigConfigError

    def no_id(self, name):
        raise RigConfigError("the rig has no id: pin its board's usb_serial in turntable.yaml, or connect the rig")
    monkeypatch.setattr(RigConfig, "own_file", no_id)
    r = c.post(API)
    assert r.status_code == 409 and "no id" in r.json()["detail"] and cams.calls == []


def test_a_status_that_cannot_be_read_is_a_409(console, monkeypatch):
    c, cams, seen = console
    from visual_calibration import rig_check

    def broken(rig, now=None):
        raise ValueError("calibration.yaml: not a mapping")
    monkeypatch.setattr(rig_check, "status_line", broken)
    r = c.get(API)
    assert r.status_code == 409 and "not a mapping" in r.json()["detail"]

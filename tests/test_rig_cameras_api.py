"""The rig's cameras behind the console (a fake camera service, no cv2): nothing full-resolution
leaves the backend before the camera preflight passed; the preview and the live stream need none.
A rig dependency this Python lacks is said, never a bare 500."""
import sys
import time

import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from orca_ui.api.visual_calibration import EXPERIMENT, build_router

if not (EXPERIMENT / "visual_calibration" / "rig_cameras.py").is_file():
    pytest.skip(f"no rig camera service at {EXPERIMENT}", allow_module_level=True)


class FakeCameras:
    def __init__(self):
        self.checked, self.refuse = False, "camera b: dimming it (serial SB) darkened no stream"
        self.streams = {}

    def _error(self, msg):
        from visual_calibration.rig_cameras import CameraIdentityError
        return CameraIdentityError(msg)

    def status(self):
        return {"cameras": [{"name": "a", "index": 1}, {"name": "b", "index": 0}], "checked": self.checked}

    def preflight(self, detector=None, write=True):
        if self.refuse:
            raise self._error(self.refuse)
        self.checked = True
        return {"indices": {"a": 1, "b": 0}, "identified_by": "serial"}

    def lock_controls(self, write=True):
        return {c: {"set": {"gain": 0} if write else {}, "after": {"gain": 0}} for c in "ab"}

    names = ["a", "b", "c"]

    def frame(self, cam):
        from visual_calibration.rig_cameras import UnknownCamera
        if cam == "c":
            raise KeyError("uvc")                                               # a camera block without uvc:
        if cam not in "ab":
            raise UnknownCamera(cam)
        return np.zeros((9, 16, 3), np.uint8)

    def stream(self, cam, busy=None, detect=None):
        from visual_calibration.preview import PreviewStream
        self.frame(cam)                                                         # 404 / 409 as it opens
        if cam not in self.streams:
            self.busy = busy
            self.streams[cam] = PreviewStream(lambda since: ((since or 0) + 1, self.frame(cam)), busy=busy,
                                              detect=lambda img: {"detections": [{"tile": "tile_0_0"}]})
        return self.streams[cam]

    def still(self, cam, after=None):
        if not self.checked:
            raise self._error("the cameras are not checked: run the camera preflight")
        return self.frame(cam)

    def stills(self, after=None):
        return {c: self.still(c, after) for c in "ab"}


def test_stills_only_after_the_camera_preflight(tmp_path, monkeypatch):
    cams = FakeCameras()
    app = FastAPI()
    app.include_router(build_router(tmp_path, cameras=cams))
    c = TestClient(app)
    api = "/api/visual-calibration/cameras"
    assert [x["name"] for x in c.get(api).json()["cameras"]] == ["a", "b"]        # puts the experiment on sys.path
    from visual_calibration import rig_cameras
    monkeypatch.setattr(rig_cameras, "encode", lambda img, fmt="png", quality=95: b"\xff\xd8" + fmt.encode())
    assert c.get(f"{api}/a/still?format=jpg").status_code == 409                  # not checked yet
    r = c.post(f"{api}/preflight", json={"tiles": False})
    assert r.status_code == 409 and "darkened no stream" in r.text
    assert c.get(f"{api}/b/still").status_code == 409
    from visual_calibration import preview
    monkeypatch.setattr(preview, "jpeg", lambda img, quality: b"\xff\xd8" + bytes(img.shape[:2]))
    m = c.get(f"{api}/stream.mjpg?frames=2")                                    # the page's live view: MJPEG
    assert m.status_code == 200 and m.headers["content-type"] == "multipart/x-mixed-replace; boundary=frame"
    parts = {}
    for part in m.content.split(b"--frame\r\n")[1:]:                            # every camera in one response
        head, body = part.split(b"\r\n\r\n", 1)
        h = dict(x.split(b": ", 1) for x in head.split(b"\r\n"))
        assert int(h[b"Content-Length"]) == len(body) - 2
        parts[h[b"X-Camera"].decode()] = (h[b"Content-Type"], body[:-2])
    assert parts["a"] == parts["b"] == (b"image/jpeg", b"\xff\xd8\x09\x10") and not cams.busy()  # 16 x 9 frames
    assert parts["c"][0] == b"application/json" and "config.yaml" in parts["c"][1].decode()          # why c has none
    assert c.get(f"{api}/stream.mjpg?cameras=b,z").status_code == 404
    from orca_ui.api import visual_calibration as vc
    monkeypatch.setattr(vc, "STREAM_STALL_S", 0.3)
    only_c = c.get(f"{api}/stream.mjpg?cameras=c")                              # said in the stream, not refused,
    assert only_c.status_code == 200 and b"config.yaml" in only_c.content        # and ended once nothing comes
    tiles = c.get(f"{api}/tiles?cameras=b,c").json()                            # found on the backend, asked for
    for _ in range(50):
        if tiles["b"]["frame"] is not None:
            break
        time.sleep(0.05)
        tiles = c.get(f"{api}/tiles?cameras=b,c").json()
    assert tiles["b"]["size"] == [16, 9] and tiles["b"]["detections"] == [{"tile": "tile_0_0"}] and tiles["b"]["error"] is None
    assert tiles["c"]["frame"] is None and "config.yaml" in tiles["c"]["error"]
    for st in cams.streams.values():
        st.close()
    assert c.get(f"{api}/stills").status_code == 409

    cams.refuse = None
    assert c.post(f"{api}/preflight", json={"tiles": False}).json()["indices"] == {"a": 1, "b": 0}
    s = c.get(f"{api}/b/still?format=jpg&quality=95")
    assert s.status_code == 200 and s.content == b"\xff\xd8jpg" and s.headers["content-type"] == "image/jpeg"
    assert c.get(f"{api}/a/still").headers["content-type"] == "image/png"
    both = c.get(f"{api}/stills?format=jpg").json()
    assert both["format"] == "jpg" and set(both["cameras"]) == {"a", "b"}
    u = c.post("/api/visual-calibration/camera/uvc").json()                     # every camera's controls
    assert u["configured"] and set(u["cameras"]) == {"a", "b"} and u["set"] == {"gain": 0}


def test_a_missing_rig_dependency_is_a_503_naming_it_and_the_fix(tmp_path, monkeypatch):
    """Without OpenCV the page is told what is missing and how to get it (its module in the header
    the page shows it from once), whichever endpoint runs into it."""
    monkeypatch.setitem(sys.modules, "cv2", None)
    app = FastAPI()
    app.include_router(build_router(tmp_path, cameras=FakeCameras()))
    c = TestClient(app, raise_server_exceptions=False)
    for r in (c.get("/api/visual-calibration/rig"), c.get("/api/visual-calibration/twin/tiles/tile_r0_s0.png")):
        assert r.status_code == 503 and r.headers["x-orca-missing"] == "cv2", r.text
        assert "OpenCV" in r.json()["detail"] and "rig extra" in r.json()["detail"]


def test_only_a_missing_rig_dependency_is_a_503(tmp_path, monkeypatch):
    """A rig dependency missing (torch): 503. Anything else an import runs into (a name this
    orca_core lacks, a module that is not a rig dependency) stays a 500: never a wrong fix."""
    import types
    raised = {}

    def run(checks=None):
        raise raised["e"]
    monkeypatch.setitem(sys.modules, "visual_calibration.doctor", types.SimpleNamespace(run=run))
    app = FastAPI()
    app.include_router(build_router(tmp_path, cameras=FakeCameras()))
    c = TestClient(app, raise_server_exceptions=False)
    raised["e"] = ModuleNotFoundError("No module named 'torch'", name="torch")
    r = c.get("/api/visual-calibration/doctor")
    assert r.status_code == 503 and r.headers["x-orca-missing"] == "torch" and "rig extra" in r.json()["detail"]
    for e in (ImportError("cannot import name 'x' from 'orca_core.board_push'", name="orca_core.board_push"),
              ModuleNotFoundError("No module named 'visual_calibration.gone'", name="visual_calibration.gone")):
        raised["e"] = e
        r = c.get("/api/visual-calibration/doctor")
        assert r.status_code == 500 and "x-orca-missing" not in r.headers


def test_the_doctor_reports_each_check_and_degrades_without_one(tmp_path, monkeypatch):
    """GET /doctor (no --research-ui): the doctor's rows as the page reads them, run off the event
    loop; with an orca_core that has no visual_calibration/doctor.py, a 404 saying so."""
    import asyncio
    import types
    seen = {}

    def run(checks=None):
        if checks and "nope" in checks:
            raise ValueError("no check nope; the checks: opencv, cameras, uvcc")
        try:
            asyncio.get_running_loop()
            seen["in_loop"] = True
        except RuntimeError:
            seen["in_loop"] = False
        seen["checks"] = checks
        return [{"name": "opencv", "status": "ok", "detail": "4.13"},
                {"name": "cameras", "status": "error", "detail": "1 of 2 UVC cameras", "fix": "plug in camera B"},
                {"name": "uvcc", "status": "odd", "detail": "npx missing"}]
    monkeypatch.setitem(sys.modules, "visual_calibration.doctor", types.SimpleNamespace(run=run))
    app = FastAPI()
    app.include_router(build_router(tmp_path, cameras=FakeCameras()))
    c = TestClient(app)
    r = c.get("/api/visual-calibration/doctor?checks=cameras&checks=opencv").json()
    assert seen == {"in_loop": False, "checks": ["cameras", "opencv"]} and r["ok"] is False
    assert r["checks"][1] == {"name": "cameras", "status": "error", "detail": "1 of 2 UVC cameras",
                              "fix": "plug in camera B"}
    assert r["checks"][0]["fix"] is None and r["checks"][2]["status"] == "warn"
    r = c.get("/api/visual-calibration/doctor?checks=nope")
    assert r.status_code == 400 and "no check nope" in r.json()["detail"]
    monkeypatch.setitem(sys.modules, "visual_calibration.doctor", None)
    r = c.get("/api/visual-calibration/doctor")
    assert r.status_code == 404 and "doctor not available" in r.json()["detail"]


SERVE = """
import contextlib, sys
import numpy as np
from fastapi import FastAPI
sys.path.insert(0, sys.argv[2])
from orca_ui.api.visual_calibration import build_router
from orca_ui.cli import console_server, serve
from visual_calibration import preview
from visual_calibration.preview import PreviewStream
preview.jpeg = lambda img, quality: b"\\xff\\xd8" + bytes(8)

class Cameras:                                   # one camera, a new frame every call
    names = ["a"]

    def __init__(self):
        self.s, self.n = None, 0
    def stream(self, cam, busy=None, detect=None):
        def source(since):
            self.n += 1
            return self.n, np.zeros((9, 16, 3), np.uint8)
        self.s = self.s or PreviewStream(source)
        return self.s
    def close(self):
        print("TEARDOWN cameras closed", flush=True)

@contextlib.asynccontextmanager
async def lifespan(app):
    if sys.argv[3:] == ["fail"]:
        raise RuntimeError("the startup failed")
    yield
    app.state.visual.close_cameras()             # as the console's lifespan does, last

app = FastAPI(lifespan=lifespan)
app.state.visual = build_router(cameras=Cameras())
app.include_router(app.state.visual)
serve(console_server(app, "127.0.0.1", int(sys.argv[1])))
"""


def serve_script(tmp_path, *args):
    import os
    import socket
    import subprocess
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    script = tmp_path / "serve.py"
    script.write_text(SERVE)
    proc = subprocess.Popen([sys.executable, str(script), str(port), str(EXPERIMENT), *args], stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True, env={**os.environ, "ORCA_RIG_AUTODETECT": "0"})
    return proc, port


def test_a_failed_startup_exits_with_3(tmp_path):
    """As uvicorn.run does: a console whose startup failed says so in its exit code."""
    proc, _ = serve_script(tmp_path, "fail")
    out, _ = proc.communicate(timeout=20)
    assert proc.returncode == 3 and "the startup failed" in out


def test_one_ctrl_c_ends_the_live_streams_and_runs_the_teardown(tmp_path):
    """A page streaming a camera must not keep the console from shutting down: one SIGINT ends the
    stream and the app's teardown runs (it stops the hand run, drops the plate's torque, closes the
    cameras). Before, uvicorn waited on the stream and a second Ctrl-C skipped the teardown."""
    import http.client
    import signal
    proc, port = serve_script(tmp_path)
    try:
        for _ in range(100):
            try:
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                conn.request("GET", "/api/visual-calibration/cameras/stream.mjpg")
                r = conn.getresponse()
                break
            except OSError:
                time.sleep(0.1)
        assert r.status == 200 and r.read(9) == b"--frame\r\n"                    # streaming
        t = time.monotonic()
        proc.send_signal(signal.SIGINT)
        out, _ = proc.communicate(timeout=10)
        assert proc.returncode == 0 and time.monotonic() - t < 2.5, out          # well before the grace ends
        assert "TEARDOWN cameras closed" in out and "Application shutdown complete" in out
        assert "Traceback" not in out                                            # a quiet Ctrl-C, as uvicorn.run
    finally:
        if proc.poll() is None:
            proc.kill()

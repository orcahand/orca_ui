"""Visual calibration: the turntable motor, sessions of photos of the turning
rig, tile detection, and the solves (1a camera, 1b rotation).

The code is orca_core's self-contained experiment
``experiments/visual_calibration/`` (its README), not the orca_core package: its
packages (visual_calibration, hand_study) ship top-level in orca_core's wheel, so an installed
orca_core brings them; $ORCA_VISUAL_CALIBRATION puts a checkout's folder first on sys.path
instead, and without either ``../orca_core/experiments/visual_calibration`` is used (experiment_dir).

The backend owns the rig's cameras (visual_calibration.rig_cameras: every enabled
camera opened once, told apart by serial, its controls locked): a sweep's photos are
its own stills from every camera (``/sessions/{id}/capture``), the page only shows each
camera's live preview (``/cameras/stream.mjpg``, every camera in one response; visual_calibration.preview:
encoded once per frame for every viewer, slower while the rig works) and the tiles found in it
(``/cameras/tiles``), and the hand run takes its stills from ``/cameras/stills``.
Nothing is captured before ``/cameras/preflight`` passed. The assemblers'
"Measure joint ranges" starts that run for the connected hand as a child process
(``/hand-run``, orca_ui.hand.hand_run; with ``check`` the short camera check after it);
``/board-write`` says whether this computer can then write the hand's board (the ``board_write``
operation) and what the board held when last read. ``/hand-chain`` is the assemblers' one button:
calibrate, measure, write, check in order, each the step above (orca_ui.hand.hand_chain), and what
came of it for the pop-up at its end. ``/rig-chain`` is the rig's one button (Calibrate the rig, the
tower on the plate): the cameras identified and their focus tuned (the exposure is the rig config's, fixed), the light checked
(every tile seen by both cameras), 1a and 1b swept and solved, then saved through the save gate
(visual_calibration.save_gate, also on the page's own Save to rig); the tuned controls go into the
rig's rig.yaml with the save. ``/doctor`` runs orca_core's rig doctor
(visual_calibration.doctor: what this computer has for the rig). ``/rig-check`` is the quick rig
check (visual_calibration.rig_check: the tower in one still per camera against the rig calibration,
kept in the rig's folder) and the page's status line (the calibration's age, the last check).
Sessions live in the rig's folder, ``<ORCA_HOME>/rigs/<rig id>/sessions/<id>/``,
beside its calibrations (visual_calibration.session, visual_calibration.rig_home); the rig id
comes from the board the watcher found, else from the USB serial turntable.yaml pins. The
plate is turned by the rig's Dynamixel (visual_calibration.turntable; the mock one under
--mock); the page drives the sweep: move, then ask for the photos.
CPU-bound handlers are plain ``def`` so FastAPI runs them off the event loop. An endpoint that
needs a rig dependency this Python lacks (OpenCV, torch, ...) answers 503 naming it and the fix,
with the missing module in the ``X-Orca-Missing`` header (RigRoute).
"""
from __future__ import annotations

import asyncio
import importlib.util
import json
import logging
import os
import sys
import threading
import time
from functools import lru_cache
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, Field, StrictBool, StrictInt

from orca_ui import research


class NewSession(BaseModel):
    step: Literal["camera", "rotation", "hand"] = "camera"
    hand_turned: bool = False                      # True: the plate was turned by hand to the stops


class Operator(BaseModel):
    # The operator asked for it on the page (a manual move, home, park, connect or calibrate, a start):
    # GET /turntable's estop_count as the page saw it at the click. It clears an E-STOP's latch on the
    # plate unless an E-STOP came after the click (409). Never sent by a run, a chain or night.py.
    operator: StrictInt | None = None


class Connect(Operator):
    port: str | None = None
    motor_id: int | None = None
    torque: bool = False                           # False: read the angle only, the plate stays free


class Move(Operator):
    angle: float
    # True: the torque stays on at the angle, for HOLD_LEASE_S (a sweep's stop, a hand run's photo);
    # False: off when it stops; None (not sent): turntable.yaml's motor.hold_after_move decides.
    hold: bool | None = None
    # A hand run's own plate speed and wait after the move (its config.yaml hand_study); None (not
    # sent): turntable.yaml's motor.speed_deg_s and the rig sweep's stops.settle_s.
    # Strict: a number only (true or "30" are refused, not read as 1 or 30).
    speed_deg_s: float | None = Field(None, gt=0, le=45.0, strict=True)
    settle_s: float | None = Field(None, ge=0, le=10.0, strict=True)
    # False: this move may end turning down (a hand run's steps on the way to a stop); True (the
    # default): it ends turning up, by way of a point below the target (Turntable._move: backlash).
    approach_up: StrictBool = True


class Home(Operator):
    hold: bool = False


class Preflight(BaseModel):
    tiles: bool = True                             # the tower is on the plate: each camera's height from its tiles too
    write: bool = True                             # False: check the controls, never set them


class MeasureStart(Operator):
    dry: bool = False                              # build the hand run and list its steps; nothing moves
    limit: int | None = None                       # poses per block: a short trial
    check: bool = False                            # the camera check of the hand's newest successful measurement


class StudyMapSwitch(BaseModel):
    enabled: bool | None = None
    mode: str | None = None                        # "off" or a map of the connected hand


class LutCommand(BaseModel):
    angles: dict[str, float]                       # the true joint angles wanted (deg)
    use_lut: bool = True                           # False: send them as they are (orca_core's linear map)


logger = logging.getLogger(__name__)
RESEARCH = [Depends(research.require)]     # the study's research extras: 404 without --research-ui
HOLD_LEASE_S = 20.0    # a held plate (a sweep between stops) drops the torque this long after its last move
OFF_RETRIES, OFF_BACKOFF_S = 3, 5.0   # a torque-off not taken: retried every second this often, then every 5 s
OFF_WAIT_S = 5.0       # a torque-off waits this long for the turntable's lock to write it again under it
BUSY_WAIT_S = 0.5      # a move waits this long for the turntable's lock (a poll's read) before "busy"
RIG_POLL_S = 3.0       # the rig watcher's period (lists ports; probes a new board once)
RIG_PAUSE_S = 8.0      # after an explicit release the watcher leaves the board alone this long
RIG_LINK_ERRORS = 2    # reads failing (or unanswered) on this many watcher ticks in a row: the link is dead
STREAM_STALL_S = 5.0   # a camera stream with no frame from any camera this long ends (the page asks again)
STREAM_ERROR_S = 2.0   # a camera's error is said again this often in its stream
RETRY_S = 1.5          # a camera whose stream could not be made is tried again this often
LIGHT_STRIDE = 2       # the light step's stills: every other stop (30° apart; a camera sees a tile over 30-90°)
RIG_STEPS = ("cameras", "light", "camera_sweep", "rotation_sweep", "save")
RIG_LABELS = {"cameras": "Check and tune the cameras", "light": "Check the light",
              "camera_sweep": "Calibrate the camera (1a)", "rotation_sweep": "Calibrate the rotation (1b)",
              "save": "Save to rig"}
RIG_CHAIN_RUNNING = "the rig calibration is running (Calibrate the rig)"
ESTOP_AFTER_CLICK = "E-STOP was pressed after this click: the plate stays still, click again to go on"
ESTOP_ACTIVE = ("E-STOP is active: the plate stays still until a start or a manual move on the page "
                "(Rig & hands, the dashboard's rig panel) clears it")


def experiment_dir() -> Path:
    """The folder that holds the rig code's packages (visual_calibration, hand_study): $ORCA_VISUAL_CALIBRATION
    (a checkout's experiments/visual_calibration), else the one of the orca_core checkout imported (`./dev local`,
    an editable orca_core: the rig code of the orca_core in use, never a release's beside it), else where the
    installed orca_core put them (its wheel: site-packages), else an orca_core checkout beside this one."""
    env = os.environ.get("ORCA_VISUAL_CALIBRATION")
    if env:
        return Path(env)

    def package_dir(name: str) -> Path | None:
        try:
            spec = importlib.util.find_spec(name)                     # finds, imports nothing
        except (ImportError, ValueError):
            return None
        if spec is None or not spec.origin or Path(spec.origin).name != "__init__.py":
            return None
        return Path(spec.origin).parent                               # unresolved: as it is on sys.path

    core = package_dir("orca_core")
    if core is not None and (core.parent / "experiments" / "visual_calibration" / "visual_calibration").is_dir():
        return core.parent / "experiments" / "visual_calibration"
    installed = package_dir("visual_calibration")
    if installed is not None:
        return installed.parent
    return Path(__file__).resolve().parents[3] / "orca_core" / "experiments" / "visual_calibration"


EXPERIMENT = experiment_dir()


def _experiment_on_path() -> None:
    if str(EXPERIMENT) not in sys.path:
        sys.path.insert(0, str(EXPERIMENT))


RIG_EXTRA_FIX = ("install the rig extra on Python 3.11+ (tested on 3.12): `uv run --extra rig orca-ui` in an orca_ui "
                 "checkout, or `uv pip install 'orca-ui[rig]'`")
MISSING_HEADER = "X-Orca-Missing"
PACKAGES = {"cv2": "OpenCV (opencv-contrib-python)", "serial": "pyserial", "yaml": "PyYAML"}
# Every module the rig and a hand run import, when orca_core's doctor (its RUN_IMPORTS) is not there.
RUN_IMPORTS = ("cv2", "torch", "torchvision", "transformers", "timm", "kornia", "einops", "huggingface_hub",
               "numpy", "yaml", "serial", "dynamixel_sdk", "websockets.sync.client")


def rig_dependencies() -> tuple[str, ...]:
    """The top-level modules the rig and a hand run import (visual_calibration.doctor.RUN_IMPORTS)."""
    _experiment_on_path()
    try:
        from visual_calibration.doctor import RUN_IMPORTS as imports
    except ImportError:
        imports = RUN_IMPORTS
    return tuple(dict.fromkeys(m.split(".")[0] for m in imports))


def missing_module(e: BaseException | None) -> str | None:
    """The module a ModuleNotFoundError, or the one an ImportError was raised from, could not find."""
    while isinstance(e, ImportError):
        if isinstance(e, ModuleNotFoundError) and e.name:
            return e.name
        e = e.__cause__
    return None


def require_run_dependencies() -> None:
    """503 naming the run's dependencies this Python lacks (said before anything is opened or moved)."""
    missing = [m for m in rig_dependencies() if importlib.util.find_spec(m) is None]
    if missing:
        raise HTTPException(503, f"the run needs {', '.join(PACKAGES.get(m, m) for m in missing)}, missing "
                                 f"from this Python ({sys.executable}): {RIG_EXTRA_FIX}",
                            headers={MISSING_HEADER: missing[0]})


def missing_dependency(module: str) -> HTTPException:
    """503 saying which rig dependency this Python lacks and how to get it."""
    return HTTPException(503, f"this Python ({sys.executable}) has no {PACKAGES.get(module, module)}: {RIG_EXTRA_FIX}",
                         headers={MISSING_HEADER: module})


class RigRoute(APIRoute):
    """An endpoint that runs into a rig dependency this Python lacks answers 503 saying so; any
    other import error (a name an orca_core lacks, our own modules) stays an error. A RigConfigError
    no endpoint caught (the rig's files: no id yet, a broken rig.yaml) is a 409 with its reason."""

    def get_route_handler(self):
        handler = super().get_route_handler()

        async def route(request: Request) -> Response:
            try:
                return await handler(request)
            except ImportError as e:
                top = (missing_module(e) or "").split(".")[0]
                if not top or top not in rig_dependencies():
                    logger.error("visual calibration %s: %s", request.url.path, e, exc_info=True)
                    raise
                logger.warning("visual calibration %s: %s", request.url.path, e, exc_info=True)
                raise missing_dependency(top) from e
            except ValueError as e:                      # RigConfigError is one; loaded once it was raised
                config = sys.modules.get("visual_calibration.rig_config")
                if config is None or not isinstance(e, config.RigConfigError):
                    raise
                raise HTTPException(409, str(e)) from e
        return route


_rig_yaml_cache: dict = {}


def rig_yaml() -> list[dict]:
    """The rig boards' pins (cached 30 s), each a section with `board.usb_serial` as
    rig_detect.rig_serials reads them: the rig's turntable.yaml section, its motor calibration, and
    the board each rig folder's rig.yaml records (rig_home.board_serials: a rig-ID board's own, there
    before its first motor calibration). When the rig config does not load, its last pins stay, so a
    known rig board is never taken for a hand because of it."""
    now = time.monotonic()
    if now - _rig_yaml_cache.get("t", -1e9) > 30.0:
        _experiment_on_path()
        from orca_core.utils.utils import read_yaml
        from visual_calibration.rig_config import RigConfig
        try:
            r = RigConfig.load()
            # No rig folder yet (a fresh install, no rig id): no motor calibration of its own to read.
            pinned = [r.raw["turntable"], (read_yaml(r.turntable_calibration_path) or {}) if r.home else {}]
        except ImportError:                                            # no rig code: boards._rig_yaml's []
            raise
        except Exception as e:
            pinned = _rig_yaml_cache.get("pinned", [])
            if _rig_yaml_cache.get("error") != str(e):
                logger.warning("the rig config does not load (%s): the rig boards' last known pins stay", e)
            _rig_yaml_cache["error"] = str(e)
        else:
            _rig_yaml_cache["error"] = None
        folders = [{"board": {"usb_serial": s}} for s in sorted(_rig_folder_serials())]
        _rig_yaml_cache.update(t=now, pinned=pinned, v=[*pinned, *folders])
    return _rig_yaml_cache["v"]


def _rig_folder_serials() -> set[str]:
    """Every rig board's USB serial the rig folders' rig.yaml files record (one that does not read is
    left out here; rig_home says why when the rig is looked up by it)."""
    from orca_core.utils.utils import read_yaml
    from visual_calibration import rig_home
    out: set[str] = set()
    if not hasattr(rig_home, "board_serials"):                       # an experiment before rig IDs
        return out
    for path in sorted(rig_home.rigs_root().glob(f"*/{rig_home.RIG_FILE}")):
        try:
            doc = read_yaml(path) or {}
        except Exception:
            continue
        if isinstance(doc, dict):
            out |= rig_home.board_serials(doc)
    return out


def forget_rig_pins() -> None:
    """Read the rig boards' pins again on the next rig_yaml() (a rig folder just recorded its board)."""
    _rig_yaml_cache["t"] = -1e9


def _plain(x):
    import numpy as np
    if isinstance(x, dict):
        return {str(k): _plain(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [_plain(v) for v in x]
    return x.item() if isinstance(x, np.generic) else x


def _detections(dets) -> list[dict]:
    return [{"tile": d.tile, "ids": d.ids.tolist(), "uv": d.uv.round(2).tolist(), "markers": d.markers} for d in dets]


def _orientation(obj, dets) -> dict | None:
    """Which clockwise display turn puts the tower up (visual_calibration.detect.display_rotation)."""
    from visual_calibration.detect import display_rotation
    return display_rotation(obj, dets)


class SaveBlocked(Exception):
    """The save gate blocked the save (`gate`: what it found): nothing was saved."""

    def __init__(self, gate: dict):
        super().__init__("; ".join(gate["blocks"]))
        self.gate = gate


def stopped_as(why: str | None) -> str:
    """"Stopped", and why when it says more than that (e-stop, torque off, the console shut down)."""
    return "Stopped" if why in (None, "stopped") else f"Stopped ({why})"


def _read_text(path: str | None) -> str | None:
    try:
        return Path(path).read_text() if path else None
    except FileNotFoundError:
        return None


def _put_back(path: str, text: str | None) -> bool:
    """`path` as it was (`text`; None: it did not exist), replaced at once. False if it could not be."""
    try:
        if text is None:
            Path(path).unlink(missing_ok=True)
        else:
            tmp = Path(f"{path}.restore")
            tmp.write_text(text)
            os.replace(tmp, path)
        return True
    except OSError:
        logger.exception("could not put %s back", path)
        return False


class StudyNote(BaseModel):
    text: str
    who: str = "agent"


def build_router(base: Path | None = None, mock: bool = False, cameras=None) -> APIRouter:
    """`base`: the sessions folder (tests); by default the rig's own. `cameras`: the rig's
    camera service (default: a RigCameras of the rig config, made on first use)."""
    router = APIRouter(prefix="/api/visual-calibration", tags=["visual-calibration"], route_class=RigRoute)
    lock = threading.Lock()                        # one solve / photo write at a time
    table: dict = {}                               # "t": the open Turntable, "hold_until": the hold's lease
    measure: dict = {"run": None}                  # the hand run (Measure joint ranges), once a hand service is attached
    # The rig's one button (Calibrate the rig); `starting`: a start of it past its refusal, until it runs.
    rig_run: dict = {"chain": None, "starting": False}
    rig_starting = threading.Lock()                # the starts of the two one buttons, one at a time
    router.rig_starting = rig_starting             # tests: a start holding it

    def chain_user(chain, running: str, stopping: str) -> str | None:
        if chain is None or not chain.alive():
            return None
        return stopping if chain.stopped() else running

    def rig_chain_user() -> str | None:
        if rig_run["starting"]:                    # read before alive(): set before the chain runs, cleared after
            return "the rig calibration is starting (Calibrate the rig)"
        return chain_user(rig_run["chain"], RIG_CHAIN_RUNNING, "the rig calibration is stopping")

    def hand_run_user() -> str | None:
        run = measure["run"]
        return "a hand run is measuring on the rig (Measure joint ranges)" if run is not None and run.alive() else None

    RIG_USERS = {
        "rig_chain": rig_chain_user,
        "hand_chain": lambda: chain_user(measure.get("chain"), "the hand's one button is running on the rig",
                                         "the hand's one button is stopping"),
        "hand_run": hand_run_user,
        "checking": lambda: "the rig check is taking its photos" if table.get("checking") else None,
        "moving": lambda: "the plate is turning" if table.get("moving") else None,
        "sweep": lambda: (f"a sweep is holding the plate (up to {HOLD_LEASE_S:.0f} s after its last move)"
                          if time.monotonic() < table.get("hold_until", 0.0) else None),
        "lock": lambda: "the rig is busy (a photo stored, a solve or a rig check)" if lock.locked() else None,
    }
    RUNS = ("rig_chain", "hand_chain", "hand_run")  # what runs on the rig for minutes: a chain or a hand run
    RUN_GUARD = ("rig_chain", "checking", "lock")   # what keeps a hand run from starting (it moves the plate itself)

    def rig_user(*users: str) -> str | None:
        """Who uses the rig right now, the first of `users` (every one of RIG_USERS by default) that
        does: the rig's one button (running, or a start of it past its checks), the hand's one button,
        a hand run (running or being started), a rig check at its photos, the plate turning, a sweep
        holding it, a photo stored, a solve or a rig check (the rig lock). None: nobody."""
        for who in users or RIG_USERS:
            if why := RIG_USERS[who]():
                return why
        return None

    def said(why: str | None, then: str) -> str | None:
        """rig_user's `why` and what to do about it: a chain stopping is a few seconds' wait."""
        return None if why is None else f"{why}: {'wait a few seconds' if why.endswith('stopping') else then}"

    def idle_rig() -> None:
        """The rig steps the hand run never takes wait while it runs (its photos, its plate), and
        every manual rig step while either one button runs."""
        if why := said(rig_user(*RUNS), "this waits until it ends or is stopped"):
            raise HTTPException(409, why)

    def rig_chain_idle() -> None:
        if why := said(rig_user("rig_chain"), "this waits until it ends or is stopped"):
            raise HTTPException(409, why)

    IDLE_RIG = [Depends(idle_rig)]
    RIG_CHAIN_IDLE = [Depends(rig_chain_idle)]

    # E-STOP's latch on the plate: `n` E-STOPs so far, `cleared` the count an operator's action on the
    # page last cleared. Latched, no move, home or park turns the torque on unless the operator asks.
    estop = {"n": 0, "cleared": 0}
    estop_lock = threading.Lock()

    def estopped() -> bool:
        return estop["n"] > estop["cleared"]

    def latch_estop() -> None:
        """E-STOP, before anything is released: a plate move in flight (its request not yet at the
        turntable's lock, or a run started from a terminal still posting held moves) is refused, and
        one already turning ends within a tick."""
        with estop_lock:
            estop["n"] += 1

    def clear_estop(seen: int) -> None:
        """An operator's action on the page (a start, a manual move): clears the E-STOPs up to `seen`,
        the count read before its checks (one landing since stays latched)."""
        with estop_lock:
            estop["cleared"] = max(estop["cleared"], min(seen, estop["n"]))

    def operator_seen(operator: int | None) -> int:
        """The E-STOP count an operator's start goes by: the page's at the click (409 when an E-STOP
        came after it), else this request's arrival."""
        if operator is None:
            return estop["n"]
        if estop["n"] > operator:
            raise HTTPException(409, ESTOP_AFTER_CLICK)
        return operator

    def plate_estop_guard(operator: int | None) -> None:
        """A move, home, park, connect with torque or calibrate: the operator's (`operator`, the count
        the page saw at the click) clears the latch unless an E-STOP came after the click; anyone
        else's is refused while it is latched."""
        if operator is not None:
            with estop_lock:
                if estop["n"] > operator:
                    raise HTTPException(409, ESTOP_AFTER_CLICK)
                estop["cleared"] = max(estop["cleared"], min(operator, estop["n"]))   # a count from before a restart
        elif estopped():
            raise HTTPException(409, ESTOP_ACTIVE)

    router.latch_estop = latch_estop

    def drop_hold() -> None:
        """The hold's lease ends now; a held move still running does not take it again at its end."""
        table["hold_until"] = 0.0
        table["drops"] = table.get("drops", 0) + 1

    def release_turntable(close: bool = False) -> bool:
        """Torque off (E-STOP, shutdown, a dropped hold, a hand run's stop or end); close: also let go
        of the board. It ends any hold's lease: nothing holds the plate any more, whoever held it."""
        drop_hold()
        t = table.get("t")
        if t is None:
            return False
        try:
            if close:
                table.pop("t", None)
                t.close()
            else:
                t.release()
        except Exception:
            return False
        return True

    def watchdog() -> None:
        """The torque is on only while the plate turns, or while a sweep holds it between stops and
        keeps moving: a page that stops sending (closed, crashed, offline) drops it. A torque-off the
        motor did not take leaves the turntable's torque flag on: tried again here every second, and
        after OFF_RETRIES failed tries every OFF_BACKOFF_S (a dead link: each try holds the turntable's
        lock for the write's retries, ~0.75 s, so nothing else could use the bus)."""
        failed, next_try = 0, 0.0
        while True:
            time.sleep(1.0)
            t = table.get("t")
            if t is None or not t.torque or t.lock.locked():
                if t is None or not t.torque:
                    failed, next_try = 0, 0.0
                continue
            now = time.monotonic()
            if now > table.get("hold_until", 0.0) and now >= next_try and t.lock.acquire(blocking=False):
                try:
                    if t.torque:
                        t.release()
                        failed = failed + 1 if t.torque else 0
                        next_try = now + OFF_BACKOFF_S if failed >= OFF_RETRIES else 0.0
                finally:
                    t.lock.release()

    router.release_turntable = release_turntable

    # The rig on the dashboard (docs/rig-dashboard.md): found by the watcher, never the hand's board.
    hand = {"ports": lambda: set(), "blocker": lambda: None, "service": None}
    presence: dict = {"present": False, "connected": False, "port": None, "usb_serial": None, "reason": "",
                      "model": None, "identity_claim": None, "warnings": [], "autodetect": False,
                      "lost": None, "found_again": None,       # lost: {port, at, why}; found_again: + where
                      "conflict": None}                        # why the rig folders forbid connecting it (note_rig)
    probed: set = set()                            # (device, usb serial) whose identity was asked: once per plug-in
    connect_lock = threading.Lock()

    def attach_hand(ports, blocker) -> None:
        """ports(): every device path of the hand; blocker(): why the plate may not turn now."""
        hand["ports"], hand["blocker"] = ports, blocker

    def plate_motion_guard() -> str | None:
        t = table.get("t")
        return "the rig's plate is turning: the hand waits until it stops" if t is not None and table.get("moving") else None

    router.attach_hand = attach_hand
    router.plate_motion_guard = plate_motion_guard

    def find_rig() -> dict | None:
        """The rig's board: a known USB serial first, else a free non-hand board whose identity
        carries the rig flag (each board asked once per plug-in). Its motors are never scanned."""
        import serial.tools.list_ports
        from orca_core.constants import KNOWN_VIDS
        from orca_core.hardware.sensing.serial_discovery import port_in_use, probe_orca_info
        from orca_ui.hand.rig_detect import classify, hand_ports, rig_serials
        known = rig_serials(*rig_yaml())
        mine = hand_ports(hand["ports"](), None)
        ports = [p for p in sorted(serial.tools.list_ports.comports(), key=lambda p: p.device) if p.device not in mine]
        rig = [p for p in ports if p.serial_number in known]
        if rig:
            # Both CDCs of the board share the serial: the motor one is the port (else the turntable picks).
            infos = {p.device: None if port_in_use(p.device) else probe_orca_info(p.device) for p in rig}
            motor_cdc = [d for d, i in infos.items() if i is not None and i.role == "motor"]
            info = next((i for i in infos.values() if i is not None), None)
            v = classify(rig[0].serial_number, info, serials=known)
            return {"port": motor_cdc[0] if len(motor_cdc) == 1 else (rig[0].device if len(rig) == 1 else None),
                    "usb_serial": rig[0].serial_number, "reason": v.reason,
                    "identity_claim": getattr(info, "serial", None), "warnings": v.warnings}
        mine_serials = {p.serial_number for p in serial.tools.list_ports.comports() if p.device in mine}
        for p in ports:
            key = (p.device, p.serial_number)
            if key in probed or p.serial_number in mine_serials or p.vid not in KNOWN_VIDS["oh_board"] \
                    or port_in_use(p.device):
                continue
            probed.add(key)
            info = probe_orca_info(p.device)
            if info is None or info.role != "motor":
                continue
            v = classify(p.serial_number, info, serials=known)
            if v.rig:
                return {"port": p.device, "usb_serial": p.serial_number, "reason": v.reason,
                        "identity_claim": getattr(info, "serial", None), "warnings": v.warnings}
        return None

    def connect_rig(found: dict | None) -> None:
        """Open the rig read-only (torque off): the plate angle for the dashboard."""
        from orca_ui.hand.rig_detect import check_model
        _experiment_on_path()
        from visual_calibration.rig_config import RigConfigError
        from visual_calibration.turntable import Turntable, TurntableError
        with connect_lock:
            if "t" not in table:
                if found and (why := note_rig(found.get("usb_serial"), found.get("identity_claim"))):
                    presence.update(present=True, connected=False, port=None, reason="rig folders conflict",
                                    usb_serial=found.get("usb_serial"), identity_claim=found.get("identity_claim"),
                                    warnings=[f"not connected: {why}"])
                    return
                r = rig_config()
                try:
                    table["t"] = Turntable.open(r.raw["turntable"], mock=mock, port=(found or {}).get("port"),
                                                torque=False, **turntable_files(r))
                except (TurntableError, OSError, RigConfigError) as e:
                    presence.update(present=found is not None, connected=False, warnings=[f"turntable: {e}"])
                    return
            t = table["t"]
            model = getattr(t.bus, "model", None) if t.bus else ("mock" if mock else None)
            configured = (rig_config().raw["turntable"].get("motor") or {}).get("model")
            port = getattr(t.client, "port_name", None)
            reason = (found or {}).get("reason") or ("mock turntable" if mock else "connected")
            lost = presence.get("lost")
            if lost:                                   # it went away: found again, said
                presence["found_again"] = {**lost, "port": port, "lost_port": lost["port"],
                                           "at": time.strftime("%H:%M:%S")}
                reason += f"; found again on {port} (lost from {lost['port']} at {lost['at']})"
                logger.warning("the rig board is back on %s (lost from %s at %s)", port, lost["port"], lost["at"])
            presence.update(present=True, connected=True, port=port,
                            usb_serial=getattr(t.bus, "usb_serial", None), model=model, reason=reason, lost=None,
                            identity_claim=(found or {}).get("identity_claim"),
                            warnings=[*(found or {}).get("warnings", []), *([] if mock else check_model(model, configured))])

    def rig_link_lost(t) -> str | None:
        """Why the open rig board is gone, None while it is there: its port no longer listed, another
        device on it, or reads failing RIG_LINK_ERRORS ticks in a row (a dead link: re-plugged into the
        same port, the old one never answers again; a read that raises, or one the motor client marks
        not fresh). The board is then found by its USB serial; a motor without power is said by the
        connect that follows."""
        import serial.tools.list_ports
        from orca_core.hardware.sensing.serial_discovery import canonical_port
        port, serial_no = getattr(t.client, "port_name", None), getattr(t.bus, "usb_serial", None)
        listed = {canonical_port(p.device): p.serial_number for p in serial.tools.list_ports.comports()}
        port = canonical_port(port)
        by = f"its USB serial {serial_no[:12]}…" if serial_no else "its USB serial"
        if port not in listed:
            return f"the rig board left {port} (unplugged?): looking for it by {by}"
        if serial_no and listed[port] != serial_no:
            return f"{port} is another device now: looking for the rig board by {by}"
        try:
            t.client.read_position_velocity_current()      # the bus lock keeps it off a move
            e = None if getattr(t.client, "last_read_ok", True) else "no answer: the old values kept"
        except Exception as x:                             # a dead file descriptor
            e = x
        if e is not None:
            table["link_errors"] = table.get("link_errors", 0) + 1
            if table["link_errors"] >= RIG_LINK_ERRORS:
                return f"the rig board on {port} stopped answering ({e}): reconnecting by {by}"
            return None
        table["link_errors"] = 0
        return None

    def rig_tick() -> None:
        if "t" in table:
            t = table["t"]
            port = getattr(t.client, "port_name", None)
            why = None if mock or not port or t.lock.locked() else rig_link_lost(t)
            if why:
                release_turntable(close=True)          # gone: let go, find it again by its serial
                table["link_errors"] = 0
                probed.discard((port, getattr(t.bus, "usb_serial", None)))   # one found by its identity: asked again
                logger.warning("%s", why)
                presence.update(present=False, connected=False, port=None, warnings=[why], found_again=None,
                                lost={"port": port, "at": time.strftime("%H:%M:%S"), "why": why})
                return
            presence.update(present=True, connected=True)
            return
        if time.monotonic() < table.get("rig_pause_until", 0.0):
            return
        presence.update(connected=False, port=None)
        if mock:
            connect_rig(None)
            return
        found = find_rig()
        presence.update(present=found is not None)
        if found is not None:
            connect_rig(found)

    def rig_watcher() -> None:
        while not table.get("stop_watcher"):
            try:
                rig_tick()
            except Exception as e:                 # never dies: a flaky port must not end the watch
                presence["warnings"] = [f"rig watcher: {e}"]
            time.sleep(RIG_POLL_S)

    def start_rig_watcher() -> bool:
        """From the app's lifespan: off with ORCA_RIG_AUTODETECT=0, under --mock only with ORCA_MOCK_RIG=1."""
        on = os.environ.get("ORCA_RIG_AUTODETECT", "1") != "0" and (not mock or os.environ.get("ORCA_MOCK_RIG") == "1")
        presence["autodetect"] = on
        if on and "rig_watcher" not in table:
            table["rig_watcher"] = threading.Thread(target=rig_watcher, daemon=True, name="rig-watcher")
            table["rig_watcher"].start()
        return on

    router.start_rig_watcher = start_rig_watcher
    router.stop_rig_watcher = lambda: table.__setitem__("stop_watcher", True)

    def note_rig(usb_serial: str | None, identity: str | None) -> str | None:
        """The connected rig's id (visual_calibration.rig_home): its files are that rig's. When the rig
        folders contradict each other (rig_home.RigConflictError: a rig.yaml that does not parse, one
        id for two folders, a rig ID another board has) the rig has no id, the conflict is logged once
        and kept in the presence, and returned: the board is not taken for any rig."""
        from visual_calibration import rig_home
        conflict = getattr(rig_home, "RigConflictError", ())     # () catches nothing: an older experiment
        try:
            table["rig_id"] = rig_home.remember(usb_serial, identity) if usb_serial else None
            forget_rig_pins()                      # remember may have recorded the board in its rig.yaml
        except rig_home.RigIdError:
            table["rig_id"] = None
        except conflict as e:
            table["rig_id"] = None
            if presence.get("conflict") != str(e):
                logger.error("the rig board %s (ID %s) is not connected: RigConflictError: %s", usb_serial, identity, e)
            presence["conflict"] = str(e)
            return str(e)
        presence["conflict"] = None
        return None

    def rig_config():
        """The rig's config, its own files those of the rig connected (else of the board turntable.yaml pins)."""
        _experiment_on_path()
        from visual_calibration.rig_config import RigConfig
        return RigConfig.load(rig_id=table.get("rig_id"), uvc=table.get("staged_uvc"))

    def sessions_dir() -> Path:
        if base is not None:
            return base
        _experiment_on_path()
        from visual_calibration.rig_config import RigConfigError
        try:
            return Path(rig_config().own_file("sessions"))
        except RigConfigError as e:
            raise HTTPException(409, str(e)) from e

    def turntable_files(r) -> dict:
        """Where the turntable reads its motor calibration and saves a new one: the rig's folder,
        never the checkout (RigConfigError when the rig has no id)."""
        from visual_calibration.rig_config import TURNTABLE_CALIBRATION_FILE
        return {"calibration_path": r.turntable_calibration_path,
                "save_path": r.own_file(TURNTABLE_CALIBRATION_FILE)}

    def turntable():
        if "t" not in table:
            raise HTTPException(409, "connect the turntable first")
        return table["t"]

    def motor(fn, moves: bool = True):
        """moves: the plate turns, so the hand must be still (and stays still: joint targets wait)."""
        _experiment_on_path()
        from visual_calibration.turntable import TurntableError
        t = turntable()
        deadline = time.monotonic() + BUSY_WAIT_S   # a poll's read holds the lock a moment: not busy
        while t.lock.locked() and time.monotonic() < deadline:
            time.sleep(0.01)
        if t.lock.locked():
            raise HTTPException(409, "the turntable is busy")
        if moves and (reason := hand["blocker"]() or said(rig_user("checking"), "wait a moment")):
            raise HTTPException(409, reason)
        table["moving"] = moves
        try:
            return plate_view(fn(t))
        except TurntableError as e:
            raise HTTPException(409, ESTOP_ACTIVE if str(e) == "stopped" and estopped() else str(e)) from e
        finally:
            table["moving"] = False

    def vc():
        _experiment_on_path()
        try:
            from visual_calibration import session
        except ModuleNotFoundError as e:
            if e.name != "visual_calibration":
                raise
            raise HTTPException(503, f"visual calibration experiment not found at {EXPERIMENT}: install an orca_core "
                                     "that ships it (its wheel has visual_calibration), or set "
                                     "ORCA_VISUAL_CALIBRATION=<orca_core checkout>/experiments/visual_calibration") from e
        from visual_calibration.detect import read_image
        return session, read_image

    @lru_cache(maxsize=1)
    def preview_detector():
        _experiment_on_path()
        from visual_calibration.calibration_object import CalibrationObject
        from visual_calibration.detect import TileDetector
        from visual_calibration.rig_config import RigConfig
        return TileDetector(CalibrationObject.from_config(RigConfig.load().raw["calibration_object"]))

    def open_session(sid: str):
        session, _ = vc()
        root = sessions_dir() / sid
        if "/" in sid or ".." in sid or not (root / "session.yaml").is_file():
            raise HTTPException(404, f"no session {sid}")
        return session.Session(root)

    @router.get("/rig")
    def rig() -> dict:
        """The rig's config for the page (409 when the rig's files have no place yet: RigRoute)."""
        vc()
        from visual_calibration.mounting import config_mountings, coverage
        r = rig_config()
        obj = r.raw["calibration_object"]
        found = r.load_calibration().get("mounting")
        cover = coverage(preview_detector().obj, r.stops.angles, config_mountings(obj))
        return {"rig": r.name, "version": r.version, "stops": r.stops.angles, "travel": r.travel,
                "side0_stop": (found or {}).get("side0_stop", obj.get("side0_stop")), "mounting": found,
                "mountings": config_mountings(obj), "coverage_warnings": cover["warnings"],
                "tiles": sorted(preview_detector().obj.tiles),
                "reference_tile": obj.get("reference_tile"), "camera_mount": r.raw["camera"].get("mount"),
                "cameras": r.active_cameras,
                "letters": obj.get("letters") or {},
                "swap_angle": float(r.raw["turntable"].get("swap_angle", 180.0)),
                "rig_board": rig_board(r),
                "mock_turntable": mock}

    def rig_board(r) -> dict:
        """The turntable's board: its pinned USB serial and the ports it has now (never the hand's)."""
        serial_no = (r.raw["turntable"].get("board") or {}).get("usb_serial")
        if not serial_no:
            from orca_core.utils.utils import read_yaml
            serial_no = ((read_yaml(r.turntable_calibration_path) or {}).get("board") or {}).get("usb_serial")
        devices = []
        if serial_no and not mock:
            import serial.tools.list_ports
            devices = sorted(p.device for p in serial.tools.list_ports.comports() if p.serial_number == serial_no)
        return {"usb_serial": serial_no, "devices": devices}

    camera_service = {"cameras": cameras}

    def rig_cameras():
        """The rig's cameras, made on first use and kept for the app's life; each preflight rereads the config."""
        _experiment_on_path()
        if camera_service["cameras"] is None:
            from visual_calibration.rig_cameras import RigCameras
            camera_service["cameras"] = RigCameras(rig_config, mock=mock)
        return camera_service["cameras"]

    def close_cameras() -> None:
        if camera_service["cameras"] is not None:
            camera_service["cameras"].close()

    router.close_cameras = close_cameras

    def camera_call(fn):
        """fn(the camera service). An unknown camera: 404; a camera missing, unidentified or not
        checked, uvcc or the device listing failing: 409; a key missing in config.yaml: 409 saying so."""
        import subprocess
        cams = rig_cameras()
        from visual_calibration.rig_cameras import UnknownCamera
        from visual_calibration.uvc import CameraSettingsError
        try:
            return fn(cams)
        except UnknownCamera as e:
            raise HTTPException(404, f"no camera {e}") from e
        except KeyError as e:
            raise HTTPException(409, f"rig config.yaml: missing {e} in a camera's block") from e
        except (CameraSettingsError, RuntimeError, OSError, subprocess.SubprocessError, ValueError) as e:
            raise HTTPException(409, str(e)) from e

    def image_response(img, fmt: str, quality: int) -> Response:
        from visual_calibration.rig_cameras import encode
        return Response(encode(img, fmt, quality), media_type="image/png" if fmt == "png" else "image/jpeg",
                        headers={"Cache-Control": "no-store"})

    def uvc_state(write: bool) -> dict:
        """Every camera's UVC controls against config.yaml cameras.<c>.uvc (visual_calibration.uvc)."""
        r = camera_call(lambda c: c.lock_controls(write))
        if not r:
            return {"ok": True, "configured": False}
        a = r.get("a") or next(iter(r.values()))
        return {"ok": True, "configured": True, "set": a["set"], "controls": a["after"],
                "cameras": {c: {"set": v["set"], "controls": v["after"]} for c, v in r.items()}}

    @router.get("/camera/uvc")
    def camera_uvc() -> dict:
        """Read only: 409 when a control differs from the config."""
        return {"ok": True} if mock else uvc_state(write=False)

    @router.post("/camera/uvc", dependencies=RIG_CHAIN_IDLE)
    def camera_uvc_set() -> dict:
        """Set the controls that differ, read them back; 409 if they still differ (before a sweep)."""
        return {"ok": True} if mock else uvc_state(write=True)

    @router.get("/cameras")
    def cameras_state() -> dict:
        """The enabled cameras, their indices and whether a preflight passed (opens nothing)."""
        return _plain(rig_cameras().status())

    @router.post("/cameras/preflight", dependencies=RIG_CHAIN_IDLE)
    def cameras_preflight(body: Preflight | None = None) -> dict:
        """Open every camera, lock its controls and prove which stream is which (409 if not)."""
        body = body or Preflight()
        detector = preview_detector() if body.tiles else None
        return _plain(camera_call(lambda c: c.preflight(detector, write=body.write)))

    def preview_busy() -> bool:
        """The previews slow down while the rig works: a hand run or the one button, a sweep (the plate
        held between its stops), a photo stored or a solve, the live fit."""
        return bool(rig_user()) or fit_lock.locked()

    def preview_tiles(img) -> dict:
        """The tiles in a preview frame (the preview's thread, ~2/s while the page asks)."""
        dets = preview_detector().detect(img)
        return {"detections": _detections(dets), "orientation": _orientation(preview_detector().obj, dets)}

    def preview_stream(cam: str):
        return camera_call(lambda c: c.stream(cam, busy=preview_busy, detect=preview_tiles))

    streaming: dict = {"ending": False, "wakers": set()}

    def end_streams() -> None:
        """The console shuts down: every live stream ends now (uvicorn waits for open responses
        before the teardown) and no new one starts."""
        streaming["ending"] = True
        for wake in list(streaming["wakers"]):
            wake()

    router.end_streams = end_streams

    def mjpeg_part(cam: str, data: bytes, seq: int | None = None) -> bytes:
        """One part: a frame (JPEG, its number) or, as JSON, why the camera has none."""
        kind = b"image/jpeg" if seq is not None else b"application/json"
        frame = b"X-Frame: %d\r\n" % seq if seq is not None else b""
        return (b"--frame\r\nContent-Type: %s\r\nX-Camera: %s\r\n%sContent-Length: %d\r\n\r\n"
                % (kind, cam.encode(), frame, len(data))) + data + b"\r\n"

    def camera_names(asked: str | None) -> list[str]:
        """The cameras asked for (comma-separated), else every enabled one; 404 for one the rig lacks."""
        names = list(camera_call(lambda c: c.names))
        want = [x for x in (asked or "").split(",") if x] or names
        if unknown := [x for x in want if x not in names]:
            raise HTTPException(404, f"no camera {', '.join(unknown)}")
        return want

    def made_streams(names: list[str]) -> tuple[dict, dict]:
        """Each camera's stream, or (409) why it could not be made: ({cam: stream}, {cam: error})."""
        streams, errors = {}, {}
        for cam in names:
            try:
                streams[cam] = preview_stream(cam)
            except HTTPException as e:
                if e.status_code != 409:
                    raise
                errors[cam] = str(e.detail)
        return streams, errors

    @router.get("/cameras/stream.mjpg")
    async def cameras_stream(cameras: str | None = Query(None), frames: int | None = Query(None, ge=1)) -> StreamingResponse:
        """Every camera's live view (or those in `cameras`, comma-separated) in one MJPEG response
        (multipart/x-mixed-replace): one connection a page whatever the cameras, as a browser allows six
        a host and E-STOP must never wait for one. Each part names its camera (X-Camera): its newest
        preview frame (image/jpeg, X-Frame; the same bytes for every viewer), or why it has none
        (application/json {"error"}, on change and every STREAM_ERROR_S: a camera unplugged, frozen,
        not identified). No preflight needed; the cameras are opened as for the preview. It ends when
        no camera sent a frame for STREAM_STALL_S (the page asks again), at shutdown, or after `frames`."""
        if streaming["ending"]:
            raise HTTPException(503, "the console is shutting down")
        names = await asyncio.to_thread(camera_names, cameras)
        streams, errors = await asyncio.to_thread(made_streams, names)
        loop = asyncio.get_running_loop()
        fresh = asyncio.Event()

        def notify() -> None:                      # from a preview's thread
            try:
                loop.call_soon_threadsafe(fresh.set)
            except RuntimeError:                   # the loop is gone: so is this response
                pass

        async def parts():
            viewers = {cam: s.subscribe(notify) for cam, s in streams.items()}
            streaming["wakers"].add(notify)
            sent = dict.fromkeys(names, 0)
            said: dict = dict.fromkeys(names, (None, 0.0))
            retry = dict.fromkeys(names, time.monotonic() + RETRY_S)
            n, last = 0, time.monotonic()
            try:
                while (frames is None or n < frames) and not streaming["ending"]:
                    for cam in names:
                        now = time.monotonic()
                        if cam not in streams and now >= retry[cam]:
                            retry[cam] = now + RETRY_S
                            try:
                                made, why = await asyncio.to_thread(made_streams, [cam])
                            except Exception as e:     # whatever it is, said for this camera
                                made, why = {}, {cam: f"camera {cam}: {e}"}
                            streams.update(made)
                            errors.update(why)
                            for c, st in made.items():
                                viewers[c] = st.subscribe(notify)
                        st = streams.get(cam)
                        if st is not None:
                            got = st.frame()
                            if got is not None and got[0] != sent[cam]:
                                sent[cam], n, last = got[0], n + 1, now
                                yield mjpeg_part(cam, got[1], got[0])
                            errors[cam] = st.error
                        why = errors.get(cam)
                        if why and (said[cam][0] != why or now - said[cam][1] >= STREAM_ERROR_S):
                            said[cam] = (why, now)
                            yield mjpeg_part(cam, json.dumps({"error": why}).encode())
                    if time.monotonic() - last >= STREAM_STALL_S:
                        return                         # no camera sends: the page asks again
                    try:
                        await asyncio.wait_for(fresh.wait(), 0.5)
                    except asyncio.TimeoutError:
                        pass
                    fresh.clear()
            finally:
                streaming["wakers"].discard(notify)
                for cam, v in viewers.items():
                    streams[cam].unsubscribe(v)
        return StreamingResponse(parts(), media_type="multipart/x-mixed-replace; boundary=frame",
                                 headers={"Cache-Control": "no-store"})

    @router.get("/cameras/tiles")
    def cameras_tiles(cameras: str | None = Query(None)) -> dict:
        """The tiles found in each camera's newest preview frame, in its pixels: {camera: {frame, size,
        detections, orientation, error}}; asking keeps the detection on a few seconds (~2/s, every 2 s
        while the rig works). frame null: none yet, `error` saying why when the camera has none."""
        streams, errors = made_streams(camera_names(cameras))
        out = {cam: {"frame": None, "size": None, "detections": [], "orientation": None, "error": why}
               for cam, why in errors.items()}
        for cam, st in streams.items():
            found = st.tiles()
            out[cam] = _plain({"orientation": None, "detections": [], **(found or {"frame": None, "size": None}),
                               "error": st.error})
        return out

    @router.get("/cameras/stills")
    def camera_stills(format: Literal["png", "jpg"] = "jpg", quality: int = Query(95, ge=50, le=100)) -> dict:
        """Every camera's full-resolution frame, all captured after this request: {camera: base64}
        (409 before a preflight). The hand run's photos of a stop."""
        import base64
        from visual_calibration.rig_cameras import encode
        frames = camera_call(lambda c: c.stills(after=time.monotonic()))
        return {"format": format, "cameras": {c: base64.b64encode(encode(img, format, quality)).decode()
                                              for c, img in frames.items()}}

    @router.get("/cameras/{cam}/still")
    def camera_still(cam: str, format: Literal["png", "jpg"] = "png", quality: int = Query(95, ge=50, le=100)) -> Response:
        """A full-resolution frame captured after this request (409 before a preflight)."""
        return image_response(camera_call(lambda c: c.still(cam, after=time.monotonic())), format, quality)

    @router.get("/turntable")
    def turntable_state() -> dict:
        """The plate, its motor's `temperature_c` and latched `hardware_error` (by name; a held move is
        refused above 60 °C), and `estopped`: an E-STOP latched it (the next start or manual move
        clears it)."""
        if "t" not in table:
            return {"connected": False, "mock": mock, "homed": False, "angle": None, "busy": False,
                    "port": None, "motor_id": None, "calibrated": False, "zero_from": None, "torque": False,
                    "temperature_c": None, "hardware_error": None, "estopped": estopped(),
                    "estop_count": estop["n"]}
        return plate_view(table["t"].state())

    def plate_view(state) -> dict:
        return {**state.as_dict(), "estopped": estopped(), "estop_count": estop["n"]}

    @router.post("/turntable/connect")
    def turntable_connect(body: Connect) -> dict:
        """`torque`: held where it is, refused while E-STOP is latched unless the operator asks."""
        vc()
        from visual_calibration.rig_config import RigConfigError
        from visual_calibration.turntable import Turntable, TurntableError
        if body.torque or body.operator is not None:
            plate_estop_guard(body.operator)
        if "t" in table:
            return plate_view(table["t"].state())
        try:
            r = rig_config()
            table["t"] = Turntable.open(r.raw["turntable"], mock=mock, port=body.port, motor_id=body.motor_id,
                                        torque=body.torque, **turntable_files(r))
        except (TurntableError, OSError, RigConfigError) as e:
            raise HTTPException(409, f"turntable: {e}") from e
        if why := note_rig(getattr(table["t"].bus, "usb_serial", None), None):
            table.pop("t").close()
            raise HTTPException(409, f"turntable: not connected: {why}")
        watch()
        return plate_view(table["t"].state())

    def watch() -> None:
        """The watchdog, from the first connection or move on (also for a move that does not hold:
        its torque-off may not have taken)."""
        if "watchdog" not in table:
            table["watchdog"] = threading.Thread(target=watchdog, daemon=True, name="turntable-hold")
            table["watchdog"].start()

    def lease(hold: bool) -> None:
        table["hold_until"] = time.monotonic() + HOLD_LEASE_S if hold else 0.0
        watch()

    def leased(op, held: bool):
        """op(abort) for a move the turntable runs: the hold's lease taken under its lock, as the torque
        goes on (abort's first call: after every refusal, motor()'s and the lock's, so a refused request
        never changes it), and again from the move's end (a long move keeps its full lease for the
        photo) unless a torque-off or E-STOP dropped the hold meanwhile. abort: E-STOP's latch, or a
        torque-off (or any release) since the request began."""
        taken: list[int] = []
        began = table.get("drops", 0)

        def abort() -> bool:
            if estopped() or table.get("drops", 0) != began:
                return True
            if not taken:
                taken.append(table.get("drops", 0))
                lease(held)
            return False
        try:
            state = op(abort)
        except BaseException:
            if taken:
                lease(False)                       # it ended with the torque off
            raise
        if held and taken and table.get("drops", 0) == taken[0]:
            lease(True)
        return state

    @router.post("/turntable/home", dependencies=RIG_CHAIN_IDLE)
    def turntable_home(body: Home | None = None) -> dict:
        body = body or Home()
        plate_estop_guard(body.operator)
        return motor(lambda t: leased(lambda abort: t.home(hold=body.hold, abort=abort), body.hold))

    @router.post("/turntable/move", dependencies=RIG_CHAIN_IDLE)
    def turntable_move(body: Move) -> dict:
        """`hold` not sent: the turntable's own default (motor.hold_after_move). `speed_deg_s`,
        `settle_s` not sent: turntable.yaml's speed and the rig sweep's stops.settle_s (a hand run sends
        its own). A held plate is leased like a sweep's: the watchdog drops the torque once the moves
        stop coming. Refused while E-STOP is latched (unless the operator asks), and an E-STOP during the
        move ends it in a tick."""
        plate_estop_guard(body.operator)
        settle = rig_config().stops.settle_s if body.settle_s is None else body.settle_s
        held = body.hold if body.hold is not None else bool(turntable().cfg["hold_after_move"])
        speed = {"speed_deg_s": body.speed_deg_s} if body.speed_deg_s is not None else {}
        if not body.approach_up:
            speed["approach_up"] = False
        return motor(lambda t: leased(lambda abort: t.move(body.angle, settle, hold=body.hold, abort=abort, **speed),
                                      held))

    @router.post("/turntable/calibrate", dependencies=IDLE_RIG)
    def turntable_calibrate(body: Operator | None = None) -> dict:
        """The motor calibration: hard stop, travel, every stop's motor position
        (turntable_calibration.yaml; not saved for the mock motor). Refused while E-STOP is latched
        unless the operator asks; an E-STOP during it ends it within a tick, nothing measured."""
        plate_estop_guard(body.operator if body else None)
        result: dict = {}
        def run(t):
            began = table.get("drops", 0)
            result.update(t.calibrate(save=not t.mock,
                                      abort=lambda: estopped() or table.get("drops", 0) != began))
            return t.state()
        return {**motor(run), "calibration": result}

    @router.post("/turntable/torque-off")
    def turntable_torque_off(unload: bool = Query(False)) -> dict:
        """Torque off, still connected: the plate turns by hand and its angle is still read. While
        the rig's one button runs, this stops it (its next move would turn the torque on again).
        `unload`: a page's beacon as it closes, refused (409) while a chain or a hand run uses the plate:
        closing a page never stops them. Never skipped: a move, home or calibration running ends at
        its next tick (the hold dropped is its abort), the torque is written off at once and again
        under the turntable's lock once it is free (a poll's read, the move's end). `torque_off`:
        written, and whether the second write had the lock (`locked`) or OFF_WAIT_S ran out."""
        if unload and (why := rig_user(*RUNS)):
            raise HTTPException(409, f"{why}: a page closing leaves the plate to it (Stop or E-STOP ends it)")
        rig_run["chain"].stop("torque off")
        drop_hold()                                # the running op's abort: it ends within a tick
        t = turntable()
        t.release()                                # at once, as E-STOP does
        locked = t.lock.acquire(timeout=OFF_WAIT_S)
        try:
            t.release()                            # again, the op ended (it released too) or the poll read
        finally:
            if locked:
                t.lock.release()
        return {**plate_view(t.state()), "torque_off": {"written": not t.torque, "locked": locked}}

    @router.post("/turntable/park", dependencies=IDLE_RIG)
    def turntable_park(body: Operator | None = None) -> dict:
        """To the swap angle (object <-> hand), torque off after."""
        plate_estop_guard(body.operator if body else None)
        swap = float(rig_config().raw["turntable"].get("swap_angle", 180.0))
        return motor(lambda t: leased(lambda abort: t.move(swap, 0.0, hold=False, abort=abort), False))

    @router.get("/rig/presence")
    def rig_presence() -> dict:
        """The rig as the watcher found it (cached, no bus access) and the turntable's state."""
        return {**presence, "turntable": turntable_state(), "hand_blocker": hand["blocker"]()}

    @router.post("/rig/scan")
    def rig_scan() -> dict:
        """Look for the rig now, asking every free board's identity again (never the hand's ports)."""
        probed.clear()
        table["rig_pause_until"] = 0.0
        rig_tick()
        return rig_presence()

    @router.post("/turntable/release", dependencies=RIG_CHAIN_IDLE)
    def turntable_release() -> dict:
        table["rig_pause_until"] = time.monotonic() + RIG_PAUSE_S
        t = table.pop("t", None)
        if t is not None:
            t.close()
        return turntable_state()

    @router.get("/overlay")
    def model_overlay(angle: float | None = Query(None, ge=-360, le=360), rotation: float = Query(270.0),
                      camera: str = Query("a")) -> dict:
        """What the rig model expects `camera` to see at a plate angle (default: the turntable's),
        tiles projected into the raw image + the transforms for drawing the hand. `rotation` (the
        page's turn) is accepted and unused: the pixels are the raw image's, whatever the turn."""
        vc()
        from visual_calibration.overlay import overlay
        r = rig_config()
        if camera not in r.cameras:
            raise HTTPException(404, f"no camera {camera}")
        if angle is None:
            t = table.get("t")
            angle = t.angle() if t is not None and t.zero is not None else 0.0
        return overlay(r, float(angle), camera)

    @router.get("/status")
    def status() -> dict:
        """Per step (motor calibration, 1a, 1b, 2): status, time, key numbers, structured warnings."""
        vc()
        from visual_calibration.status import calibration_status
        return {**calibration_status(rig_config(), sessions_dir()), "turntable": turntable_state()}

    # ---- the quick rig check (visual_calibration.rig_check): the tower in one still per camera
    def still_rig() -> None:
        """The quick check waits while the rig works: a hand run, the one button, the plate turning
        or held after a recent move, a photo stored, a solve or another check (the rig lock); its
        two stills must show one plate, at rest."""
        if why := said(rig_user(), "check the rig once that is over"):
            raise HTTPException(409, why)

    @router.get("/rig-check")
    def rig_check_state() -> dict:
        """The page's status line (rig_check.status_line): when the rig was calibrated (1b) and when
        that is due again, the last quick check (`last_check`, None before one; `stale` once a
        calibration was applied after it), whether thresholds are on. 409 when the rig's files
        cannot be read (a broken calibration.yaml or rig_checks.yaml)."""
        vc()
        from visual_calibration import rig_check
        try:
            return _plain(rig_check.status_line(rig_config()))
        except ImportError:
            raise                                  # a rig dependency missing: RigRoute's 503
        except Exception as e:                     # a file it cannot read: said on the line, not a 500
            raise HTTPException(409, f"the rig's status cannot be read: {e}") from e

    @router.post("/rig-check", dependencies=[Depends(still_rig)])
    def rig_check_run() -> dict:
        """Check the rig: the tower on the plate, one full-resolution still per camera at the plate's
        angle now (nothing turns; the camera preflight first if it has not passed), the tower's tiles
        against the rig calibration (rig_check.check), kept in the rig's folder. The status line with
        `check` the new result; 409 when it cannot run (no tower in view, the rig not calibrated, no
        rig id to keep it under). The whole check holds the rig lock: no photo, solve, plate move,
        hand run or second check starts meanwhile."""
        vc()
        from visual_calibration import rig_check
        from visual_calibration.rig_config import RigConfigError
        r, detector = rig_config(), preview_detector()
        try:                                       # said before the cameras are opened for nothing
            rig_check.saved_cameras(r)
            r.own_file(rig_check.CHECKS_FILE)
        except (rig_check.RigCheckError, RigConfigError) as e:
            raise HTTPException(409, str(e)) from e
        if not lock.acquire(blocking=False):
            raise HTTPException(409, "the rig is busy (a photo stored, a solve or a rig check): try again in a moment")
        try:
            if busy := said(rig_user(*RUNS, "moving"), "check the rig once that is over"):
                raise HTTPException(409, busy)     # one that started after still_rig looked
            table["checking"] = True

            def take(cams) -> dict:
                if not cams.ok:
                    cams.preflight(detector, write=True)
                return cams.stills(after=time.monotonic())
            try:
                frames = camera_call(take)
            finally:
                table["checking"] = False
            if busy := rig_user(*RUNS, "moving"):  # one that started while the stills were taken: the plate
                raise HTTPException(409, f"{busy} (it began during the check's photos: they are dropped)")
            try:
                record = rig_check.save(r, rig_check.check_frames(r, frames, detector))
            except (rig_check.RigCheckError, RigConfigError) as e:
                raise HTTPException(409, str(e)) from e
            return _plain({**rig_check.status_line(r), "check": record})
        finally:
            lock.release()

    @router.get("/twin")
    def twin() -> dict:
        """Shea's twin.json (orca_files calibration_rig/twin/), meshes under /twin/files/<name>."""
        vc()
        from visual_calibration.twin import twin_dir, twin_info
        info = twin_info()
        if info is None:
            raise HTTPException(404, f"no twin at {twin_dir()}")
        return {**info, "files": sorted(p.name for p in twin_dir().glob("*.glb"))}

    @router.get("/twin/files/{name}")
    def twin_file(name: str):
        vc()
        from visual_calibration.twin import twin_dir
        path = twin_dir() / name
        if "/" in name or ".." in name or path.suffix not in (".glb", ".json") or not path.is_file():
            raise HTTPException(404, f"no twin file {name}")
        return FileResponse(path, media_type="model/gltf-binary" if path.suffix == ".glb" else "application/json")

    @router.get("/twin/state")
    def twin_state(angle: float | None = Query(None, ge=-360, le=360)) -> dict:
        """Live pose of the twin: the plate angle (the turntable's unless given), the found
        mounting, CAD and solved camera, axis and tower (rig frame, mm)."""
        vc()
        from visual_calibration.twin import twin_state as state
        source = "query" if angle is not None else "none"
        t = table.get("t")
        if angle is None and t is not None and t.zero is not None:
            angle, source = t.peek_angle(), "turntable"
        from visual_calibration.overlay import hand_in_plate, plate_in_rig
        r = rig_config()
        return {**state(r, angle), "angle_source": source,
                "hand": {"plate_from_hand": hand_in_plate(r).matrix.round(6).tolist(),
                         "rig_from_hand": (plate_in_rig(r, float(angle or 0.0)) @ hand_in_plate(r)).matrix.round(6).tolist()},
                "swap_angle": float(r.raw["turntable"].get("swap_angle", 180.0)), "travel": r.travel}

    @router.get("/twin/tiles/{name}.png")
    def twin_tile(name: str):
        """A tile's ChArUco face (its own marker ids, its letter in the margin), for the twin's tower."""
        from fastapi.responses import Response
        tile_png = tile_image(name)
        if tile_png is None:
            raise HTTPException(404, f"no tile {name}")
        return Response(tile_png, media_type="image/png", headers={"Cache-Control": "max-age=3600"})

    @lru_cache(maxsize=16)
    def tile_image(name: str) -> bytes | None:
        import cv2
        import numpy as np
        obj = preview_detector().obj
        t = obj.tiles.get(name)
        if t is None:
            return None
        s, k = obj.spec, 8                         # px per mm
        board = cv2.aruco.CharucoBoard(s.squares, s.square_size, s.marker_size,
                                       cv2.aruco.getPredefinedDictionary(getattr(cv2.aruco, s.dictionary)),
                                       t.marker_ids(s))
        n = int(round(s.squares[0] * s.square_size * k))
        page = np.full((int(round(s.size[1] * k)), int(round(s.size[0] * k))), 255, np.uint8)
        m = int(round(s.margin * k))
        page[m:m + n, m:m + n] = board.generateImage((n, n), marginSize=0)
        letter = (rig_config().raw["calibration_object"].get("letters") or {}).get(name)
        if letter:
            cv2.putText(page, str(letter), (page.shape[1] - 3 * m, page.shape[0] - m // 3),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.9, 0, 2, cv2.LINE_AA)
        return cv2.imencode(".png", page)[1].tobytes()

    @router.get("/sessions")
    def sessions() -> list[dict]:
        session, _ = vc()
        return [{"id": s.id, "step": s.meta["step"], "created": s.meta["created"], "photos": len(s.meta["photos"]),
                 "solved": s.result() is not None} for s in session.Session.list(sessions_dir())]

    @router.post("/sessions", dependencies=IDLE_RIG)
    def create(body: NewSession) -> dict:
        session, _ = vc()
        return session.Session.create(sessions_dir(), body.step, hand_turned=body.hand_turned).summary()

    def session_gate(s) -> dict | None:
        """The save gate of a camera or rotation session's last solve (None for a hand session)."""
        from visual_calibration.save_gate import gate
        step = s.meta.get("step")
        return gate(s.result(), step) if step in ("camera", "rotation") else None

    def gated_summary(s) -> dict:
        return _plain({**s.summary(), "gate": session_gate(s)})

    @router.get("/sessions/{sid}")
    def get(sid: str) -> dict:
        return gated_summary(open_session(sid))

    def plate_at(s, stop: float, plate: float | None) -> float | None:
        """The plate's angle for a photo: given, else the turntable's read-back; 409 off the stop."""
        t = table.get("t")
        if plate is None and t is not None and t.zero is not None and not s.meta.get("hand_turned"):
            plate = t.peek_angle()
        if plate is not None and abs(plate - stop) > 2.0:
            raise HTTPException(409, f"the plate is at {plate:.1f}°, not at the stop {stop:g}°")
        return plate

    @router.post("/sessions/{sid}/photos", dependencies=IDLE_RIG)
    async def add_photo(sid: str, request: Request, stop: float = Query(..., ge=-360, le=360),
                        plate: float | None = Query(None, ge=-360, le=360), camera: str = Query("a")) -> dict:
        """A photo taken elsewhere (an import; a sweep uses /capture). `plate`: the plate's angle when
        the photo was taken; by default the turntable's read-back (the solves use it instead of the
        nominal stop)."""
        data = await request.body()
        if not data:
            raise HTTPException(400, "send the image as the request body")
        s = open_session(sid)
        if camera not in s.rig.cameras:
            raise HTTPException(404, f"no camera {camera}")
        plate = plate_at(s, stop, plate)

        def work():
            with lock:
                return s.add_photo(data, stop, "jpg" if data[:2] == b"\xff\xd8" else "png", plate_deg=plate, camera=camera)
        try:
            entry, dets = await asyncio.to_thread(work)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        return {"photo": entry, "size": s.meta["image_size"], "detections": _detections(dets),
                "orientation": _orientation(s.object, dets)}

    @router.post("/sessions/{sid}/capture", dependencies=IDLE_RIG)
    def capture(sid: str, stop: float = Query(..., ge=-360, le=360),
                plate: float | None = Query(None, ge=-360, le=360)) -> dict:
        """A photo from every camera at this stop: the backend's own full-resolution stills (PNG),
        each stored tagged by its camera. 409 before a camera preflight passed."""
        s = open_session(sid)
        plate = plate_at(s, stop, plate)
        frames = camera_call(lambda c: c.stills())
        out = {}
        with lock:
            for cam, img in frames.items():
                try:
                    entry, dets = s.add_photo(img, stop, plate_deg=plate, camera=cam)
                except ValueError as e:
                    raise HTTPException(400, f"camera {cam}: {e}") from e
                out[cam] = {"photo": entry, "detections": _detections(dets), "orientation": _orientation(s.object, dets)}
        return {"stop": stop, "size": s.meta["image_size"], "cameras": out}

    fit_lock = threading.Lock()

    def live_fit():
        if "fit" not in table:
            _experiment_on_path()
            from visual_calibration.live_fit import LiveHandFit
            table["fit"] = LiveHandFit(rig_config())
        return table["fit"]

    @router.post("/live-fit/frame", dependencies=IDLE_RIG)
    async def live_fit_frame(request: Request, angle: float | None = Query(None, ge=-360, le=360),
                             joints: str | None = Query(None), source: str = Query("zeros"),
                             iters: int = Query(2, ge=1, le=20), solve_joints: bool = Query(False),
                             search: bool = Query(False)) -> dict:
        """A few iterations of the hand's pose fit on this frame (raw camera image, any size),
        warm-started: the mount, and with solve_joints the joints too (camera only), else the
        joints given. The plate angle is the turntable's read-back when connected."""
        import json as _json
        data = await request.body()
        if not data:
            raise HTTPException(400, "send the frame as the request body")
        t = table.get("t")
        at = t.peek_angle() if t is not None and t.zero is not None else angle
        if at is None:
            raise HTTPException(409, "no plate angle: connect the turntable or send angle")
        q = _json.loads(joints) if joints else {}

        def work():
            import cv2
            import numpy as np
            img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
            if img is None:
                raise ValueError("not an image")
            with fit_lock:
                f = live_fit()
                t0 = __import__("time").perf_counter()
                r = f.step(img, float(at), q, iters, solve_joints=solve_joints, search=search)
                known = set(f.model.movable)
                f.frame = data
                f.last.update({"joints_source": "camera" if solve_joints else source, "joints_used": sorted(k for k in q if k in known),
                               "joints_unknown": sorted(k for k in q if k not in known), "joints": q,
                               "seconds": round(__import__("time").perf_counter() - t0, 3)})
                return {k: v for k, v in r.items()}
        try:
            return await asyncio.to_thread(work)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    @router.post("/live-fit/reset", dependencies=IDLE_RIG)
    def live_fit_reset() -> dict:
        if "fit" in table:
            table["fit"].reset()
        return {"ok": True}

    @router.post("/live-fit/keep-view", dependencies=IDLE_RIG)
    def live_fit_keep_view() -> dict:
        """Keep the last frame as an extra view of the same pose (another plate angle)."""
        f = table.get("fit")
        if f is None:
            raise HTTPException(409, "no fit yet")
        try:
            with fit_lock:
                return {"views": f.keep_view()}
        except ValueError as e:
            raise HTTPException(409, str(e)) from e

    @router.post("/live-fit/clear-views", dependencies=IDLE_RIG)
    def live_fit_clear_views() -> dict:
        if "fit" in table:
            with fit_lock:
                table["fit"].clear_views()
        return {"views": 0}

    @router.post("/live-fit/freeze", dependencies=IDLE_RIG)
    def live_fit_freeze() -> dict:
        """Save the current fit and its frame for offline debugging."""
        import datetime
        import yaml
        f = table.get("fit")
        if f is None or not getattr(f, "frame", None):
            raise HTTPException(409, "no fit yet")
        out = sessions_dir() / "live_fit" / datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
        out.mkdir(parents=True, exist_ok=True)
        (out / ("frame.jpg" if f.frame[:2] == b"\xff\xd8" else "frame.png")).write_bytes(f.frame)
        keep = {k: v for k, v in f.last.items() if k not in ("outlines", "segmentation")}
        (out / "fit.yaml").write_text(yaml.safe_dump(_plain(keep), sort_keys=False))
        return {"path": str(out)}

    @router.post("/sessions/{sid}/solve", dependencies=IDLE_RIG)
    def solve(sid: str) -> dict:
        s = open_session(sid)
        with lock:
            try:
                s.solve()
            except (ValueError, NotImplementedError) as e:
                raise HTTPException(400, str(e)) from e
            except ImportError:
                raise
            except Exception as e:                 # a bad photo set must not end in a bare 500
                raise HTTPException(500, f"solve failed: {type(e).__name__}: {e}") from e
        return gated_summary(s)

    def lut_model():
        """The hand study's lookup table (experiment hand_study), reloaded when refitted."""
        _experiment_on_path()
        from hand_study import lut as L
        path = L.STUDY / "lut_model.json"
        if not path.exists():
            return None
        if table.get("lut_mtime") != path.stat().st_mtime:
            table["lut"], table["lut_mtime"] = L.Lut.load(path), path.stat().st_mtime
        return table["lut"]

    @router.get("/study-map", dependencies=RESEARCH)
    def study_map_state() -> dict:
        """The study's per-joint map (command -> true, orca_core estimate -> true) and whether
        manual joint commands go through it."""
        from orca_ui.hand import overlays
        from orca_ui.hand.study_map import STUDY_MAP
        return {**STUDY_MAP.state(), "overlays": overlays.catalog()}

    @router.post("/study-map", dependencies=RESEARCH)
    def study_map_switch(body: StudyMapSwitch) -> dict:
        """On: the next manual commands go through the map. Nothing is sent now."""
        from orca_ui.hand.study_map import STUDY_MAP
        try:
            if body.mode is not None:
                STUDY_MAP.set_mode(body.mode)
            else:
                STUDY_MAP.set_enabled(bool(body.enabled))
        except ValueError as e:
            raise HTTPException(409, str(e)) from e
        from orca_ui.hand import overlays
        return {**STUDY_MAP.state(), "overlays": overlays.catalog()}

    @router.get("/lut", dependencies=RESEARCH)
    def lut_state() -> dict:
        """Whether the study's lookup table exists, its held-out accuracy, and the touch poses."""
        import json as _json
        _experiment_on_path()
        from hand_study import lut as L
        rep = L.STUDY / "lut.json"
        touch = L.STUDY / "touch_poses.json"
        report = _json.loads(rep.read_text()) if rep.exists() else None
        mount = None
        if report and report.get("mount"):
            import numpy as np
            from orca_core.kinematics.transforms import Transform
            from visual_calibration.live_fit import delta
            from visual_calibration.overlay import hand_in_plate
            R, t = delta(np.array(report["mount"], float))
            b = hand_in_plate(rig_config())
            mount = Transform.from_rotation_translation(R @ b.rotation, b.translation + t).matrix.round(6).tolist()
        return {"available": lut_model() is not None, "mount": mount,
                "summary": report and report.get("summary"), "heldout": report and report.get("heldout"),
                "tips": report and report.get("tips"),
                "touch": {f: t["q"] for f, t in _json.loads(touch.read_text()).items()} if touch.exists() else {}}

    @router.post("/lut/command", dependencies=RESEARCH)
    def lut_command(body: LutCommand) -> dict:
        """The joint command for the wanted true angles (the table's inverse), and the angles the
        hand will really reach with that command (its forward map). Nothing is sent to the hand."""
        model = lut_model()
        if model is None:
            if body.use_lut:
                raise HTTPException(409, "no lookup table yet: run the hand study's lut fit")
            return {"command": body.angles, "reached": None}
        joints = list(model.tables)
        want = {j: float(body.angles.get(j, 0.0)) for j in joints}
        cmd = model.inverse(want) if body.use_lut else want
        return {"command": {j: round(v, 2) for j, v in cmd.items()},
                "reached": {j: round(v, 2) for j, v in model.forward(cmd).items()}}

    @router.post("/sessions/{sid}/apply", dependencies=IDLE_RIG)
    def apply(sid: str) -> dict:
        """Save to rig, through the save gate (visual_calibration.save_gate): 409 when it blocks;
        `gate` says what it found (a warning saves)."""
        s = open_session(sid)
        try:
            return save_session(s)
        except SaveBlocked as e:
            raise HTTPException(409, f"not saved: {e}") from e
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    def session_rig(s):
        """The rig a session is saved into: the one connected (its folder, the one the rig chain's
        start checked), as the session's name and version load it. Session.rig would pick a folder
        without asking which rig is connected."""
        from visual_calibration.rig_config import RigConfig
        return RigConfig.load(s.meta["rig"], s.meta["rig_version"], rig_id=table.get("rig_id"))

    def save_session(s, check=None) -> dict:
        """Under the rig lock (no solve meanwhile): the session's last solve through the save gate
        (SaveBlocked), then into the connected rig's calibration and, for one the rig's one button
        took (its photos at the tuned focus), that control into the rig's rig.yaml first:
        the lens and the focus go into force together, or neither (rig.yaml put back when the
        calibration cannot be written). `check()`: raises to save nothing (the chain's Stop).
        {path, camera_settings, gate}."""
        from visual_calibration.rig_config import CALIBRATION_FILE, save_rig_local_uvc
        from visual_calibration.save_gate import gate
        rig = session_rig(s)
        rig.own_file(CALIBRATION_FILE)             # both files' folder known before either is written
        with lock:
            if check is not None:
                check()
            result, step = s.result(), s.meta.get("step")
            if result is None:
                raise ValueError("solve first")
            g = gate(result, step) if step in ("camera", "rotation") else None
            if g is not None and g["verdict"] == "block":
                raise SaveBlocked(g)
            controls = s.meta.get("camera_controls")
            before = _read_text(rig.local_path) if controls else None
            settings = save_rig_local_uvc(rig, controls) if controls else None
            try:
                path = s.apply(rig=rig, result=result)     # the very result the gate passed
            except Exception as e:
                put_back = settings and _put_back(settings, before)
                raise ValueError(f"the calibration was not saved ({type(e).__name__}: {e})"
                                 + (f"; {settings} put back as it was" if put_back else
                                    f"; the session's camera controls stay written to {settings}" if settings
                                    else "")) from e
        return {"path": path, "camera_settings": settings, "gate": g}

    STUDY_URL = os.environ.get("ORCA_STUDY_URL", "http://127.0.0.1:5010")

    def _study(path: str):
        import json as _json
        import urllib.error
        import urllib.request
        try:
            with urllib.request.urlopen(STUDY_URL + path, timeout=8) as r:
                return _json.load(r)
        except (urllib.error.URLError, OSError, ValueError) as e:
            raise HTTPException(503, f"study server not reachable at {STUDY_URL} ({e})") from e

    @router.get("/study/protocols", dependencies=RESEARCH)
    def study_protocols() -> list:
        """The study's protocol nights (hand_study/server.py on :5010)."""
        return _study("/api/protocols")

    @router.get("/study/protocol/{tag}", dependencies=RESEARCH)
    def study_protocol(tag: str) -> dict:
        """One night's phases, steps, ETAs, faults and results, as the study server reports them."""
        if "/" in tag or ".." in tag:
            raise HTTPException(400, "bad tag")
        return _study(f"/api/protocol/{tag}")

    from orca_ui.hand.study_map import study_dir
    NOTES = study_dir() / "protocol"

    def _notes_path(tag: str) -> Path:
        if "/" in tag or ".." in tag:
            raise HTTPException(400, "bad tag")
        return NOTES / tag / "notes.jsonl"

    @router.get("/study/notes/{tag}", dependencies=RESEARCH)
    def study_notes(tag: str, limit: int = 20) -> list:
        """The status feed of a protocol night, newest first."""
        import json as _json
        path = _notes_path(tag)
        if not path.exists():
            return []
        rows = [_json.loads(x) for x in path.read_text().splitlines() if x.strip()]
        return rows[::-1][:limit]

    @router.post("/study/notes/{tag}", dependencies=RESEARCH)
    def study_note_add(tag: str, body: StudyNote) -> dict:
        """Post a status line to the night's feed (agents: curl -d '{"text": ...}')."""
        import json as _json
        path = _notes_path(tag)
        path.parent.mkdir(parents=True, exist_ok=True)
        row = {"t": time.time(), "who": body.who[:40], "text": body.text[:500]}
        with path.open("a") as f:
            f.write(_json.dumps(row) + "\n")
        return row

    # ---- Measure joint ranges (the assemblers' hand steps): hand_study.run_hand as the console's
    # child process (orca_ui.hand.hand_run), followed from its run folder (run_hand.progress, .results).
    def attach_service(service, ui_url: str) -> None:
        """The hand service (the hand to measure, its torque) and the URL the run drives the console at.
        A run an earlier console left running (that console gone) is killed now; the hand's and the
        plate's torque go off when they connect again."""
        from orca_ui.hand.hand_run import HandRun
        from orca_ui.home import ui_home
        from orca_ui.hand.hand_chain import HandChain
        hand["service"] = service
        measure["run"] = router.hand_run = HandRun(EXPERIMENT, ui_url, lambda: ui_home() / "visual_calibration" / "hand_runs",
                                                   safe_off=run_safe_off, on_end=run_ended)
        measure["chain"] = router.hand_chain = HandChain(CHAIN_STEPS, on_stop=chain_stop, summarize=chain_summary)
        try:
            measure["run"].reap_leftover()
        except Exception:                          # never in the way of the console starting
            logger.exception("hand run: looking for a run left behind")

    def stop_hand_run(why: str = "stopped", release: bool = True) -> bool:
        """Stop, E-STOP, shutdown: the one-button chain first (no next step starts), then the run. True
        if a run was running."""
        run = measure["run"]
        running = run is not None and run.alive()
        if measure.get("chain") is not None:
            measure["chain"].stop(why, release)    # ends its run too
        return (run is not None and run.stop(why, release)) or running

    router.attach_service = attach_service
    router.stop_hand_run = stop_hand_run
    router.hand_run_active = lambda: measure["run"] is not None and measure["run"].alive()

    def run_safe_off() -> None:
        """Hand and plate torque off after a run (night.py does it too; a killed run cannot)."""
        try:
            hand["service"].disable_torque()
        except Exception as e:                     # no hand session: nothing holds
            logger.warning("hand run: hand torque off: %s", e)
        release_turntable()

    def runner():
        if measure["run"] is None:
            raise HTTPException(409, "this console has no hand to measure")
        return measure["run"]

    def run_hand_module():
        _experiment_on_path()
        from hand_study import run_hand
        return run_hand

    def run_view(status: dict) -> dict:
        """The process, the run's progress from its files and, once it ended, how: done (it succeeded,
        run_hand.outcome: its night finished every step and its fit recorded at least one joint's
        range; a check: run_hand.check_outcome), failed (anything else, `reason` saying why), stopped,
        or ended (a dry run lists its steps only)."""
        rh = run_hand_module()
        progress = rh.progress(Path(status["run"])) if status.get("run") else None
        if progress is not None:                   # the run's fit pose by pose, for the page's line
            progress["fits"] = (progress.get("drift") or {}).get("fits") or []
        p = progress or {}
        state, reason = status["state"], None
        if state == "ended" and not status.get("dry"):
            o = ((rh.check_outcome if p.get("check") else rh.outcome)(Path(status["run"]))
                 if status.get("run") else None)
            if o and o["successful"]:
                state = "done"
            else:
                state = "failed"
                last = next((x for x in reversed(status.get("log_tail") or []) if x.strip()), None)
                reason = ((o and o["why"] if p.get("check") else None)   # a check names its poses and attempts
                          or p.get("error")
                          or (p.get("cut_short") and f"the run reached its deadline before {p['cut_short']}")
                          or (p.get("state") == "done" and o and o["why"])
                          or last or f"the run exited with {status.get('returncode')}")
        dead = [w["log"] for w in p.get("workers") or [] if not w["alive"] and w.get("returncode") not in (None, -15)]
        out = {**status, "state": state, "reason": reason, "progress": progress, "dead_workers": dead}
        if status.get("measurement"):              # a check: the measurement before it, as it ended
            out["measurement"] = run_view(status["measurement"])
        return out

    def run_ended(status: dict) -> None:
        """A measurement that succeeded recorded the hand's ranges: the hand reconnects, so they are in
        force now (a check changes none)."""
        if not status.get("dry") and status.get("kind") != "check" and run_view(status)["state"] == "done":
            hand["service"].reconnect()

    def hand_to_measure() -> str:
        service = hand["service"]
        if service is None:
            raise HTTPException(409, "this console has no hand to measure")
        session = service.session
        hand_id = getattr(session.hand, "hand_id", None) if session is not None and session.caps.motors else None
        if service.supervisor.status().state.value != "connected" or not hand_id:
            raise HTTPException(409, "connect the hand first")
        return hand_id

    @router.get("/hand-run")
    def hand_run_state() -> dict:
        return run_view(runner().status())

    def start_run(hand_id: str, dry: bool = False, limit: int | None = None, check_of: str | None = None,
                  stops: int | None = None, estop_seen: int | None = None) -> dict:
        """Start the hand run (a measurement, or with `check_of` the camera check of that measurement):
        the plate connected, the run's dependencies here, both cameras proven, no operation running.
        `stops`: the run's stops() the caller saw first (a Stop or E-STOP since cancels the start).
        `estop_seen`: the operator's start (the page's button): the E-STOPs up to it are cleared once
        every check passed (the run's moves never clear them)."""
        run = runner()
        if run.alive():
            raise HTTPException(409, "a hand run is already running")
        if reason := said(rig_user(*RUN_GUARD), "try again once it has ended"):
            raise HTTPException(409, reason)
        if "t" not in table:
            raise HTTPException(409, "the rig's plate is not connected")
        if not dry:                                # said before the cameras are opened for nothing
            require_run_dependencies()
        stops = run.stops() if stops is None else stops   # a Stop or E-STOP from here on cancels this start
        camera_call(lambda c: c.preflight(None, write=True))

        def no_operation() -> None:                # under the run's start lock: an operation starting
            manager = hand["service"].operation_manager       # meanwhile already sees the run
            if manager is not None and manager.active():
                raise HTTPException(409, "an operation is running: wait for it or stop it")
            if reason := said(rig_user(*RUN_GUARD), "try again once it has ended"):
                raise HTTPException(409, reason)   # only a rig chain start past its checks: a refused one never
            if estop_seen is not None:
                clear_estop(estop_seen)
        try:
            return run_view(run.start(hand_id, dry=dry, limit=limit, rig_id=table.get("rig_id"), guard=no_operation,
                                      stops=stops, check_of=check_of, command=router.run_command(check_of)))
        except (RuntimeError, OSError) as e:
            raise HTTPException(409, str(e)) from e

    router.run_command = lambda check_of: None     # tests: another program in place of run_hand

    def successful_run(hand_id: str) -> Path:
        """The hand's newest successful measurement on this rig, the one a check checks (409 without)."""
        from visual_calibration.rig_config import RigConfigError
        try:
            run = run_hand_module().latest_successful(hand_id, rig_id=table.get("rig_id"))
        except RigConfigError as e:
            raise HTTPException(409, str(e)) from e
        if run is None:
            raise HTTPException(409, f"no successful measurement of {hand_id} on this rig to check: measure it first")
        return run

    @router.post("/hand-run/start")
    def hand_run_start(body: MeasureStart | None = None) -> dict:
        """Measure the connected hand (~35 min), or with `check` run the ~8 min camera check of its
        newest successful measurement. The run turns the plate and moves the hand, never both at once."""
        body = body or MeasureStart()
        seen = operator_seen(body.operator)        # the operator's start: clears the E-STOPs before it
        hand_id = hand_to_measure()
        check_of = str(successful_run(hand_id)) if body.check else None
        return start_run(hand_id, dry=body.dry, limit=body.limit, check_of=check_of, estop_seen=seen)

    @router.post("/hand-run/stop")
    def hand_run_stop() -> dict:
        """End the run now (its processes killed), hand and plate torque off."""
        runner().stop("stopped")
        return hand_run_state()

    @router.get("/hand-run/photo/{cam}.jpg")
    def hand_run_photo(cam: str) -> FileResponse:
        """The run's newest photo from camera `cam`, as taken."""
        status = runner().status()
        run = Path(status["run"]) if status.get("run") else None
        rh = run_hand_module()
        rel = rh.last_photos(run, rh.night_files(run)[0]).get(cam) if run else None
        if not rel:
            raise HTTPException(404, f"no photo from camera {cam} yet")
        return FileResponse(run / rel, media_type="image/jpeg", headers={"Cache-Control": "no-store"})

    @router.get("/hand-run/results")
    def hand_run_results() -> dict:
        """The connected hand's newest measured run on this rig (`results.run` names it): per joint
        the range in force before and the measured one, which joints were measured, the accuracy
        before and after. `latest`: the hand's newest run folder, measured or not."""
        from visual_calibration.rig_config import RigConfigError
        hand_id = hand_to_measure()
        rh = run_hand_module()
        try:
            run = rh.latest_run(hand_id, with_results=True, rig_id=table.get("rig_id"))
            latest = rh.latest_run(hand_id, rig_id=table.get("rig_id"))
        except RigConfigError as e:
            raise HTTPException(409, str(e)) from e
        return {"hand": hand_id, "latest": str(latest) if latest else None,
                "results": _plain(rh.results(run)) if run else None}

    @router.get("/hand-run/check")
    def hand_run_check() -> dict:
        """The connected hand's newest camera check on this rig: its numbers beside its measurement's
        own (run_hand.check_results), whether it succeeded (`outcome`); None before one ran."""
        from visual_calibration.rig_config import RigConfigError
        hand_id = hand_to_measure()
        rh = run_hand_module()
        try:
            run = rh.latest_run(hand_id, with_results=True, rig_id=table.get("rig_id"), check=True)
            latest = rh.latest_successful(hand_id, rig_id=table.get("rig_id"))
        except RigConfigError as e:
            raise HTTPException(409, str(e)) from e
        return {"hand": hand_id, "measured": str(latest) if latest else None,
                "check": _plain({**rh.check_results(run), "outcome": rh.check_outcome(run)}) if run else None}

    def board_write_guard(hand_obj) -> str | None:
        """Why the hand's ranges may not be written to its board (service.board_write_guard): only the
        ranges a successful measurement of this hand recorded are (run_hand.ranges_run). A hand with no
        measured ranges on this computer writes its calibration only (the board keeps its ranges)."""
        from orca_core import hand_store
        if not getattr(hand_obj, "hand_dir", None):
            return "the hand has no folder on this computer"
        doc = hand_store.read_joint_ranges(hand_obj.hand_dir, hand_obj.config.joint_ids)
        if not (doc or {}).get("joint_roms"):
            return None                            # TODO(decision): a calibration-only write stays allowed
        try:
            _, why = run_hand_module().ranges_run(hand_obj.hand_id, doc)
        except Exception as e:                     # never a write on a guess
            return f"the ranges' run could not be checked ({type(e).__name__}: {e})"
        return why

    router.board_write_guard = board_write_guard

    def board_held(hand_obj) -> dict:
        """What the hand's board held when last read (at connect, or the last write), never asked
        again: the connected hand holds its port. Beside this computer's joint_ranges.yaml. `source`:
        where that comes from (orca_core's board_store_source: "connect", "written", "copy" of
        `copy_from`, "unreadable" at connect); None when nothing is known."""
        from orca_core import hand_store
        known = bool(getattr(hand_obj, "board_store_known", False))
        source = (getattr(hand_obj, "board_store_source", None) if known else None) or {}
        on_board = getattr(hand_obj, "board_joint_ranges", None) if known else None
        doc = (hand_store.read_joint_ranges(hand_obj.hand_dir, hand_obj.config.joint_ids)
               if getattr(hand_obj, "hand_dir", None) else {}) or {}
        units = (getattr(hand_obj, "units_info", None) or {}).get("ranges") or {}
        return {"known": known, "source": source.get("source"), "copy_from": source.get("copy_from"),
                "ranges_measured_at": (on_board or {}).get("measured_at"),
                "ranges_chosen_at": (units.get("board") or {}).get("chosen_at"),
                "ranges": sorted((on_board or {}).get("joint_roms") or {}),
                "file_measured_at": doc.get("measured_at"), "file_ranges": sorted(doc.get("joint_roms") or {}),
                # Chosen later than this computer's file (orca_core.hand_units): a write replaces them only
                # on the operator's override.
                "newer_than_file": bool(on_board and doc and units.get("computer") and units.get("board")
                                        and units.get("in_force") == "board")}

    @router.get("/board-write")
    def board_write_state() -> dict:
        """Whether this computer can write a hand's board (an orca_firmware checkout), and why not; for
        the connected hand: what its board held when last read (`board`) and whether its ranges may be
        written (`allowed`, `why_not`: only a successful measurement's)."""
        from orca_ui.hand.operations.board_write import board_writer
        out = board_writer()
        service = hand["service"]
        session = service.session if service is not None else None
        if out["available"] and session is not None and session.caps.motors and \
                getattr(session.hand, "board_hand_id", None):
            why = board_write_guard(session.hand)
            out.update(hand=session.hand.hand_id, board=board_held(session.hand), allowed=why is None, why_not=why)
        return out

    # ---- the one button (orca_ui.hand.hand_chain): calibrate -> measure -> write -> check, each the
    # console's own step, for the hand it was started for; a step that fails or is stopped ends it there.
    CHAIN_CONNECT_S = 180.0                        # the hand back after an operation or a run
    BOARD_WRITE_END_S = 180.0                      # a stopped board write left to end (port, write, read-back)
    STORE_FIRMWARE = 4                             # a board firmware from which on the board keeps a calibration

    def connected_hand_id() -> str | None:
        session = hand["service"].session if hand["service"] is not None else None
        return getattr(session.hand, "hand_id", None) if session is not None else None

    def chain_hand(chain) -> str:
        """The connected hand, which must be the one the chain was started for: else the chain ends
        here, torque off, and nothing is done to the other hand."""
        from orca_ui.hand.hand_chain import StepFailed
        want, now = chain.status().get("hand"), connected_hand_id()
        if now != want:
            run_safe_off()
            raise StepFailed(f"a different hand is connected: {now or 'none'}; reconnect {want}")
        return now

    def hand_back(chain) -> None:
        """Until the hand is connected again (after a maintenance lease or a reconnect), and it is the
        chain's hand."""
        sup = hand["service"].supervisor

        def connected() -> bool:
            st = sup.status()
            return st.state.value == "connected" and not getattr(st, "leaving_maintenance", False)
        chain.wait(connected, "the hand reconnecting", CHAIN_CONNECT_S)
        chain_hand(chain)

    def chain_operation(chain, kind: str, params: dict) -> dict:
        """Start operation `kind` and wait for it to end: its result, or StepFailed / ChainStopped. A
        Stop or E-STOP ends it, also one that lands while it is being started (a board write stops
        only before it lets go of the port; one under way, short and with the torque off, is left to
        end, keeping what it did); the console's own Stop of the operation ends the chain as its Stop does."""
        from orca_ui.hand.hand_chain import ChainStopped, StepFailed
        from orca_ui.hand.service import ServiceError
        manager = hand["service"].operation_manager
        chain.check_stop()
        try:
            run_id = manager.start(kind, params).get("run_id")
        except ServiceError as e:
            chain.check_stop()                     # refused because a Stop or E-STOP came: stopped, not failed
            raise StepFailed(str(e)) from e
        seen = {"stopping": False}

        def snap() -> dict | None:
            got = manager.snapshot() or {}
            return got if got.get("run_id") == run_id else None

        def ended() -> bool:
            got = snap()
            if got is not None and got.get("state") == "stopping":
                seen["stopping"] = True
            return got is None or got.get("state") in ("done", "error")
        try:
            chain.check_stop()                     # a stop came while it started
            chain.wait(ended, kind)
        except ChainStopped as e:
            why = str(e)
            if snap() is not None:                 # ours, even one still starting when the stop came
                manager.stop(estop=why == "e-stop")   # a write honours it only before it lets go of the port
            if kind != "board_write":
                raise
            t0 = time.monotonic()                  # a write under way ends by itself, with its real result
            while not ended() and time.monotonic() - t0 < BOARD_WRITE_END_S:
                time.sleep(0.2)
            got = snap() or {}
            raise ChainStopped(why, got.get("result") or {
                "written": False, "reason": "stopped before the write began" if got.get("state") in ("done", "error")
                else f"the write had not ended {BOARD_WRITE_END_S:.0f} s after the stop"}) from None
        got = snap()
        if got is None:
            raise StepFailed(f"the {kind} operation was replaced by another (an operation started from outside "
                             "the one button)")
        estop = got.get("error") == "stopped (e-stop)"
        if estop or seen["stopping"] or str(got.get("detail") or "").startswith("stopped"):
            why = "e-stop" if estop else "stopped"
            chain.stop(why)                        # the console's own Stop of it: as the chain's (torque off)
            raise ChainStopped(why, got.get("result"))
        if got.get("state") == "error":
            raise StepFailed(got.get("error") or f"the {kind} operation failed")
        return got.get("result") or {}

    def chain_calibrate(chain) -> dict:
        """orca_core's normal motor calibration, always, with the hand on the plate: every joint the
        hand has a motor for (the wrist only when it had no calibration) must come out calibrated."""
        from orca_ui.hand.hand_chain import StepFailed
        hand_back(chain)
        result = chain_operation(chain, "calibrate", {"joints": None, "force_wrist": False})
        hand_back(chain)
        config = hand["service"].session.hand.config
        joints = [j for j in config.joint_ids if j != "wrist" and j in config.joint_to_motor_map]
        missing = [j for j in joints if j not in (result.get("joints_calibrated") or [])]
        kept = {k: v for k, v in result.items() if isinstance(v, (str, int, float, bool, type(None), list))}
        if result.get("calibrated") is not True or missing:
            raise StepFailed("the motor calibration did not calibrate every joint"
                             + (f": not calibrated: {', '.join(missing)}" if missing else ": the hand is not calibrated"),
                             kept)
        return kept

    def chain_run(chain, check_of: str | None) -> dict:
        """The hand run (a measurement, or the check of `check_of`), until it ended and the hand is back."""
        from orca_ui.hand.hand_chain import ChainStopped, StepFailed
        run = runner()
        stops = run.stops()
        chain.check_stop()
        try:
            hand_id = hand_to_measure()
        except HTTPException as e:
            raise StepFailed(str(e.detail)) from e
        if hand_id != chain_hand(chain):
            raise StepFailed("the hand changed while the run was being started")
        try:
            turntable_connect(Connect(torque=False))      # read-only, if the watcher has not connected it
            status = start_run(hand_id, check_of=check_of, stops=stops)
        except HTTPException as e:
            chain.check_stop()                     # a stop cancelled the start
            raise StepFailed(str(e.detail)) from e
        chain.wait(lambda: not run.alive() and run.settled(0), "the run")
        view = run_view(run.status())
        if view["state"] == "stopped":
            chain.stop(view.get("stopped") or "stopped")   # stopped from its own Stop: as the chain's
            raise ChainStopped(view.get("stopped") or "stopped")
        if view["state"] != "done":
            ran = view.get("run") or status.get("run")
            # what the run found, for the summary: a check's per-joint numbers, a measurement's ranges
            # staged and whether they were made the hand's (its held-out accuracy is in its results)
            raise StepFailed(view.get("reason") or f"the run {view['state']}", run_found(ran, check_of) if ran else None)
        hand_back(chain)
        return run_found(view.get("run") or status.get("run"), check_of)

    def run_found(ran: str, check_of: str | None) -> dict:
        """A hand run's step result, explicit keys: `run` its folder; a measurement's `recorded` and
        `missing` joints and whether it succeeded (`successful`, `why`: run_hand.outcome); a check's
        numbers (run_hand.check_results) with `calibration` the calibration it scored under (check.json's
        own "run"), never in place of the folder."""
        rh = run_hand_module()
        if check_of:
            res = dict(rh.check_results(Path(ran)) or {})
            return {**res, "calibration": res.pop("run", None), "run": ran}
        o = rh.outcome(Path(ran))
        return {"run": ran, "recorded": o["recorded"], "missing": o["missing"], "successful": o["successful"],
                "why": o["why"]}

    def chain_measure(chain) -> dict:
        return chain_run(chain, None)

    def no_board_store(hand_obj) -> str | None:
        """Why the hand's board cannot keep a calibration (a plain adapter, a firmware without the
        store), or None."""
        if not getattr(hand_obj, "board_hand_id", None):
            return "this hand has no board that keeps a calibration (it is on a plain adapter)"
        fw = getattr(hand_obj, "board_firmware_version", None)
        if fw is not None and fw < STORE_FIRMWARE:
            return f"the hand's board runs firmware {fw}, which keeps no calibration (needs {STORE_FIRMWARE} or later)"
        return None

    def chain_write(chain) -> dict:
        """The board_write operation, when this computer can write boards and the hand's board keeps a
        calibration (else skipped, saying why); the read-back must match."""
        from orca_ui.hand.hand_chain import StepFailed, StepSkipped
        from orca_ui.hand.operations.board_write import board_writer
        writer = board_writer()
        if not writer["available"]:
            raise StepSkipped(f"the board was not written: {writer['reason']}")
        hand_back(chain)
        why = no_board_store(hand["service"].session.hand)
        if why:
            raise StepSkipped(f"the board was not written: {why}")
        hand["service"].disable_torque()
        result = chain_operation(chain, "board_write", {"replace_newer": False, "hand": chain_hand(chain)})
        hand_back(chain)
        if not result.get("written"):
            raise StepFailed(f"the board was not written: {result.get('reason')}", result)
        if not result.get("confirmed"):
            board = result.get("board") or {}
            raise StepFailed(f"the board's read-back differs from what was written: it holds calibration "
                             f"{board.get('sequence')} (wrote {result.get('sequence')}) and the ranges of "
                             f"{len(board.get('ranges') or [])} joints (the file: {len(result.get('file_ranges') or [])})",
                             result)
        return result

    def chain_check(chain) -> dict:
        measured = chain.result("measure") or {}
        return chain_run(chain, measured.get("run"))

    CHAIN_STEPS = {"calibrate": chain_calibrate, "measure": chain_measure, "write": chain_write,
                   "check": chain_check}

    def chain_stop(why: str, release: bool) -> None:
        """Stop / E-STOP of the chain: the run's process group, the chain's operation; torque off."""
        if measure["run"] is not None:
            measure["run"].stop(why, release)
        manager = hand["service"].operation_manager if hand["service"] is not None else None
        snap = (manager.snapshot() or {}) if manager is not None else {}
        if why != "e-stop" and snap.get("kind") in ("calibrate", "board_write"):
            manager.stop()                         # E-STOP stops it itself (service.estop)
        if release and why != "e-stop":
            run_safe_off()

    NEXT = {"calibrate": "Fix it, then press the one button again (or Calibrate on its own first).",
            "measure": "Fix it, then Measure on its own (or the one button again), then Write to board and Check.",
            "write": "The ranges are in force on this computer. Fix it, then Write to board on its own, then Check on "
                     "its own.",
            "check": "Run Check on its own again."}
    WRITE_FIX = ("Set ORCA_FIRMWARE_REPO to an orca_firmware checkout and restart orca-ui, or flash the hand's board "
                 f"to firmware {STORE_FIRMWARE}; then Write to board and Check on their own.")

    def chain_summary(status: dict) -> dict:
        """What the pop-up at the end of the chain shows: per joint results, the joints not measured,
        the board (written, read back), the check's numbers beside the run's, the verdict and what to
        do next. A hand leaves the bench only with its board written: a skipped write is no pass."""
        rh = run_hand_module()
        steps = {s["name"]: s for s in status["steps"]}
        measured = (steps["measure"].get("result") or {}).get("run")
        results = _plain(rh.results(Path(measured))) if measured else None
        held_out = (results or {}).get("accuracy") or {}
        write, check = steps["write"], steps["check"]
        failed, reason = status.get("failed_step"), status.get("reason")
        verdict = {"done": "pass", "stopped": "stopped"}.get(status["state"], "fail")
        missing = (steps["measure"].get("result") or {}).get("missing") or []
        if verdict == "pass" and write["state"] == "skipped":
            verdict = "not_written"
        warn_why = str(held_out.get("why") or "").rstrip(".") if held_out.get("verdict") == "warn" else None
        warned = f"Accepted with a warning: {warn_why}. Tell Diego before this hand ships." if warn_why else None
        if verdict == "pass":
            parts = []
            if missing:
                # TODO(decision): no re-run of the missing joints yet: the hand is set aside.
                parts.append(f"{len(missing)} joint{'s' if len(missing) > 1 else ''} not measured ({', '.join(missing)}; "
                             "they keep the model's range here and on the board): set this hand aside and tell Diego.")
            if warned:
                parts.append(warned)
            nxt = " ".join(parts) or "Results look fine: unplug the hand and take the next one."
        elif verdict == "not_written":
            why = str(write.get("reason") or "").removeprefix("the board was not written: ")
            nxt = f"Measured, but the board was not written: {why}. {WRITE_FIX}"
            if missing:
                nxt += (f" Also {len(missing)} joint{'s' if len(missing) > 1 else ''} not measured "
                        f"({', '.join(missing)}): set this hand aside and tell Diego.")
            if warn_why:
                nxt += f" The measurement was accepted with a warning: {warn_why}. Tell Diego before this hand ships."
        elif verdict == "stopped":
            nxt = (f"{stopped_as(status.get('stopped'))} during {steps[failed]['label'] if failed else 'the steps'}: "
                   "hand and plate torque off.")
            if failed == "write" and write.get("result") is not None:
                r = write["result"]
                nxt += (" The board write had begun and was left to end: "
                        + ("the board was written and read back as written." if r.get("written") and r.get("confirmed")
                           else "the board was written, but its read-back differs." if r.get("written")
                           else f"the board was not written ({r.get('reason')})."))
            nxt += " Run that step on its own, or the one button again."
        else:
            nxt = f"{steps[failed]['label']} failed: {str(reason).rstrip('.')}. " + NEXT.get(failed, "")
            if failed == "write" and (write.get("result") or {}).get("newer_on_board"):
                nxt += (" The board holds ranges measured later than this run: Write to board on its own can "
                        "replace them, after a warning.")
        return {"verdict": verdict, "failed_step": failed, "reason": reason, "next": nxt, "results": results,
                "missing": missing, "recorded": (steps["measure"].get("result") or {}).get("recorded") or [],
                "board": {**(write.get("result") or {}), "state": write["state"],
                          "reason": write.get("reason") or (write.get("result") or {}).get("reason")},
                "check": {**(check.get("result") or {}), "state": check["state"], "reason": check.get("reason")}}

    @router.get("/hand-chain")
    def hand_chain_state() -> dict:
        if measure.get("chain") is None:
            raise HTTPException(409, "this console has no hand to measure")
        return _plain(measure["chain"].status())

    @router.post("/hand-chain/start")
    def hand_chain_start(body: Operator | None = None) -> dict:
        """The one button for the connected hand, on the plate: calibrate, measure, write, check (~48 min:
        4 + 35 + 1 + 8, the console's CHAIN_MINUTES in rigHandsModel.ts).
        A Stop or E-STOP while it is being started refuses it: nothing moves."""
        from orca_ui.hand.hand_chain import StartStopped
        chain = measure.get("chain")
        if chain is None:
            raise HTTPException(409, "this console has no hand to measure")
        seen = operator_seen(body.operator if body else None)   # the operator's start: clears the E-STOPs before it
        stops = chain.stops()                      # a Stop or E-STOP from here on cancels this start
        hand_id = hand_to_measure()
        with rig_starting:                         # against the rig's one button starting meanwhile
            if reason := said(rig_user(*RUNS), "stop it first"):
                raise HTTPException(409, reason)
            manager = hand["service"].operation_manager
            if manager is not None and manager.active():
                raise HTTPException(409, "an operation is running: wait for it or stop it")
            require_run_dependencies()             # said now, not after the calibration
            if "t" not in table:
                turntable_connect(Connect(torque=False))
            clear_estop(seen)
            try:
                return _plain(chain.start(hand_id, stops=stops))
            except StartStopped as e:
                run_safe_off()
                raise HTTPException(409, f"{e}; hand and plate torque off") from e
            except RuntimeError as e:
                raise HTTPException(409, str(e)) from e

    @router.post("/hand-chain/stop")
    def hand_chain_stop() -> dict:
        """End the chain now: the running step ends (its run killed, its operation stopped), torque off."""
        if measure.get("chain") is not None:
            measure["chain"].stop("stopped")
        return hand_chain_state()

    # ---- the rig's one button (Calibrate the rig): cameras (identity, then focus tuned; the exposure is fixed)
    # -> light -> camera sweep and solve (1a) -> rotation sweep and solve (1b) -> save (the gate), each
    # what the operator does by hand on the page, run by orca_ui.hand.hand_chain's runner (no hand).
    def chain_camera(chain, fn, what: str):
        """fn(the camera service) for a rig step: StepFailed saying why it could not."""
        from orca_ui.hand.hand_chain import StepFailed
        chain.check_stop()
        try:
            return camera_call(fn)
        except HTTPException as e:
            chain.check_stop()
            raise StepFailed(f"{what}: {e.detail}") from e

    def chain_motor(chain, fn, what: str) -> dict:
        """fn(the turntable) with the torque held after it (a sweep's stop): StepFailed saying why it
        could not. fn passes abort=chain.stopped: a Stop or E-STOP ends the motion within a tick
        (orca_core's Turntable); the torque goes off on the stop (on_stop) and again when the step's
        sweep ends (its finally)."""
        from orca_ui.hand.hand_chain import StepFailed
        chain.check_stop()
        lease(True)
        try:
            return motor(fn)
        except HTTPException as e:
            chain.check_stop()
            raise StepFailed(f"{what}: {e.detail}") from e

    def end_sweep() -> None:
        release_turntable()

    def chain_turntable(chain):
        from orca_ui.hand.hand_chain import StepFailed
        if "t" not in table:
            try:
                turntable_connect(Connect(torque=False))
            except HTTPException as e:
                raise StepFailed(str(e.detail)) from e
        return table["t"]

    def chain_stills(chain) -> dict:
        """A still from every camera; the cameras checked again first when a capture was reopened
        (as the page's sweep does)."""
        def take(c):
            if not c.ok:
                c.preflight(None, write=True)
            return c.stills(after=time.monotonic())
        return chain_camera(chain, take, "the photos")

    def rig_cameras_step(chain) -> dict:
        """Which camera is which (the preflight with the tower's tiles, as Check cameras), then each
        camera's focus tuned on the tower (staged: in force once Save stores it in the rig's rig.yaml;
        the exposure is config.yaml's, fixed, never tuned), then the preflight again, the controls locked."""
        from visual_calibration.rig_config import RIG_LOCAL_UVC
        detector = preview_detector()
        chain.set_progress(phase="identify")
        chain_camera(chain, lambda c: c.preflight(detector, write=True), "the camera check")
        chain.set_progress(phase="tune")
        tuned = chain_camera(chain, lambda c: c.tune(detector, check=chain.check_stop), "tuning focus")
        table["staged_uvc"] = {c: {k: r[k] for k in RIG_LOCAL_UVC} for c, r in tuned.items() if r.get("tuned")} or None
        chain.set_progress(phase="lock")
        report = chain_camera(chain, lambda c: c.preflight(detector, write=True), "the camera check, tuned")
        return _plain({"identified_by": report.get("identified_by"), "indices": report.get("indices"),
                       "tiles": report.get("tiles"), "tuned": tuned,
                       # the tuner kept config.yaml's focus: its why (a fixed exposure is ok, no why;
                       # an older rig code's kept exposure has one)
                       "warnings": [f"camera {c}: {r[k]['why']}" for c, r in tuned.items() if r.get("tuned")
                                    for k in ("focus", "exposure")
                                    if not (r.get(k) or {}).get("ok", True) and r[k].get("why")]})

    def rig_light_step(chain) -> dict:
        """Every tile seen by both cameras: home, then every LIGHT_STRIDE-th stop, a still from each
        camera at each; per camera the tiles it found (with rig_check.MIN_TILE_CORNERS corners or
        more), those it never found, its tile brightness."""
        from orca_ui.hand.hand_chain import StepFailed
        from visual_calibration.rig_check import MIN_TILE_CORNERS
        from visual_calibration.uvc import frame_stats
        import cv2
        r, detector = rig_config(), preview_detector()
        stops = r.stops.angles[::LIGHT_STRIDE]
        chain_turntable(chain)
        chain.set_progress(phase="homing", stop=0, of=len(stops), angle=None)
        best: dict = {}
        light: dict = {}
        try:
            chain_motor(chain, lambda t: t.home(hold=True, abort=chain.stopped), "homing")
            for i, stop in enumerate(stops):
                chain.set_progress(phase="light", stop=i + 1, of=len(stops), angle=stop)
                chain_motor(chain, lambda t, a=stop: t.move(a, r.stops.settle_s, hold=True, abort=chain.stopped), f"turning to {stop:g}°")
                for cam, img in chain_stills(chain).items():
                    dets = detector.detect(img)
                    seen = best.setdefault(cam, {})
                    for d in dets:
                        seen[d.tile] = max(seen.get(d.tile, 0), len(d.ids))
                    st = frame_stats(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if img.ndim == 3 else img, dets, detector.obj)
                    light.setdefault(cam, []).append((st["brightness"], st["clipped"]) if dets else None)
        finally:
            end_sweep()
        letters = r.raw["calibration_object"].get("letters") or {}
        out = {}
        for cam, seen in sorted(best.items()):
            found = sorted(t for t, n in seen.items() if n >= MIN_TILE_CORNERS)
            missing = sorted(set(detector.obj.tiles) - set(found))
            lit = [x for x in light.get(cam, []) if x is not None]
            out[cam] = {"seen": found, "missing": missing, "missing_letters": sorted(letters.get(t, t) for t in missing),
                        "corners": dict(sorted(seen.items())),
                        "brightness": round(sum(b for b, _ in lit) / len(lit), 1) if lit else None,
                        "clipped": round(max(c for _, c in lit), 4) if lit else None}
        result = {"cameras": out, "stops": stops}
        bad = {c: v for c, v in out.items() if v["missing"]}
        if bad:
            raise StepFailed("not every tile is seen by both cameras: " + "; ".join(
                f"camera {c.upper()} finds no tile at all (the tower on the plate, in view?)" if not v["seen"]
                else f"camera {c.upper()} never finds {', '.join(v['missing_letters'])}" for c, v in bad.items()), result)
        return result

    def rig_sweep(chain, kind: str) -> dict:
        """The page's Run sweep, then Solve: a new session, the motor homed into its hard stop, a still
        from every camera at every stop, the torque off, the solve."""
        from orca_ui.hand.hand_chain import StepFailed
        session, _ = vc()
        r = rig_config()
        stops = r.stops.angles
        t = chain_turntable(chain)
        try:
            s = session.Session.create(sessions_dir(), kind)
        except HTTPException as e:
            raise StepFailed(str(e.detail)) from e
        if table.get("staged_uvc"):                # its photos are taken at these: they go into force with it
            s.meta["camera_controls"] = table["staged_uvc"]
            s._save()
        chain.set_progress(phase="homing", stop=0, of=len(stops), angle=None, session=s.id)
        try:
            chain_motor(chain, lambda t: t.home(hold=True, abort=chain.stopped), "homing")
            for i, stop in enumerate(stops):
                chain.set_progress(phase="photo", stop=i + 1, of=len(stops), angle=stop, session=s.id)
                chain_motor(chain, lambda t, a=stop: t.move(a, r.stops.settle_s, hold=True, abort=chain.stopped), f"turning to {stop:g}°")
                frames = chain_stills(chain)
                plate = t.peek_angle() if t.zero is not None else None
                if plate is not None and abs(plate - stop) > 2.0:
                    raise StepFailed(f"the plate is at {plate:.1f}°, not at the stop {stop:g}°", {"session": s.id})
                with lock:
                    for cam, img in frames.items():
                        try:
                            s.add_photo(img, stop, plate_deg=plate, camera=cam)
                        except ValueError as e:
                            raise StepFailed(f"camera {cam}: {e}", {"session": s.id}) from e
        finally:
            end_sweep()
        chain.set_progress(phase="solve", session=s.id)
        chain.check_stop()
        with lock:
            try:
                s.solve()
            except ImportError:
                raise
            except (ValueError, NotImplementedError) as e:
                raise StepFailed(f"the solve refused: {e}", {"session": s.id}) from e
            except Exception as e:                 # a bad photo set: said, not a bare traceback
                raise StepFailed(f"the solve failed: {type(e).__name__}: {e}", {"session": s.id}) from e
        res = s.result() or {}
        return _plain({"session": s.id, "photos": len(s.meta["photos"]), "corners": res.get("corners"),
                       "fit_px": (res.get("camera_fit" if kind == "camera" else "fit") or {}).get("reprojection_px"),
                       "warnings": [{k: w.get(k) for k in ("code", "severity", "message")}
                                    for w in res.get("warnings") or [] if isinstance(w, dict)]})

    def rig_save_step(chain) -> dict:
        """Save to rig through the gate: the tuned focus the sweeps were taken at into the
        rig's rig.yaml, then the rotation session applied (camera, axis, stops, lens and tile poses);
        blocked: nothing saved."""
        from orca_ui.hand.hand_chain import StepFailed
        sid = (chain.result("rotation_sweep") or {}).get("session")
        s = open_session(sid)
        try:
            saved = save_session(s, check=chain.check_stop)    # a Stop that came first: nothing saved
        except SaveBlocked as e:
            raise StepFailed(f"not saved: {e}", {"gate": e.gate, "session": sid}) from e
        except (ValueError, OSError) as e:          # RigConfigError is a ValueError
            raise StepFailed(f"not saved: {e}", {"session": sid}) from e
        return _plain({**saved, "session": sid, "camera_controls": s.meta.get("camera_controls")})

    def rig_chain_end(status: dict) -> None:
        """Torque off. Not saved: the tuned values are dropped and the cameras need a preflight again
        (which sets them back to the rig's own), as they may have been left anywhere in the tuning."""
        end_sweep()
        saved = any(st["name"] == "save" and st["state"] == "done" for st in status["steps"])
        table.pop("staged_uvc", None)
        if not saved and camera_service["cameras"] is not None:
            camera_service["cameras"].unverify()

    RIG_NEXT = {
        "cameras": "Check both cameras are plugged in, the tower on the plate in view of both and no camera app "
                   "(Logi Tune) open; then Calibrate the rig again.",
        "light": "Light the tower evenly, without glare on the tiles named; then Calibrate the rig again.",
        "camera_sweep": "Check the tower sits fully down on the connector and nothing blocks the plate; then "
                        "Calibrate the rig again.",
        "rotation_sweep": "Check the tower sits fully down on the connector and nothing blocks the plate; then "
                          "Calibrate the rig again.",
        "save": "The rig keeps its last calibration. Calibrate the rig again.",
    }

    def rig_folder_id() -> str | None:
        home = rig_config().home
        return os.path.basename(home) if home else None

    def rig_chain_summary(status: dict) -> dict:
        """What the end of the rig's one button shows: the verdict (saved, saved_with_warning,
        not_saved: the gate blocked, failed, stopped), what to do next, the gate, each step's numbers."""
        from visual_calibration.save_gate import gate
        steps = {st["name"]: st for st in status["steps"]}
        failed, reason = status.get("failed_step"), status.get("reason")
        save = steps["save"].get("result") or {}
        g = save.get("gate")
        sid = (steps["rotation_sweep"].get("result") or {}).get("session")
        if g is None and sid:
            try:
                g = gate(open_session(sid).result(), "rotation")
            except HTTPException:
                g = None
        if status["state"] == "stopped" and steps["save"]["state"] != "done":
            verdict = "stopped"
            nxt = (f"{stopped_as(status.get('stopped'))} during {steps[failed]['label'] if failed else 'the steps'}: "
                   "plate torque off, nothing saved. Calibrate the rig again.")
        elif status["state"] in ("done", "stopped"):         # stopped once saved: it is saved
            verdict = "saved_with_warning" if (g or {}).get("verdict") == "warn" else "saved"
            nxt = (f"Saved, with a warning: {'; '.join(g['warnings'])}. The rig is calibrated: mount the hand."
                   if verdict == "saved_with_warning" else "Saved: the rig is calibrated. Mount the hand.")
        elif failed == "save" and (g or {}).get("verdict") == "block":
            verdict = "not_saved"
            nxt = (f"Not saved: {'; '.join(g['blocks'])}. The rig keeps its last calibration. Check the light, "
                   "the focus and that the tower sits fully down, then Calibrate the rig again.")
        else:
            verdict = "failed"
            nxt = f"{steps[failed]['label']} failed: {str(reason).rstrip('.')}. " + RIG_NEXT.get(failed, "")
        retake = (g or {}).get("retake") or []
        if retake and verdict != "stopped":
            nxt += " Photos over 3 px (retake them if the fit is poor): " + ", ".join(p["photo"] for p in retake) + "."
        return _plain({"verdict": verdict, "failed_step": failed, "reason": reason, "next": nxt, "gate": g,
                       "rig": table.get("rig_id") or rig_folder_id(), "path": save.get("path"),
                       "camera_controls": save.get("camera_controls"),
                       "cameras": steps["cameras"].get("result"), "light": steps["light"].get("result"),
                       "camera_fit_px": (steps["camera_sweep"].get("result") or {}).get("fit_px"),
                       "fit_px": (steps["rotation_sweep"].get("result") or {}).get("fit_px"),
                       "retake": retake})

    from orca_ui.hand.hand_chain import HandChain
    router.stop_rig_chain = lambda why="stopped": rig_run["chain"].stop(why)   # E-STOP, shutdown: True if it ran

    def join_chains(timeout: float) -> bool:
        """Shutdown, after their stop: wait for both one buttons' threads (a save under way completes;
        after a stop none starts). True if both ended within `timeout` s."""
        deadline = time.monotonic() + timeout
        chains = [c for c in (rig_run["chain"], measure.get("chain")) if c is not None]
        return all(c.join(max(deadline - time.monotonic(), 0.0)) for c in chains)

    router.join_chains = join_chains
    rig_run["chain"] = router.rig_chain = HandChain(
        {"cameras": rig_cameras_step, "light": rig_light_step,
         "camera_sweep": lambda chain: rig_sweep(chain, "camera"),
         "rotation_sweep": lambda chain: rig_sweep(chain, "rotation"), "save": rig_save_step},
        on_stop=lambda why, release: end_sweep(),   # the plate's torque off now; the step ends at its next look
        summarize=rig_chain_summary, order=RIG_STEPS, labels=RIG_LABELS,
        on_end=rig_chain_end, name="rig chain")

    def rig_chain_refusal(*users: str) -> str | None:
        """Why the rig's one button may not start now: anyone using the rig (rig_user, or `users`),
        the hand moving."""
        return said(rig_user(*users), "wait until it ends or stop it") or hand["blocker"]()

    @router.get("/rig-chain")
    def rig_chain_state() -> dict:
        """The rig's one button: as /hand-chain ({state, started, ended, step, stopped, failed_step,
        reason, summary, steps}) with `progress`, how far the running step is."""
        return _plain(rig_run["chain"].status())

    @router.post("/rig-chain/start")
    def rig_chain_start(body: Operator | None = None) -> dict:
        """Calibrate the rig, the tower on the plate: cameras, light, 1a, 1b, save (a few minutes).
        A Stop or E-STOP while it is being started refuses it: nothing moves."""
        from orca_ui.hand.hand_chain import StartStopped
        chain = rig_run["chain"]
        seen = operator_seen(body.operator if body else None)   # the operator's start: clears the E-STOPs before it
        stops = chain.stops()                      # a Stop or E-STOP from here on cancels this start
        vc()
        from visual_calibration.rig_config import CALIBRATION_FILE, RigConfigError
        with rig_starting:
            if reason := rig_chain_refusal():      # refused here, it never kept a hand run from starting
                raise HTTPException(409, reason)
            rig_run["starting"] = True             # from here a hand run's start sees it...
            try:
                if reason := rig_chain_refusal(*(u for u in RIG_USERS if u != "rig_chain")):
                    raise HTTPException(409, reason)   # ...and this one sees a run that began meanwhile
                sessions_dir()                     # 409 when the rig has no id to keep its files under
                try:
                    rig_config().own_file(CALIBRATION_FILE)
                except RigConfigError as e:
                    raise HTTPException(409, str(e)) from e
                if "t" not in table:
                    turntable_connect(Connect(torque=False))
                clear_estop(seen)
                try:
                    return _plain(chain.start(None, stops=stops))
                except StartStopped as e:
                    end_sweep()
                    raise HTTPException(409, f"{e}; plate torque off") from e
                except RuntimeError as e:
                    raise HTTPException(409, str(e)) from e
            finally:
                rig_run["starting"] = False        # the chain runs (alive) or was refused

    @router.post("/rig-chain/stop")
    def rig_chain_stop_now() -> dict:
        """End the rig calibration now: the plate's torque off, the running step ends, nothing saved
        unless the save had already happened."""
        rig_run["chain"].stop("stopped")
        return rig_chain_state()

    def doctor_module():
        """visual_calibration.doctor, or None with an orca_core that has none."""
        _experiment_on_path()
        try:
            return importlib.import_module("visual_calibration.doctor")
        except ModuleNotFoundError as e:
            if e.name != "visual_calibration.doctor":
                raise
            return None

    @router.get("/doctor")
    async def doctor(checks: list[str] | None = Query(None)) -> dict:
        """What this computer has for the rig (visual_calibration.doctor.run): per check its name, status
        (ok, warn, error), detail and fix. The doctor reads the system's listings only, never opening a
        camera or a serial port, and runs off the event loop."""
        module = doctor_module()
        if module is None:
            raise HTTPException(404, f"doctor not available in this orca_core (no visual_calibration/doctor.py "
                                     f"in {EXPERIMENT})")
        try:
            rows = await asyncio.to_thread(module.run, checks)
        except ImportError:
            raise
        except ValueError as e:                    # a check it does not have
            raise HTTPException(400, str(e)) from e
        except Exception as e:
            raise HTTPException(500, f"the doctor failed: {type(e).__name__}: {e}") from e
        out = [{"name": str(r.get("name") or "?"),
                "status": r.get("status") if r.get("status") in ("ok", "warn", "error") else "warn",
                "detail": str(r.get("detail") or ""), "fix": r.get("fix") or None} for r in rows]
        return {"ok": all(r["status"] != "error" for r in out), "checks": out}

    return router

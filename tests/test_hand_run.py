"""Measure joint ranges: the rig's hand run as the console's child process (orca_ui.hand.hand_run),
over the mock hand and the mock rig. E-STOP must kill the whole run, not only its first process."""

import os
import socket
import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from orca_ui.api.visual_calibration import EXPERIMENT, _experiment_on_path
from orca_ui.mock import materialize_mock_model
from orca_ui.server import create_app
from orca_ui.settings import UiSettings

if not (EXPERIMENT / "hand_study" / "run_hand.py").is_file():
    pytest.skip(f"no hand study at {EXPERIMENT}", allow_module_level=True)

VC = "/api/visual-calibration"


def _wait_for(predicate, timeout=5.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return predicate()


def _free_port() -> int:
    """A port nothing listens on: the run must never reach a console other than this test's."""
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _console() -> TestClient:
    settings = UiSettings(config_path=materialize_mock_model(), mock=True, open_browser=False, port=_free_port())
    return TestClient(create_app(settings))


@pytest.fixture()
def client(monkeypatch, tmp_path):
    monkeypatch.setenv("ORCA_RIG_AUTODETECT", "0")
    monkeypatch.setenv("ORCA_FIRMWARE_REPO", str(tmp_path / "no-firmware"))
    with _console() as c:
        assert _wait_for(lambda: c.get("/api/status").json()["state"] == "connected")
        yield c


def _gone(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    return False


SLEEPER = [sys.executable, "-c", "import time; time.sleep(60)", "hand_study"]   # a run that never ends


def _fake_run(tmp_path, name: str, state: dict | None, fit: dict | None, exit_code: int = 0, say: str = "") -> list:
    """A command standing in for run_hand: announces a run folder holding `state` and `fit`, ends it
    as run_hand does (run_hand.finish: its verdict in run.yaml) unless it died before its night ran,
    then exits."""
    import json
    run = tmp_path / name
    (run / "night").mkdir(parents=True)
    (run / "run.yaml").write_text("hand: ser-0001\nprotocol: night_quick\ntag: t\n")
    (run / "night" / "t.json").write_text(json.dumps({"tag": "t", "steps": [
        {"name": "preflight", "kind": "preflight", "minutes": 1}, {"name": "N07-short", "kind": "ranges", "minutes": 1}]}))
    if state is not None:
        (run / "night" / "t.state.json").write_text(json.dumps(state))
    if fit is not None:
        (run / "proposed").mkdir()
        (run / "proposed" / "hardstops.json").write_text(json.dumps(fit))
    finish = (f"from hand_study import run_hand; run_hand.finish(pathlib.Path({str(run)!r}), {exit_code}); "
              if state is not None else "")
    return [sys.executable, "-c", f"import pathlib, sys; print('run {run}'); {finish}print({say!r}); sys.exit({exit_code})"]


def _hand_on_file(client) -> str:
    """The mock hand's folder in the run's hand store (orca_core keeps mock hands elsewhere)."""
    from orca_core import hand_store
    hand_id = client.get("/api/hand/info").json()["hand"]["id"]
    folder = hand_store.hand_dir(hand_id)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "hand.yaml").write_text(f"schema: 1\nid: {hand_id}\nmodel: orcahand-right\n")
    return hand_id


def test_measure_builds_the_run_for_the_connected_hand(client):
    """run_hand --dry through the console: the plate must be connected and both cameras proven first;
    the run is planned over the hand's ranges and lists its steps, nothing moves. No firmware
    checkout: no board write offered or accepted."""
    _experiment_on_path()
    from visual_calibration.hand_model import description_root
    if description_root() is None:
        pytest.skip("the run plans need orcahand_description (ORCAHAND_DESCRIPTION)")
    hand_id = _hand_on_file(client)
    assert client.get(f"{VC}/hand-run").json()["state"] == "idle"
    assert client.post(f"{VC}/hand-run/start", json={"dry": True}).status_code == 409      # no plate
    assert client.post(f"{VC}/turntable/connect", json={}).json()["mock"] is True
    started = client.post(f"{VC}/hand-run/start", json={"dry": True, "limit": 2}).json()
    assert started["state"] == "running" and started["hand"] == hand_id
    assert _wait_for(lambda: client.get(f"{VC}/hand-run").json()["state"] != "running", timeout=60)
    run = client.get(f"{VC}/hand-run").json()
    assert run["state"] == "ended", run["log_tail"]
    steps = [s["name"] for s in run["progress"]["steps"]]
    assert steps[:2] == ["preflight", "snapshot"] and steps[-3:] == ["N08-V", "ranges", "accuracy"]
    assert all(s["state"] == "todo" for s in run["progress"]["steps"]) and run["progress"]["eta_s"] > 0
    assert f"/runs/{hand_id}/" in run["run"] and run["run"].startswith(os.environ["ORCA_HOME"])
    assert client.get(f"{VC}/hand-run/results").json() == {"hand": hand_id, "latest": run["run"], "results": None}
    assert client.get(f"{VC}/hand-run/photo/b.jpg").status_code == 404
    pose = next(Path(run["run"]).glob("sessions/*-N00-baseline")) / "configs" / "zero"
    pose.mkdir(parents=True)
    (pose / "v180_b.jpg").write_bytes(b"\xff\xd8 a photo")
    assert client.get(f"{VC}/hand-run").json()["progress"]["photos"] == {"b": str((pose / "v180_b.jpg").relative_to(run["run"]))}
    assert client.get(f"{VC}/hand-run/photo/b.jpg").content == b"\xff\xd8 a photo"
    # The page's fit line: each solved pose's residual in the order taken, a suspect one as null.
    assert client.get(f"{VC}/hand-run").json()["progress"]["fits"] == []
    (pose / "est.json").write_text('{"rms_px": 0.61}')
    (pose / "meta.json").write_text('{"t0": 20}')
    first = pose.parent / "first"
    first.mkdir()
    (first / "est.json").write_text('{"rms_px": 4.2, "suspect": true}')
    (first / "meta.json").write_text('{"t0": 10}')
    assert client.get(f"{VC}/hand-run").json()["progress"]["fits"] == [None, 0.61]

    writer = client.get(f"{VC}/board-write").json()
    assert writer["available"] is False and "orca_firmware" in writer["reason"]
    assert client.post("/api/operation/board_write/start", json={"params": {}}).status_code == 409


def test_estop_kills_the_whole_hand_run_and_operations_wait_for_it(client, tmp_path):
    from orca_core import hand_store
    hand_run = client.app.state.visual.hand_run
    child = tmp_path / "child.pid"
    script = ("import os, subprocess, sys, time; "
              "p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); "
              f"open({str(child)!r}, 'w').write(' '.join([str(p.pid), os.environ['ORCA_HOME'], os.environ['ORCA_UI']])); "
              "time.sleep(60)")
    hand_run.start("ser-0001", command=[sys.executable, "-c", script])
    assert _wait_for(lambda: child.exists() and child.read_text())
    pid, orca_home, ui = child.read_text().split()
    grandchild = int(pid)
    # The run's environment: this ORCA_HOME, absolute (hand_study.run_hand.run_env), and this console.
    assert orca_home == str(hand_store.orca_home()) and os.path.isabs(orca_home)
    assert ui == f"http://127.0.0.1:{client.app.state.settings.port}"
    assert client.post(f"{VC}/hand-run/start", json={"dry": True}).status_code == 409
    # The run drives the hand: no operation may take it meanwhile.
    r = client.post("/api/operation/calibrate/start", json={"params": {}})
    assert r.status_code == 409 and "hand run" in r.json()["detail"]

    report = client.post("/api/estop").json()["report"]
    assert report["hand_run_stopped"] is True and report["torque_disabled"] is True
    assert not hand_run.alive()
    run = client.get(f"{VC}/hand-run").json()
    assert (run["state"], run["stopped"]) == ("stopped", "e-stop")

    def gone(pid):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        return False
    assert _wait_for(lambda: gone(grandchild), timeout=5)


def run_source(run: Path) -> str:
    """What a joint_ranges.yaml measured by `run` says measured it (hardstops.measured_by)."""
    _experiment_on_path()
    from hand_study import paths
    return f"camera rig {paths.run_info(run)['rig']}, run {run.name}, sessions t-N07-short, calibration q{run.name}"


def successful_run(hand_obj, roms: dict, state: dict | None = None) -> Path:
    """A measurement of the hand on this rig that ended (run_hand.finish) as `state` says, staging `roms`:
    successful by default, so they became its joint_ranges.yaml, named in the file's source as
    hardstops.measured_by names it."""
    import json
    from orca_core import hand_store
    _experiment_on_path()
    from hand_study import paths, run_hand
    run = paths.new_run(run_hand.the_rig(), hand_obj.hand_id, protocol="night_quick", tag="t")
    (run / "night").mkdir()
    (run / "night" / "t.json").write_text(json.dumps({"tag": "t", "steps": []}))
    (run / "night" / "t.state.json").write_text(json.dumps(state or {"state": "done", "done": {}}))
    (run / "proposed").mkdir()
    stops = {j: {"old": [-30.0, 30.0], "new": r, "n": 70, "rms": 1.0, "t_span": [0.0, 1.0], "identifiable": True}
             for j, r in roms.items()}
    stops["wrist"] = {"old": [-30.0, 30.0], "new": [-30.0, 30.0], "n": 70, "rms": 1.0, "t_span": [0.4, 0.5],
                      "identifiable": False}
    staged = hand_store.write_joint_ranges(run / "proposed", roms, source=run_source(run))
    (run / "proposed" / "hardstops.json").write_text(json.dumps({"n": 70, "min_span": 0.4, "stops": stops, "joint_ranges": {
        "path": str(Path(hand_obj.hand_dir) / "joint_ranges.yaml"), "staged": str(staged), "recorded": sorted(roms),
        "rejected": {}, "gone": []}}))
    from unittest import mock
    with mock.patch.object(hand_store, "hand_dir", lambda hand_id: Path(hand_obj.hand_dir)):   # a mock's folder
        run_hand.finish(run, 0)
    return run


def test_write_to_board_releases_the_port_writes_and_reads_back(client, monkeypatch, tmp_path):
    """With a firmware checkout: the hand lets go of its port, orca_core packs and writes, the board is
    read back, the hand reconnects. A refused push comes back with orca_core's reason, and when the
    board's ranges are newer, the operator's override goes through to orca_core."""
    from orca_core import board_push
    from orca_core.board_store import BoardIdentity
    hand = client.app.state.service.session.hand
    monkeypatch.setattr(type(hand), "board_hand_id", property(lambda self: "ser-0001"))
    monkeypatch.setattr(board_push, "firmware_tool", lambda: tmp_path / "cal_store.py")
    successful_run(hand, {"index_mcp": [-12.0, 95.5]})
    states, asked = [], []

    def push(h, replace_newer=False, with_file_ranges=False):
        assert with_file_ranges, "the rig's guarded write is the one that carries the file's ranges"
        states.append(client.get("/api/status").json()["state"])
        asked.append(replace_newer)
        return board_push.PushResult(False, "the joint ranges on the board were measured later",
                                     newer_on_board="2026-11-27T10:00:00+00:00")
    monkeypatch.setattr(board_push, "push_for_hand", push)

    def write(params=None) -> dict:
        assert client.post("/api/operation/board_write/start", json={"params": params or {}}).status_code == 200
        assert _wait_for(lambda: client.get("/api/operation").json()["operation"]["state"] in ("done", "error"))
        return client.get("/api/operation").json()["operation"]

    assert client.get(f"{VC}/board-write").json()["available"] is True
    op = write()
    assert op["result"]["written"] is False and "measured later" in op["result"]["reason"]
    assert op["result"]["newer_on_board"] == "2026-11-27T10:00:00+00:00" and asked == [False]
    assert states == ["maintenance"]
    assert _wait_for(lambda: client.get("/api/status").json()["state"] == "connected")
    write({"replace_newer": True})
    assert asked == [False, True], "the operator's explicit override, never on its own"
    assert _wait_for(lambda: client.get("/api/status").json()["state"] == "connected")

    monkeypatch.setattr(board_push, "push_for_hand",
                        lambda h, replace_newer=False, with_file_ranges=False: board_push.PushResult(True, sequence=4, size=300))
    held = board_push.BoardContents(BoardIdentity(side="right", hw_version=2, config=1, serial="ser-0001"), 4,
                                    {"measured_at": "2026-11-23T20:00:00", "joint_roms": {"index_mcp": [-12.0, 95.5]}})
    monkeypatch.setattr(board_push, "board_contents", lambda port: held)
    op = write()
    assert op["result"]["written"] and op["result"]["confirmed"] and op["result"]["hand"] == hand.hand_id
    assert op["result"]["board"]["ranges"] == ["index_mcp"] and op["result"]["board"]["sequence"] == 4
    assert _wait_for(lambda: client.get("/api/status").json()["state"] == "connected")


def test_a_run_is_done_only_when_it_recorded_the_ranges(client, tmp_path, monkeypatch):
    """Done: the night finished and this run's fit recorded the ranges; then the hand reconnects so
    they are in force. Anything else is failed, with why, and the hand stays as it is."""
    hand_run = client.app.state.visual.hand_run
    reconnects = []
    monkeypatch.setattr(client.app.state.service, "reconnect", lambda: reconnects.append(1))

    def ended(command) -> dict:
        hand_run.start("ser-0001", command=command)
        assert _wait_for(lambda: client.get(f"{VC}/hand-run").json()["state"] != "running")
        assert _wait_for(lambda: not hand_run.alive())
        return client.get(f"{VC}/hand-run").json()

    record = {"stops": {}, "joint_ranges": {"path": "/h/joint_ranges.yaml", "recorded": ["wrist"], "rejected": {},
                                            "gone": []}}
    done = ended(_fake_run(tmp_path, "done", {"state": "done", "done": {}}, record))
    assert (done["state"], done["reason"]) == ("done", None)
    assert _wait_for(lambda: reconnects == [1])
    nothing = {"stops": {}, "joint_ranges": {"path": None, "recorded": [], "rejected": {}, "gone": []}}
    none_measured = ended(_fake_run(tmp_path, "none", {"state": "done", "done": {}}, nothing, 1))
    assert none_measured["state"] == "failed" and "no range was recorded" in none_measured["reason"]
    # The ranges recorded, then the accuracy check died: failed, and it says the ranges are on file.
    late = ended(_fake_run(tmp_path, "late", {"state": "aborted", "done": {}, "error": "Abort('a solve worker died')"},
                           record, 1))
    assert late["state"] == "failed" and late["progress"]["recorded"] and "worker died" in late["reason"]
    cut = ended(_fake_run(tmp_path, "cut", {"state": "done", "done": {}, "cut_short": "N07-short"}, None, 1))
    assert cut["state"] == "failed" and cut["reason"] == "the run reached its deadline before N07-short"
    unrecorded = ended(_fake_run(tmp_path, "unrecorded", {"state": "done", "done": {}}, {"stops": {}}, 1))
    assert unrecorded["state"] == "failed" and "no range was recorded" in unrecorded["reason"]
    nonzero = ended(_fake_run(tmp_path, "nonzero", {"state": "done", "done": {}}, record, 1))
    assert (nonzero["state"], nonzero["reason"]) == ("failed", "the night exited with 1"), "one verdict: run_hand's"
    died = ended(_fake_run(tmp_path, "died", None, None, 3, say="ImportError: no torch"))
    assert (died["state"], died["reason"]) == ("failed", "ImportError: no torch")
    assert reconnects == [1]


def test_stop_ends_the_run_and_the_rig_steps_wait_for_it(client):
    hand_run = client.app.state.visual.hand_run
    hand_run.start("ser-0001", command=SLEEPER)
    pid = hand_run.status()["pid"]
    for path in ("/sessions", "/turntable/park", "/turntable/calibrate", "/live-fit/reset", "/rig-check"):
        r = client.post(VC + path, json={})
        assert r.status_code == 409 and "hand run is measuring" in r.json()["detail"], path
    run = client.post(f"{VC}/hand-run/stop").json()
    assert (run["state"], run["stopped"]) == ("stopped", "stopped") and _wait_for(lambda: _gone(pid))
    assert client.post(f"{VC}/sessions", json={}).status_code != 409


def _plate_through(client, monkeypatch):
    """hand_study's Turntable (the run's plate) talking to this console."""
    _experiment_on_path()
    from hand_study import hw

    def call(path, body=None, timeout=120.0):
        r = client.get("/api" + path) if body is None else client.post("/api" + path, json=body)
        if r.status_code >= 400:
            raise hw.ApiError(f"{path}: {r.status_code} {r.text}")
        return r.json()
    monkeypatch.setattr(hw, "call", call)
    assert client.post(f"{VC}/turntable/connect", json={}).status_code == 200
    assert client.post(f"{VC}/turntable/home").status_code == 200
    return hw.Turntable(), lambda: client.get(f"{VC}/turntable").json()["torque"]


def test_a_hand_run_holds_the_plate_until_its_lease_runs_out_or_it_ends(client, monkeypatch):
    """A hand run's moves hold the torque through the photo (turntable.yaml's hold_after_move stays
    false: a move that does not ask releases). The moves stop coming (the run hung, or was killed
    outright from a terminal): the lease runs out and the watchdog drops it. Its end (collect's
    off()), or a run ending on its own (the console's safe_off), drops it at once."""
    from orca_ui.api import visual_calibration as vc
    plate, torque = _plate_through(client, monkeypatch)
    assert not client.post(f"{VC}/turntable/move", json={"angle": 10}).json()["torque"]
    monkeypatch.setattr(vc, "HOLD_LEASE_S", 0.5)
    assert plate.move(30.0)["torque"]
    assert _wait_for(lambda: not torque(), timeout=5)
    monkeypatch.setattr(vc, "HOLD_LEASE_S", 60.0)                  # from here only a release drops it
    assert plate.move(45.0)["torque"]
    plate.off()
    assert not torque()
    hand_run = client.app.state.visual.hand_run
    hand_run.start("ser-0001", command=[sys.executable, "-c", "import time; time.sleep(1.5)", "hand_study"])
    assert plate.move(60.0)["torque"]
    assert _wait_for(lambda: not hand_run.alive(), timeout=10) and _wait_for(hand_run.settled, timeout=10)
    assert not torque()
    assert "holding the plate" not in client.post(f"{VC}/rig-check").text      # the lease ended with it


def test_a_hand_run_s_plate_moves_at_its_own_speed_and_wait(client, monkeypatch):
    """A hand run sends its own plate speed and wait (config.yaml hand_study: 30°/s, no wait); a move
    that sends none keeps turntable.yaml's speed and the rig sweep's stops.settle_s."""
    plate, torque = _plate_through(client, monkeypatch)
    from hand_study import hw
    from visual_calibration import turntable as tt
    seen, move = [], tt.Turntable.move

    ups = []

    def spy(self, angle, settle_s=0.0, hold=None, abort=None, speed_deg_s=None, approach_up=True):
        seen.append((round(angle, 3), settle_s, speed_deg_s))
        ups.append(approach_up)
        return move(self, angle, settle_s, hold=hold, abort=abort, speed_deg_s=speed_deg_s, approach_up=approach_up)
    monkeypatch.setattr(tt.Turntable, "move", spy)
    run_plate = hw.Turntable(**hw.hand_run_plate({"plate_speed_deg_s": 30.0, "plate_settle_s": 0.0}))
    assert run_plate.move(30.0)["torque"]
    assert seen and all(s[1:] == (0.0, 30.0) for s in seen)
    assert len(ups) > 1 and ups[-1] is True and not any(ups[:-1])      # only the last step ends turning up
    seen.clear()
    assert client.post(f"{VC}/turntable/move", json={"angle": 20, "approach_up": "no"}).status_code == 422
    assert client.post(f"{VC}/turntable/move", json={"angle": 10}).status_code == 200
    from visual_calibration.rig_config import RigConfig
    assert seen == [(10.0, RigConfig.load().stops.settle_s, None)]
    assert client.post(f"{VC}/turntable/move", json={"angle": 20, "speed_deg_s": 90}).status_code == 422
    assert client.post(f"{VC}/turntable/move", json={"angle": 20, "speed_deg_s": True}).status_code == 422
    assert client.post(f"{VC}/turntable/move", json={"angle": 20, "settle_s": "1"}).status_code == 422
    plate.off()
    assert not torque()


@pytest.mark.parametrize("body,ok", [
    ({"speed_deg_s": 45}, True), ({"speed_deg_s": 45.0}, True), ({"speed_deg_s": 0.5}, True),
    ({"speed_deg_s": 45.01}, False), ({"speed_deg_s": 0}, False), ({"speed_deg_s": -1}, False),
    ({"speed_deg_s": True}, False), ({"speed_deg_s": "30"}, False),
    ({"settle_s": 0}, True), ({"settle_s": 10}, True), ({"settle_s": 10.01}, False), ({"settle_s": -0.1}, False),
    ({"settle_s": True}, False), ({"settle_s": "1"}, False)])
def test_a_plate_move_s_speed_and_wait_are_numbers_within_their_limits(body, ok):
    """At their edges (45°/s at most, a wait of 0-10 s), and strict: true or "30" are refused, not read as 1 or 30."""
    from pydantic import ValidationError
    from orca_ui.api.visual_calibration import Move
    if ok:
        Move(angle=10, **body)
    else:
        with pytest.raises(ValidationError):
            Move(angle=10, **body)


@pytest.mark.parametrize("how", ["stop", "e-stop"])
def test_stop_and_estop_release_a_hand_run_s_held_plate(client, monkeypatch, how):
    from orca_ui.api import visual_calibration as vc
    monkeypatch.setattr(vc, "HOLD_LEASE_S", 60.0)
    plate, torque = _plate_through(client, monkeypatch)
    hand_run = client.app.state.visual.hand_run
    hand_run.start("ser-0001", command=SLEEPER)
    assert plate.move(30.0)["torque"]
    if how == "stop":
        assert client.post(f"{VC}/hand-run/stop").json()["stopped"] == "stopped"
    else:
        assert client.post("/api/estop").json()["report"]["turntable_released"] is True
    assert not hand_run.alive() and not torque()


def test_estop_latches_the_plate_until_the_operator_starts_or_moves_it(client, monkeypatch):
    """A held move whose request was in flight when E-STOP landed (past its checks, not yet at the
    turntable's lock) turned the torque back on after the release and held the plate up to the lease;
    a run started from a terminal (not the console's child, so not killed) kept posting held moves.
    E-STOP latches the plate first: the move in flight, a run's next moves and night.py's automatic
    home are refused until the operator starts something or moves the plate on the page."""
    import threading

    from orca_ui.api import visual_calibration as vc
    monkeypatch.setattr(vc, "HOLD_LEASE_S", 60.0)
    plate, torque = _plate_through(client, monkeypatch)
    state = lambda: client.get(f"{VC}/turntable").json()
    assert plate.move(30.0)["torque"]                                  # the run holds its stop
    from visual_calibration.rig_config import RigConfig
    load, gate, entered = RigConfig.load, threading.Event(), threading.Event()

    def in_flight(*a, **k):                                            # the move's handler, before the lock
        if any(f.f_code.co_name == "turntable_move" for f in _frames()) and not entered.is_set():
            entered.set()
            gate.wait(10)
        return load(*a, **k)
    monkeypatch.setattr(RigConfig, "load", in_flight)
    out = {}
    w = threading.Thread(target=lambda: out.update(r=client.post(f"{VC}/turntable/move", json={"angle": 45, "hold": True})))
    w.start()
    assert entered.wait(10)
    assert client.post("/api/estop").json()["report"]["turntable_released"] is True
    gate.set()
    w.join(10)
    assert out["r"].status_code == 409 and "E-STOP is active" in out["r"].json()["detail"]
    assert not torque() and abs(state()["angle"] - 30.0) < 0.5 and state()["estopped"] is True
    for path, body in (("move", {"angle": 60, "hold": True}), ("home", {}), ("park", None),
                       ("connect", {"torque": True})):              # a run's moves, night.py's home
        r = client.post(f"{VC}/turntable/{path}", json=body)
        assert r.status_code == 409 and "E-STOP is active" in r.json()["detail"], path
    assert not torque() and "holding the plate" not in client.post(f"{VC}/rig-check").text   # no lease left
    r = client.post(f"{VC}/turntable/move", json={"angle": 40, "operator": state()["estop_count"]})   # the page's manual move
    assert r.status_code == 200 and r.json()["estopped"] is False and not r.json()["torque"]
    assert plate.move(50.0)["torque"]                                  # a run's held moves work again
    client.post("/api/estop")
    _hand_on_file(client)
    client.app.state.visual.run_command = lambda check_of: SLEEPER
    hand_run = client.app.state.visual.hand_run
    try:
        assert client.post(f"{VC}/hand-run/start", json={"dry": True}).status_code == 200   # a start clears it
        assert state()["estopped"] is False and plate.move(60.0)["torque"]
    finally:
        hand_run.stop()


def test_a_click_from_before_an_estop_never_clears_it(client, monkeypatch):
    """The page's sweep and capture check the cameras and make a session between the click and their
    first move: an E-STOP pressed meanwhile was cleared by that move, and the sweep went on. A click
    sends the E-STOP count the page saw; one pressed after it refuses the click, latch kept."""
    plate, torque = _plate_through(client, monkeypatch)
    state = lambda: client.get(f"{VC}/turntable").json()
    seen = state()["estop_count"]                                      # the click
    client.post("/api/estop")                                          # during the camera check
    assert state()["estop_count"] == seen + 1
    for path, body in (("home", {"hold": True}), ("move", {"angle": 30, "hold": True}), ("park", {}),
                       ("connect", {})):
        r = client.post(f"{VC}/turntable/{path}", json={**body, "operator": seen})
        assert r.status_code == 409 and "E-STOP was pressed after this click" in r.json()["detail"], path
    _hand_on_file(client)
    client.app.state.visual.run_command = lambda check_of: SLEEPER
    r = client.post(f"{VC}/hand-run/start", json={"dry": True, "operator": seen})
    assert r.status_code == 409 and "after this click" in r.json()["detail"]
    r = client.post(f"{VC}/rig-chain/start", json={"operator": seen})
    assert r.status_code == 409 and "after this click" in r.json()["detail"]
    r = client.post(f"{VC}/hand-chain/start", json={"operator": seen})
    assert r.status_code == 409 and "after this click" in r.json()["detail"]
    assert state()["estopped"] and not torque()
    assert client.post(f"{VC}/turntable/move", json={"angle": 30, "operator": True}).status_code == 422   # a count
    r = client.post(f"{VC}/turntable/move", json={"angle": 30, "hold": True, "operator": seen + 1})   # a new click
    assert r.status_code == 200 and r.json()["torque"] and not state()["estopped"]


def _frames():
    f = sys._getframe(1)
    while f is not None:
        yield f
        f = f.f_back


def _check_hooked(client, monkeypatch, during):
    """A rig check whose stills run `during()` first (the check's own numbers faked)."""
    _experiment_on_path()
    from visual_calibration import rig_check
    from visual_calibration.rig_cameras import RigCameras
    monkeypatch.setattr(rig_check, "saved_cameras", lambda rig, calibration=None: (("a", "b"), {}, {}))
    monkeypatch.setattr(rig_check, "check_frames", lambda rig, frames, detector, now=None: {
        "at": "2026-11-26T10:00:00", "rotation_deg": 0.0, "translation_mm": 0.0, "reprojection_px": {}})
    stills = RigCameras.stills

    def hooked(self, after=None):
        during()
        return stills(self, after)
    monkeypatch.setattr(RigCameras, "stills", hooked)
    return rig_check


def test_a_rig_check_started_during_a_runs_preflight_stops_the_run_starting(client, monkeypatch):
    """The run's start checks for a rig check once more under its start lock: a check that began
    while the run's camera preflight ran (after the run's first look) keeps the run from starting.
    The check holds at its photos until the run's start has answered."""
    import threading
    _hand_on_file(client)
    client.post(f"{VC}/turntable/connect", json={})
    assert client.post(f"{VC}/cameras/preflight", json={"tiles": False}).status_code == 200   # the check needs none
    at_photos, go = threading.Event(), threading.Event()

    def during():
        at_photos.set()
        go.wait(30)
    _check_hooked(client, monkeypatch, during)
    from visual_calibration.rig_cameras import RigCameras
    result, preflight = {}, RigCameras.preflight

    def run_preflight(self, detector=None, write=True):
        if "thread" not in result:                         # the run's preflight: a check begins now
            result["thread"] = threading.Thread(target=lambda: result.update(check=client.post(f"{VC}/rig-check")))
            result["thread"].start()
            assert at_photos.wait(10)
        return preflight(self, detector, write)
    monkeypatch.setattr(RigCameras, "preflight", run_preflight)
    try:
        r = client.post(f"{VC}/hand-run/start", json={"dry": True, "limit": 2})
    finally:
        go.set()
        result["thread"].join(10)
    assert r.status_code == 409 and "rig check is taking its photos" in r.json()["detail"], r.text
    assert client.get(f"{VC}/hand-run").json()["state"] == "idle" and result["check"].status_code == 200


def test_a_rig_check_drops_its_photos_when_a_run_started_during_them(client, monkeypatch):
    hand_run = client.app.state.visual.hand_run
    rig_check = _check_hooked(client, monkeypatch, lambda: hand_run.alive() or hand_run.start("ser-0001", command=SLEEPER))
    r = client.post(f"{VC}/rig-check")
    assert r.status_code == 409 and "began during the check's photos" in r.json()["detail"]
    from visual_calibration.rig_config import RigConfig
    assert rig_check.history(RigConfig.load()) == []                       # nothing kept
    pid = hand_run.status()["pid"]
    client.post(f"{VC}/hand-run/stop")
    assert _wait_for(lambda: _gone(pid))


def test_the_console_ends_its_run_when_it_shuts_down_and_kills_one_left_behind(monkeypatch, tmp_path):
    """Shut down: the run dies with the console. Crashed: the next console kills the group it recorded."""
    import json
    import subprocess
    from orca_ui.home import ui_home
    monkeypatch.setenv("ORCA_RIG_AUTODETECT", "0")
    with _console() as c:
        c.app.state.visual.hand_run.start("ser-0001", command=SLEEPER)
        pid = c.app.state.visual.hand_run.status()["pid"]
        record = ui_home() / "visual_calibration" / "hand_runs" / "active.json"
        assert json.loads(record.read_text())["pgid"] == pid
    assert _wait_for(lambda: _gone(pid)) and not record.exists()

    left = subprocess.Popen(SLEEPER, start_new_session=True)
    entry = {"pgid": left.pid, "hand": "ser-0001", "command": SLEEPER, "started": time.time(), "console": pid}
    record.write_text(json.dumps(entry))
    with _console():
        assert left.wait(timeout=5) == -9 and not record.exists()


def test_a_starting_console_leaves_a_run_alone_that_is_not_its_to_end(monkeypatch):
    """A second console on the same ORCA_HOME while the first still measures; a record whose group is
    now another program (its command or start time differ); a malformed record: nothing is killed and
    the console starts."""
    import json
    import subprocess
    from orca_ui.home import ui_home
    monkeypatch.setenv("ORCA_RIG_AUTODETECT", "0")
    record = ui_home() / "visual_calibration" / "hand_runs" / "active.json"
    record.parent.mkdir(parents=True, exist_ok=True)
    console = subprocess.Popen(SLEEPER)                           # the first console, still running
    run = subprocess.Popen(SLEEPER, start_new_session=True)
    try:
        record.write_text(json.dumps({"pgid": run.pid, "command": SLEEPER, "started": time.time(),
                                      "console": console.pid}))
        with _console():
            assert run.poll() is None and record.exists()
        console.kill()
        console.wait()
        for entry in ({"pgid": run.pid, "command": SLEEPER, "started": time.time() - 3600},   # started earlier
                      {"pgid": run.pid, "command": ["python", "-m", "other"], "started": time.time()}):
            record.write_text(json.dumps(entry))
            with _console():
                assert run.poll() is None and not record.exists()
        record.write_text("{not json")
        with _console() as c:
            assert c.get(f"{VC}/hand-run").json()["state"] == "idle" and run.poll() is None
    finally:
        for p in (console, run):
            p.kill()
            p.wait()


def test_a_start_finishing_between_alive_s_two_reads_is_still_seen(tmp_path):
    """A start sets its process, then clears `_starting`: alive() must read them in the other order,
    or a check landing between the two (the rig chain's start) sees neither and starts beside the run."""
    import subprocess
    from orca_ui.hand.hand_run import HandRun
    live = subprocess.Popen(SLEEPER)

    class Racing(HandRun):
        @property
        def _proc(self):
            got = self.__dict__.get("proc")
            if self.__dict__.get("starting"):      # the start completes right after this read
                self.__dict__.update(proc=live, starting=False)
            return got

        @_proc.setter
        def _proc(self, value):
            self.__dict__["proc"] = value

        @property
        def _starting(self):
            return self.__dict__.get("starting", False)

        @_starting.setter
        def _starting(self, value):
            self.__dict__["starting"] = value
    try:
        run = Racing(tmp_path, "http://127.0.0.1:1", lambda: tmp_path, safe_off=lambda: None)
        run._starting = True
        assert run.alive() and run.alive(), "being started, then running: never neither"
    finally:
        live.kill()
        live.wait()


def test_a_stop_during_the_camera_check_cancels_the_start(client, monkeypatch):
    _experiment_on_path()
    from visual_calibration.rig_cameras import RigCameras
    _hand_on_file(client)
    assert client.post(f"{VC}/turntable/connect", json={}).status_code == 200

    def preflight(cams, detector=None, write=True):
        client.app.state.service.estop()                          # E-STOP pressed while the cameras are checked
        return {"indices": {"a": 0, "b": 1}}
    monkeypatch.setattr(RigCameras, "preflight", preflight)
    r = client.post(f"{VC}/hand-run/start", json={"dry": True})
    assert r.status_code == 409 and "was not started" in r.json()["detail"]
    assert client.get(f"{VC}/hand-run").json()["state"] == "idle"
    assert client.get(f"{VC}/turntable").json()["estopped"] is True     # the start it cancelled cleared nothing


def test_a_run_this_python_cannot_run_is_refused_before_the_cameras_open(client, monkeypatch):
    """A run whose segmenter or solves cannot load here: 503 naming what is missing and the fix,
    and the cameras are never opened for it (a dry run needs none of it)."""
    from orca_ui.api import visual_calibration
    _experiment_on_path()
    from visual_calibration.rig_cameras import RigCameras
    _hand_on_file(client)
    assert client.post(f"{VC}/turntable/connect", json={}).status_code == 200
    opened = []
    monkeypatch.setattr(RigCameras, "preflight", lambda *a, **k: opened.append(1))
    monkeypatch.setattr(visual_calibration, "rig_dependencies", lambda: ("numpy", "no_such_torch"))
    r = client.post(f"{VC}/hand-run/start", json={})
    assert r.status_code == 503 and r.headers["x-orca-missing"] == "no_such_torch"
    assert "no_such_torch" in r.json()["detail"] and "rig extra" in r.json()["detail"]
    assert opened == [] and client.get(f"{VC}/hand-run").json()["state"] == "idle"


def test_results_name_their_run(client):
    """The newest measured run of the connected hand, named, beside the newest run at all."""
    import json
    _experiment_on_path()
    from hand_study import paths, run_hand
    hand_id = _hand_on_file(client)
    assert client.get(f"{VC}/hand-run/results").json() == {"hand": hand_id, "latest": None, "results": None}
    measured = paths.new_run(run_hand.the_rig(), hand_id, protocol="night_quick")
    (measured / "proposed").mkdir()
    stops = {"index_mcp": {"old": [-20.0, 100.0], "new": [-15.0, 95.0], "n": 70, "dropped": 2, "t_span": [0.0, 1.0],
                           "identifiable": True, "fit": [-15.0, 95.0], "rms": 1.2},
             "wrist": {"old": [-30.0, 30.0], "new": [-30.0, 30.0], "n": 70, "dropped": 0, "t_span": [0.4, 0.5],
                       "identifiable": False, "fit": [-28.0, 33.0], "rms": 0.9}}
    (measured / "proposed" / "hardstops.json").write_text(json.dumps({
        "run": "q1", "n": 70, "min_span": 0.4, "stops": stops,
        "joint_ranges": {"path": "/h/joint_ranges.yaml", "recorded": ["index_mcp"], "rejected": {}, "gone": ["ring_mcp"]}}))
    newer = paths.new_run(run_hand.the_rig(), hand_id, protocol="night_quick")
    r = client.get(f"{VC}/hand-run/results").json()
    assert r["latest"] == str(newer) and r["results"]["run"] == str(measured)
    joints = r["results"]["joints"]
    assert joints["index_mcp"]["measured"] and not joints["wrist"]["measured"] and r["results"]["gone"] == ["ring_mcp"]


def test_no_board_write_with_an_orca_core_that_cannot_keep_the_ranges(client, monkeypatch, tmp_path):
    from orca_core import board_push
    monkeypatch.setattr(board_push, "firmware_tool", lambda: tmp_path / "cal_store.py")
    monkeypatch.delattr(board_push, "board_contents")
    writer = client.get(f"{VC}/board-write").json()
    assert writer["available"] is False and "can't keep the measured ranges on the board" in writer["reason"]


def test_only_a_successful_run_s_ranges_are_written(client, monkeypatch, tmp_path):
    """The manual Write to board refuses ranges that a successful measurement of this hand did not record;
    with no measured ranges on this computer it writes the calibration only."""
    from orca_core import board_push, hand_store
    hand = client.app.state.service.session.hand
    monkeypatch.setattr(type(hand), "board_hand_id", property(lambda self: "ser-0001"))
    monkeypatch.setattr(board_push, "firmware_tool", lambda: tmp_path / "cal_store.py")

    def start():
        return client.post("/api/operation/board_write/start", json={"params": {}})
    monkeypatch.setattr(board_push, "push_for_hand", lambda h, replace_newer=False, with_file_ranges=False: board_push.PushResult(False, "x"))
    assert client.get(f"{VC}/board-write").json()["allowed"] is True, "no ranges here: the calibration only"
    assert start().status_code == 200
    assert _wait_for(lambda: client.get("/api/operation").json()["operation"]["state"] in ("done", "error"))
    assert _wait_for(lambda: client.get("/api/status").json()["state"] == "connected")
    hand_store.write_joint_ranges(hand.hand_dir, {"index_mcp": [-12.0, 95.5]}, source="by hand")
    assert "not measured by a run on a camera rig" in start().json()["detail"]
    failed = successful_run(hand, {"index_mcp": [-12.0, 95.5]}, state={"state": "aborted", "error": "x", "done": {}})
    assert "not measured by a run on a camera rig" in start().json()["detail"], "a failed run's ranges stay staged"
    hand_store.write_joint_ranges(hand.hand_dir, {"index_mcp": [-12.0, 95.5]}, source=run_source(failed))
    r = start()
    assert r.status_code == 409 and f"{failed.name}, did not succeed" in r.json()["detail"]
    successful_run(hand, {"index_mcp": [-12.0, 95.5]})
    assert client.get(f"{VC}/board-write").json()["allowed"] is True
    assert start().status_code == 200


def test_the_write_step_says_what_the_board_held_when_last_read(client, monkeypatch, tmp_path):
    """Never asked again (the hand holds its port): what it said at connect, beside the file's date."""
    from orca_core import board_push
    hand = client.app.state.service.session.hand
    kind = type(hand)
    monkeypatch.setattr(kind, "board_hand_id", property(lambda self: "ser-0001"))
    monkeypatch.setattr(board_push, "firmware_tool", lambda: tmp_path / "cal_store.py")
    monkeypatch.setattr(board_push, "board_contents", lambda *a: pytest.fail("the board was asked"))
    held = {"known": False, "ranges": None, "source": None}
    monkeypatch.setattr(kind, "board_store_known", property(lambda self: held["known"]), raising=False)
    monkeypatch.setattr(kind, "board_store_source", property(lambda self: held["source"]), raising=False)
    monkeypatch.setattr(kind, "board_joint_ranges", property(lambda self: held["ranges"]), raising=False)
    successful_run(hand, {"index_mcp": [-12.0, 95.5]})
    board = client.get(f"{VC}/board-write").json()["board"]
    assert board["known"] is False and board["file_ranges"] == ["index_mcp"]
    held["known"] = True
    board = client.get(f"{VC}/board-write").json()["board"]
    assert board["known"] and board["ranges"] == [] and board["ranges_measured_at"] is None
    held["ranges"] = {"measured_at": "2020-01-01T00:00:00+00:00", "joint_roms": {"wrist": [-30.0, 30.0]}}
    board = client.get(f"{VC}/board-write").json()["board"]
    assert board["ranges"] == ["wrist"] and board["newer_than_file"] is False
    dates = {"measured_at": "2020-01-01T00:00:00+00:00", "chosen_at": "2020-01-01T00:00:00+00:00", "how": None}
    ranges = {"in_force": "board", "computer": dates, "board": dates}      # orca_core: the board's chosen later
    monkeypatch.setattr(kind, "units_info", property(lambda self: {"ranges": ranges}), raising=False)
    board = client.get(f"{VC}/board-write").json()["board"]
    assert board["newer_than_file"] is True and board["ranges_chosen_at"] == "2020-01-01T00:00:00+00:00"
    ranges["in_force"] = "computer"
    assert client.get(f"{VC}/board-write").json()["board"]["newer_than_file"] is False
    # Where that is known from, for the line under the button: read at connect, the copy last read, unreadable.
    assert (board["source"], board["copy_from"]) == (None, None)
    for source in ({"source": "connect", "copy_from": None}, {"source": "written", "copy_from": None},
                   {"source": "copy", "copy_from": "2026-11-20T09:30:00+01:00"},
                   {"source": "unreadable", "copy_from": "2026-11-20T09:30:00+01:00"},
                   {"source": "unreadable", "copy_from": None}):
        held["source"] = source
        board = client.get(f"{VC}/board-write").json()["board"]
        assert (board["source"], board["copy_from"]) == (source["source"], source["copy_from"])
    held["known"] = False
    assert client.get(f"{VC}/board-write").json()["board"]["source"] is None

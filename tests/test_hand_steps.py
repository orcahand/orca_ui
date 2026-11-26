"""The assemblers' one button (orca_ui.hand.hand_chain): calibrate, measure, write, check, each the
console's own step, in order; a failed or stopped step ends the chain there. With it: only a successful
measurement's ranges are written to the board, and the camera check on its own."""

import json
import sys
import threading
import time
from pathlib import Path

import pytest

from orca_ui.api.visual_calibration import EXPERIMENT, _experiment_on_path
from orca_ui.hand.hand_chain import ChainStopped, HandChain, StepFailed, StepSkipped

if not (EXPERIMENT / "hand_study" / "run_hand.py").is_file():
    pytest.skip(f"no hand study at {EXPERIMENT}", allow_module_level=True)

from tests.test_hand_run import VC, _console, _wait_for, successful_run  # noqa: E402


# ---- the chain on its own

def _chain(steps: dict, stops: list | None = None) -> HandChain:
    return HandChain(steps, on_stop=lambda why, release: (stops if stops is not None else []).append((why, release)),
                     summarize=lambda status: {"seen": [s["state"] for s in status["steps"]]})


def _ended(chain: HandChain) -> dict:
    assert _wait_for(lambda: chain.status().get("ended") is not None)
    return chain.status()


def test_the_steps_run_in_order_and_a_skipped_one_does_not_stop_them():
    ran = []

    def step(name):
        def run(chain):
            ran.append(name)
            if name == "write":
                raise StepSkipped("no firmware checkout")
            return {"name": name}
        return run
    chain = _chain({n: step(n) for n in ("calibrate", "measure", "write", "check")})
    chain.start("ser-0001")
    end = _ended(chain)
    assert ran == ["calibrate", "measure", "write", "check"] and end["state"] == "done"
    assert [s["state"] for s in end["steps"]] == ["done", "done", "skipped", "done"]
    assert end["steps"][2]["reason"] == "no firmware checkout" and chain.result("check") == {"name": "check"}
    assert end["summary"] == {"seen": ["done", "done", "skipped", "done"]}


def test_a_failed_step_ends_the_chain_saying_which_and_why():
    ran = []

    def measure(chain):
        ran.append("measure")
        raise StepFailed("a solve worker died", {"run": "/r"})
    chain = _chain({"calibrate": lambda c: ran.append("calibrate"), "measure": measure,
                    "write": lambda c: ran.append("write"), "check": lambda c: ran.append("check")})
    chain.start("ser-0001")
    end = _ended(chain)
    assert ran == ["calibrate", "measure"]
    assert (end["state"], end["failed_step"], end["reason"]) == ("failed", "measure", "a solve worker died")
    assert [s["state"] for s in end["steps"]] == ["done", "failed", "todo", "todo"]
    assert end["steps"][1]["result"] == {"run": "/r"}, "what the failed step did"


def test_stop_ends_the_running_step_and_no_further_one_starts():
    stops, started = [], threading.Event()

    def calibrate(chain):
        started.set()
        chain.wait(lambda: False, "never")
    chain = _chain({"calibrate": calibrate, "measure": lambda c: pytest.fail("ran after a stop")}, stops)
    chain.order = ("calibrate", "measure")
    chain.start("ser-0001")
    assert started.wait(5) and chain.alive()
    with pytest.raises(RuntimeError, match="already running"):
        chain.start("ser-0001")
    assert chain.stop("e-stop", release=False) and stops == [("e-stop", False)]
    end = _ended(chain)
    assert (end["state"], end["stopped"], end["failed_step"]) == ("stopped", "e-stop", "calibrate")
    assert [s["state"] for s in end["steps"]] == ["stopped", "todo"]
    assert not chain.stop("again"), "nothing left to stop"


def test_a_wait_that_never_ends_fails_its_step():
    chain = _chain({"calibrate": lambda c: c.wait(lambda: False, "the hand reconnecting", timeout_s=0.1, poll_s=0.01)})
    chain.order = ("calibrate",)
    chain.start("ser-0001")
    end = _ended(chain)
    assert end["state"] == "failed" and end["reason"] == "the hand reconnecting did not happen within 0 s"
    with pytest.raises(ChainStopped):
        c = _chain({})
        c._stop.set()
        c.check_stop()


# ---- through the console (mock hand, mock rig): the run is a stand-in writing a run's files

def _fake_run(hand_id: str, folder: str, check_of: str | None, ok: bool = True, sleep_s: float = 0.0,
              missing: bool = True, exit_code: int | None = None, differs: tuple = ()) -> list[str]:
    """A command standing in for run_hand: a measurement (or the check of `check_of`) of `hand_id` (its
    files in `folder`) on the rig, written as run_hand would (its ranges staged, then run_hand.finish:
    made the hand's only when it succeeded), `ok` or failed; it announces its folder."""
    script = f"""
import json, sys, time
from pathlib import Path
from orca_core import hand_store
from hand_study import paths, run_hand
hand, of, ok, missing, differs = {hand_id!r}, {check_of!r}, {ok!r}, {missing!r}, {list(differs)!r}
exit_code = {exit_code!r} if {exit_code!r} is not None else (0 if ok else 1)
run = paths.new_run(run_hand.the_rig(), hand, protocol=run_hand.CHECK if of else run_hand.MEASURE, tag="t",
                    **({{"check_of": of}} if of else {{}}))
print(f"run {{run}}", flush=True)
time.sleep({sleep_s!r})
(run / "night").mkdir()
(run / "night" / "t.json").write_text(json.dumps({{"tag": "t", "steps": [{{"name": "preflight", "kind": "preflight", "minutes": 1}}]}}))
failure = ("Abort('the check solved 5 of its 6 poses well (needs all 6); not solved well: v-random-2')" if of
           else "Abort('a solve worker died')")
state = {{"state": "done", "done": {{}}}} if ok else {{"state": "aborted", "error": failure, "done": {{}}}}
(run / "night" / "t.state.json").write_text(json.dumps(state))
(run / "proposed").mkdir()
if of:
    after = json.loads((Path(of) / "proposed" / "accuracy.json").read_text())["after"]
    (run / "proposed" / "check.json").write_text(json.dumps({{"n": 6 if ok else 5, "n_all": 6, "poses": 6, "min_solved": 6,
        "ok": ok, "unsolved": [] if ok else ["v-random-2"],
        "accuracy": {{"index_mcp": {{"rms": 1.5, "max": 3.0}}, "all": {{"rms": 1.5, "max": 3.0}}}},
        "measured_after": after, "differs": differs, "of": of}}))
else:
    roms = {{"index_mcp": [-12.0, 95.5]}}
    stops = {{"index_mcp": {{"old": [-20.0, 100.0], "new": roms["index_mcp"], "n": 70, "rms": 1.0, "t_span": [0, 1], "identifiable": True}},
              "wrist": {{"old": [-30.0, 30.0], "new": [-30.0, 30.0], "n": 70, "rms": 1.0, "t_span": [0.4, 0.5], "identifiable": False}}}}
    if not missing:
        del stops["wrist"]
    staged = hand_store.write_joint_ranges(run / "proposed", roms,
        source=f"camera rig {{paths.run_info(run)['rig']}}, run {{run.name}}, sessions t-N07-short, calibration q{{run.name}}")
    (run / "proposed" / "hardstops.json").write_text(json.dumps({{"n": 70, "min_span": 0.4, "stops": stops,
        "joint_ranges": {{"path": str(Path({folder!r}) / "joint_ranges.yaml"), "staged": str(staged),
                         "recorded": ["index_mcp"], "rejected": {{}}, "gone": []}}}}))
    (run / "proposed" / "accuracy.json").write_text(json.dumps({{"n": 20, "n_all": 25,
        "before": {{"all": {{"rms": 4.0, "max": 9.0}}}}, "after": {{"index_mcp": {{"rms": 1.2, "max": 2.5}}, "all": {{"rms": 1.4, "max": 4.0}}}}}}))
hand_store.hand_dir = lambda hand_id: Path({folder!r})     # the mock hand's folder, where orca-ui reads it
run_hand.finish(run, exit_code)
sys.exit(exit_code)
"""
    return [sys.executable, "-c", script, "hand_study"]


@pytest.fixture()
def console(monkeypatch, tmp_path):
    from orca_ui.hand.operations import simulated
    monkeypatch.setenv("ORCA_RIG_AUTODETECT", "0")
    monkeypatch.setenv("ORCA_FIRMWARE_REPO", str(tmp_path / "no-firmware"))
    monkeypatch.setattr(simulated, "DEFAULT_STEP_S", 0.02)
    with _console() as c:
        assert _wait_for(lambda: c.get("/api/status").json()["state"] == "connected")
        hand = c.app.state.service.session.hand
        folder = Path(hand.hand_dir)
        (folder / "hand.yaml").write_text(f"schema: 1\nid: {hand.hand_id}\nmodel: orcahand-right\n")
        yield c


def _runs(c, **kw):
    """The console's runs become stand-ins (`kw` for _fake_run); the commands asked for, as check_of."""
    asked = []
    hand = c.app.state.service.session.hand

    def command(check_of):
        asked.append(check_of)
        return _fake_run(hand.hand_id, hand.hand_dir, check_of, **kw)
    c.app.state.visual.run_command = command
    return asked


def _chain_end(c, timeout=60.0) -> dict:
    assert _wait_for(lambda: c.get(f"{VC}/hand-chain").json().get("ended") is not None, timeout=timeout)
    return c.get(f"{VC}/hand-chain").json()


def test_the_one_button_calibrates_measures_and_checks_and_says_the_board_was_not_written(console):
    """No firmware checkout: write is skipped with why, the check still runs with the ranges in force here."""
    asked = _runs(console)
    assert console.get(f"{VC}/hand-chain").json()["state"] == "idle"
    started = console.post(f"{VC}/hand-chain/start").json()
    assert started["state"] == "running" and [s["name"] for s in started["steps"]] == [
        "calibrate", "measure", "write", "check"]
    end = _chain_end(console)
    assert end["state"] == "done", end
    assert [s["state"] for s in end["steps"]] == ["done", "done", "skipped", "done"]
    assert len(asked) == 2 and asked[0] is None and asked[1] == end["steps"][1]["result"]["run"], \
        "the check is of the run just measured"
    log = console.get("/api/operation").json()["operation"]
    assert log["kind"] == "calibrate" and log["state"] == "done", "the motors were calibrated first"
    s = end["summary"]
    assert s["verdict"] == "pass" and s["missing"] == ["wrist"] and s["recorded"] == ["index_mcp"]
    assert "the board was not written" in s["board"]["reason"] and s["board"]["state"] == "skipped"
    assert s["check"]["accuracy"]["all"] == {"rms": 1.5, "max": 3.0}
    assert s["check"]["measured_after"]["all"] == {"rms": 1.4, "max": 4.0}, "the run's own, beside"
    assert s["results"]["joints"]["index_mcp"]["measured"] and not s["results"]["joints"]["wrist"]["measured"]
    assert s["next"].startswith("Not measured: wrist") and "board was not written" in s["next"]
    assert _wait_for(lambda: console.get("/api/status").json()["state"] == "connected")
    hand = console.get("/api/hand/info").json()["hand"]
    assert hand["joint_ranges"]["source"] == "measured", "the hand reconnected: the new ranges are in force"


def test_the_one_button_writes_the_board_of_a_successful_run(console, monkeypatch, tmp_path):
    from orca_core import board_push
    from orca_core.board_store import BoardIdentity
    hand = console.app.state.service.session.hand
    monkeypatch.setattr(type(hand), "board_hand_id", property(lambda self: "ser-0001"))
    monkeypatch.setattr(board_push, "firmware_tool", lambda: tmp_path / "cal_store.py")
    written = []

    def push(h, replace_newer=False, with_file_ranges=False):
        written.append(dict((board_push.hand_store.read_joint_ranges(h.hand_dir, h.config.joint_ids) or {})
                            .get("joint_roms") or {}))
        return board_push.PushResult(True, sequence=4, size=300)
    monkeypatch.setattr(board_push, "push_for_hand", push)

    def held(port):
        roms = board_push.hand_store.read_joint_ranges(hand.hand_dir, hand.config.joint_ids)
        return board_push.BoardContents(BoardIdentity(side="right", serial="ser-0001"), 4, roms)
    monkeypatch.setattr(board_push, "board_contents", held)
    _runs(console)
    console.post(f"{VC}/hand-chain/start")
    end = _chain_end(console)
    assert [s["state"] for s in end["steps"]] == ["done", "done", "done", "done"], end
    assert written == [{"index_mcp": [-12.0, 95.5]}], "the ranges this run measured, once"
    s = end["summary"]
    assert s["board"]["written"] and s["board"]["confirmed"] and s["verdict"] == "pass"
    assert s["next"].endswith("Results look fine: unplug the hand and take the next one.")


def test_a_read_back_that_differs_fails_the_chain_before_the_check(console, monkeypatch, tmp_path):
    from orca_core import board_push
    from orca_core.board_store import BoardIdentity
    hand = console.app.state.service.session.hand
    monkeypatch.setattr(type(hand), "board_hand_id", property(lambda self: "ser-0001"))
    monkeypatch.setattr(board_push, "firmware_tool", lambda: tmp_path / "cal_store.py")
    monkeypatch.setattr(board_push, "push_for_hand",
                        lambda h, replace_newer=False, with_file_ranges=False: board_push.PushResult(True, sequence=4, size=300))
    monkeypatch.setattr(board_push, "board_contents", lambda port: board_push.BoardContents(
        BoardIdentity(side="right", serial="ser-0001"), 3, None))
    asked = _runs(console)
    console.post(f"{VC}/hand-chain/start")
    end = _chain_end(console)
    assert (end["state"], end["failed_step"]) == ("failed", "write") and len(asked) == 1
    assert "read-back differs" in end["reason"] and end["steps"][3]["state"] == "todo"
    s = end["summary"]
    assert s["verdict"] == "fail" and "Write to board on its own, then Check" in s["next"]
    assert s["board"]["written"] and not s["board"]["confirmed"]


def test_a_failed_measurement_ends_the_chain_and_writes_nothing(console):
    asked = _runs(console, ok=False)
    console.post(f"{VC}/hand-chain/start")
    end = _chain_end(console)
    assert (end["state"], end["failed_step"]) == ("failed", "measure") and len(asked) == 1
    assert "a solve worker died" in end["reason"]
    assert [s["state"] for s in end["steps"]] == ["done", "failed", "todo", "todo"]
    assert end["summary"]["verdict"] == "fail" and "Measure on its own" in end["summary"]["next"]
    hand = console.app.state.service.session.hand
    assert not (Path(hand.hand_dir) / "joint_ranges.yaml").exists(), "a failed run's ranges are not the hand's"


def test_a_night_that_says_done_but_exits_non_zero_fails_the_measurement(console):
    _runs(console, exit_code=1)
    console.post(f"{VC}/hand-chain/start")
    end = _chain_end(console)
    assert (end["state"], end["failed_step"], end["reason"]) == ("failed", "measure", "the night exited with 1")
    hand = console.app.state.service.session.hand
    assert not (Path(hand.hand_dir) / "joint_ranges.yaml").exists()
    r = console.post(f"{VC}/hand-run/start", json={"check": True})
    assert r.status_code == 409 and "no successful measurement" in r.json()["detail"], "nothing to check"


def test_estop_ends_the_chain_and_its_run(console):
    _runs(console, sleep_s=60.0)
    console.post(f"{VC}/hand-chain/start")
    run = console.app.state.visual.hand_run
    assert _wait_for(lambda: run.alive(), timeout=30)
    report = console.post("/api/estop").json()["report"]
    assert report["hand_run_stopped"] is True
    end = _chain_end(console)
    assert (end["state"], end["stopped"], end["failed_step"]) == ("stopped", "e-stop", "measure")
    assert [s["state"] for s in end["steps"]] == ["done", "stopped", "todo", "todo"] and not run.alive()
    assert end["summary"]["verdict"] == "stopped" and "torque off" in end["summary"]["next"]


def test_stop_ends_the_chain_during_the_calibration(console, monkeypatch):
    from orca_ui.hand.operations import simulated
    monkeypatch.setattr(simulated, "DEFAULT_STEP_S", 0.5)
    asked = _runs(console)
    console.post(f"{VC}/hand-chain/start")
    assert _wait_for(lambda: (console.get("/api/operation").json()["operation"] or {}).get("kind") == "calibrate")
    console.post(f"{VC}/hand-chain/stop")
    end = _chain_end(console)
    assert (end["state"], end["failed_step"]) == ("stopped", "calibrate") and asked == []
    assert _wait_for(lambda: console.get("/api/operation").json()["operation"]["state"] in ("done", "error"))


def test_the_check_runs_on_its_own_after_a_successful_measurement(console):
    _experiment_on_path()
    asked = _runs(console)
    r = console.post(f"{VC}/turntable/connect", json={})
    assert r.status_code == 200
    r = console.post(f"{VC}/hand-run/start", json={"check": True})
    assert r.status_code == 409 and "no successful measurement" in r.json()["detail"]
    assert console.get(f"{VC}/hand-run/check").json()["check"] is None
    console.post(f"{VC}/hand-run/start", json={})
    assert _wait_for(lambda: console.get(f"{VC}/hand-run").json()["state"] == "done", timeout=30)
    measured = console.get(f"{VC}/hand-run").json()["run"]
    assert _wait_for(lambda: console.get("/api/status").json()["state"] == "connected", timeout=30)
    started = console.post(f"{VC}/hand-run/start", json={"check": True}).json()
    assert started["kind"] == "check" and asked == [None, measured]
    assert _wait_for(lambda: console.get(f"{VC}/hand-run").json()["state"] == "done", timeout=30)
    got = console.get(f"{VC}/hand-run/check").json()
    assert got["measured"] == measured and got["check"]["of"] == measured
    assert got["check"]["outcome"] == {"successful": True, "why": None}
    assert console.get(f"{VC}/hand-run/results").json()["results"]["run"] == measured, "a check is no measurement"

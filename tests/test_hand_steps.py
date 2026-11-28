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


def test_a_stop_says_stopping_at_once_and_the_end_comes_with_its_summary():
    """A step a stop cannot cut short (a solve): Stop says stopping, and why, at once; a start meanwhile
    is told to wait; the end is published only once on_end and the summary have run."""
    go, ending, seen = threading.Event(), threading.Event(), []

    def summarize(status):
        seen.append(status["state"])
        ending.wait(10)
        return {"verdict": status["state"]}
    chain = HandChain({"calibrate": lambda c: go.wait(10) and {}}, on_stop=lambda why, release: None,
                      summarize=summarize, order=("calibrate",))
    chain.start("ser-0001")
    assert chain.stop("stopped")
    assert (chain.status()["state"], chain.status()["stopped"]) == ("stopping", "stopped")
    with pytest.raises(RuntimeError, match="is stopping: wait a few seconds"):
        chain.start("ser-0001")
    go.set()
    assert _wait_for(lambda: seen == ["stopped"]), "the summary sees the end"
    st = chain.status()
    assert (st["state"], st["summary"], st["ended"]) == ("stopping", None, None), "not published before its summary"
    ending.set()
    assert chain.join(5)
    st = chain.status()
    assert (st["state"], st["stopped"], st["summary"]) == ("stopped", "stopped", {"verdict": "stopped"}) and st["ended"]


def test_a_stop_is_counted_against_a_start_that_holds_the_chain():
    chain = _chain({})
    chain._lock.acquire()                          # a start checking its count
    t = threading.Thread(target=chain.stop, args=("stopped",))
    t.start()
    time.sleep(0.1)
    assert chain.stops() == 0, "the stop waits for the start to finish its check"
    chain._lock.release()
    t.join(5)
    assert chain.stops() == 1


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
              missing: bool = True, exit_code: int | None = None, differs: tuple = (), check_ok: bool | None = None,
              warn: bool = False) -> list[str]:
    """A command standing in for run_hand: a measurement (or the check of `check_of`) of `hand_id` (its
    files in `folder`) on the rig, written as run_hand would (its ranges staged, then run_hand.finish:
    made the hand's only when it succeeded), `ok` or failed; it announces its folder. The measurement's
    held-out report says ok, or warn (`warn`). A check that is not `ok` solved too few poses; one with
    `check_ok` False solved them all, with index_mcp over its limit twice."""
    joint_fail = bool(check_of) and check_ok is False
    if check_of and check_ok is not None:
        ok = check_ok
    script = f"""
import json, sys, time
from pathlib import Path
from orca_core import hand_store
from hand_study import paths, run_hand
hand, of, ok, missing, differs, warn, joint_fail = {hand_id!r}, {check_of!r}, {ok!r}, {missing!r}, {list(differs)!r}, {warn!r}, {joint_fail!r}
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
    joint = ({{"n": 6, "n_check": 6, "rms": 1.5, "reference": 1.2, "margin": 1.8, "limit": 3.0, "state": "pass"}} if not joint_fail else
             {{"n": 6, "n_check": 6, "rms": 3.4, "reference": 1.2, "margin": 1.8, "limit": 3.0, "state": "fail",
              "first": {{"n": 6, "rms": 3.6, "reference": 1.2, "margin": 1.8, "limit": 3.0, "state": "fail"}}}})
    few = not ok and not joint_fail
    (run / "proposed" / "check.json").write_text(json.dumps({{"run": "c" + run.name, "n": 5 if few else 6, "n_all": 6, "poses": 6,
        "min_solved": 6, "ok": ok, "unsolved": ["v-random-2"] if few else [], "attempts": {{"v-random-2": 3 if few else 1}},
        "accuracy": {{"index_mcp": {{"rms": 1.5, "max": 3.0}}, "all": {{"rms": 1.5, "max": 3.0}}}},
        "joints": {{"index_mcp": joint}}, "failed": ["index_mcp"] if joint_fail else [], "not_measured": [],
        "recheck": None if not joint_fail else {{"joints": ["index_mcp"], "passed": [], "not_measured": [], "n": 6, "poses": 6}},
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
    rep = lambda rms: {{"poses": 24, "values": 400, "rms": rms, "median": 0.9, "max": 4.0, "range95": [rms - 0.2, rms + 0.2], "joints": {{}}}}
    (run / "proposed" / "accuracy.json").write_text(json.dumps({{"n": 20, "n_all": 25, "planned": 26,
        "before": {{"all": {{"rms": 4.0, "max": 9.0}}}}, "after": {{"index_mcp": {{"rms": 1.2, "max": 2.5}}, "all": {{"rms": 1.4, "max": 4.0}}}},
        "report": {{"board": rep(4.0), "fit": rep(3.2 if warn else 1.4), "chosen": rep(3.2 if warn else 1.4)}}, "kept": {{}},
        "joint_warn": {{}}, "verdict": "warn" if warn else "ok",
        "why": "held-out RMS 3.20° is above 3° (accepted)" if warn else None}}))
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
    assert s["missing"] == ["wrist"] and s["recorded"] == ["index_mcp"]
    assert "the board was not written" in s["board"]["reason"] and s["board"]["state"] == "skipped"
    assert s["check"]["accuracy"]["all"] == {"rms": 1.5, "max": 3.0}
    assert s["check"]["measured_after"]["all"] == {"rms": 1.4, "max": 4.0}, "the run's own, beside"
    assert s["results"]["joints"]["index_mcp"]["measured"] and not s["results"]["joints"]["wrist"]["measured"]
    assert s["verdict"] == "not_written" and s["next"].startswith("Measured, but the board was not written: no orca_firmware")
    assert "Set ORCA_FIRMWARE_REPO" in s["next"] and "1 joint not measured (wrist)" in s["next"]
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
    _runs(console, missing=False)
    console.post(f"{VC}/hand-chain/start")
    end = _chain_end(console)
    assert [s["state"] for s in end["steps"]] == ["done", "done", "done", "done"], end
    assert written == [{"index_mcp": [-12.0, 95.5]}], "the ranges this run measured, once"
    s = end["summary"]
    assert s["board"]["written"] and s["board"]["confirmed"] and s["verdict"] == "pass" and s["missing"] == []
    assert s["next"] == "Results look fine: unplug the hand and take the next one."
    _runs(console)
    console.post(f"{VC}/hand-chain/start")
    s = _chain_end(console)["summary"]
    assert s["verdict"] == "pass" and "Results look fine" not in s["next"]
    assert s["next"] == ("1 joint not measured (wrist; they keep the model's range here and on the board): set this "
                         "hand aside and tell Diego.")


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
    s, step = end["summary"], end["steps"][1]["result"]
    assert (s["recorded"], s["missing"]) == (["index_mcp"], ["wrist"]), "what it staged, for the summary"
    assert step["successful"] is False and "a solve worker died" in step["why"] and step["run"] == s["results"]["run"]
    assert s["results"]["outcome"]["successful"] is False, "staged, not written: the page says so"


def test_a_failed_check_s_numbers_reach_the_summary_under_the_check_s_own_folder(console):
    """The check's per joint numbers and its re-check, with `run` its folder (not check.json's calibration)."""
    asked = _runs(console, check_ok=False)
    console.post(f"{VC}/hand-chain/start")
    end = _chain_end(console)
    assert (end["state"], end["failed_step"]) == ("failed", "check") and len(asked) == 2
    c = end["summary"]["check"]
    assert c["state"] == "failed" and c["failed"] == ["index_mcp"] and c["recheck"]["joints"] == ["index_mcp"]
    assert c["joints"]["index_mcp"]["rms"] == 3.4 and c["joints"]["index_mcp"]["first"]["rms"] == 3.6
    assert Path(c["run"]).is_dir() and c["run"] == c["check"] and c["calibration"] == "c" + Path(c["run"]).name
    assert end["steps"][1]["result"]["run"] == c["of"], "the measurement's folder kept in its own step"


def test_a_warned_measurement_says_so_in_place_of_results_look_fine(console, monkeypatch, tmp_path):
    _runs(console, warn=True)                                  # no firmware: the board is not written
    console.post(f"{VC}/hand-chain/start")
    s = _chain_end(console)["summary"]
    assert s["verdict"] == "not_written" and s["results"]["accuracy"]["verdict"] == "warn"
    assert s["next"].endswith(" The measurement was accepted with a warning: held-out RMS 3.20° is above 3° "
                              "(accepted). Tell Diego before this hand ships.")
    from orca_core import board_push
    from orca_core.board_store import BoardIdentity
    hand = console.app.state.service.session.hand
    monkeypatch.setattr(type(hand), "board_hand_id", property(lambda self: "ser-0001"))
    monkeypatch.setattr(board_push, "firmware_tool", lambda: tmp_path / "cal_store.py")
    monkeypatch.setattr(board_push, "push_for_hand", lambda h, replace_newer=False, with_file_ranges=False:
                        board_push.PushResult(True, sequence=4, size=300))
    monkeypatch.setattr(board_push, "board_contents", lambda port: board_push.BoardContents(
        BoardIdentity(side="right", serial="ser-0001"), 4,
        board_push.hand_store.read_joint_ranges(hand.hand_dir, hand.config.joint_ids)))
    _runs(console, warn=True, missing=False)
    console.post(f"{VC}/hand-chain/start")
    s = _chain_end(console)["summary"]
    assert s["verdict"] == "pass" and s["next"] == ("Accepted with a warning: held-out RMS 3.20° is above 3° (accepted). "
                                                    "Tell Diego before this hand ships.")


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
    after = console.get(f"{VC}/hand-run").json()
    assert after["kind"] == "check" and after["measurement"]["run"] == measured, "the measurement is still shown"
    assert after["measurement"]["state"] == "done" and after["measurement"]["kind"] == "measure"


# ---- the chain kept to its hand, its stops, and what it says

def _board(console, monkeypatch, tmp_path, push=None, firmware=None) -> list:
    """A firmware checkout and a board on the hand (`firmware`: what it reported); the pushes made."""
    from orca_core import board_push
    from orca_core.board_store import BoardIdentity
    hand = console.app.state.service.session.hand
    monkeypatch.setattr(type(hand), "board_hand_id", property(lambda self: "ser-0001"))
    monkeypatch.setattr(type(hand), "board_firmware_version", property(lambda self: firmware))
    monkeypatch.setattr(board_push, "firmware_tool", lambda: tmp_path / "cal_store.py")
    pushed = []

    def written(h, replace_newer=False, with_file_ranges=False):
        pushed.append(h.hand_id)
        if push is not None:
            push()
        return board_push.PushResult(True, sequence=4, size=300)
    monkeypatch.setattr(board_push, "push_for_hand", written)
    monkeypatch.setattr(board_push, "board_contents", lambda port: board_push.BoardContents(
        BoardIdentity(side="right", serial="ser-0001"), 4,
        board_push.hand_store.read_joint_ranges(hand.hand_dir, hand.config.joint_ids)))
    return pushed


def _torque_offs(console, monkeypatch) -> list:
    service = console.app.state.service
    offs, off = [], service.disable_torque

    def disable_torque():
        offs.append(1)
        return off()
    monkeypatch.setattr(service, "disable_torque", disable_torque)
    return offs


def test_a_different_hand_connected_mid_chain_ends_it_and_its_board_is_never_written(console, monkeypatch, tmp_path):
    pushed = _board(console, monkeypatch, tmp_path)
    hand = console.app.state.service.session.hand
    chain_hand = hand.hand_id
    _runs(console, sleep_s=1.0)
    console.post(f"{VC}/hand-chain/start")
    assert _wait_for(lambda: console.app.state.visual.hand_run.alive(), timeout=30)
    offs = _torque_offs(console, monkeypatch)
    monkeypatch.setattr(type(hand), "hand_id", property(lambda self: "ser-0002"))     # swapped during the run
    end = _chain_end(console)
    assert (end["state"], end["failed_step"]) == ("failed", "measure")
    assert end["reason"] == f"a different hand is connected: ser-0002; reconnect {chain_hand}"
    assert pushed == [] and end["steps"][2]["state"] == "todo", "nothing written to the other hand's board"
    assert offs, "torque off, as on any failure"
    r = console.post("/api/operation/board_write/start", json={"params": {"hand": chain_hand}})
    assert r.status_code == 409 and "a different hand is connected: ser-0002" in r.json()["detail"]


def test_stop_between_steps_ends_the_chain_stopped_before_the_run_starts(console):
    visual = console.app.state.visual
    hand = console.app.state.service.session.hand
    asked = []

    def command(check_of):                         # the measurement about to start: a Stop now
        asked.append(check_of)
        visual.hand_chain.stop("stopped")
        return _fake_run(hand.hand_id, hand.hand_dir, check_of)
    visual.run_command = command
    console.post(f"{VC}/hand-chain/start")
    end = _chain_end(console)
    assert (end["state"], end["stopped"], end["failed_step"]) == ("stopped", "stopped", "measure")
    assert asked == [None] and console.get(f"{VC}/hand-run").json()["state"] == "idle", "no run started"
    assert end["summary"]["verdict"] == "stopped"


def test_stop_during_the_board_write_lets_it_end_and_says_what_it_did(console, monkeypatch, tmp_path):
    visual = console.app.state.visual
    pushed = _board(console, monkeypatch, tmp_path, push=lambda: visual.hand_chain.stop("stopped"))
    asked = _runs(console, missing=False)
    console.post(f"{VC}/hand-chain/start")
    end = _chain_end(console)
    assert (end["state"], end["failed_step"]) == ("stopped", "write") and len(pushed) == 1 and len(asked) == 1
    write = end["steps"][2]
    assert write["state"] == "stopped" and write["result"]["written"] and write["result"]["confirmed"]
    s = end["summary"]
    assert s["verdict"] == "stopped" and s["board"]["written"] and s["board"]["state"] == "stopped"
    assert "The board write had begun and was left to end: the board was written and read back as written." in s["next"]


def test_a_stop_while_the_board_write_is_starting_stops_it_before_it_writes(console, monkeypatch, tmp_path):
    from orca_ui.hand.operations.board_write import BoardWriteOperation
    visual = console.app.state.visual
    manager = console.app.state.service.operation_manager
    pushed = _board(console, monkeypatch, tmp_path)
    _runs(console, missing=False)
    start, stop, run, stopped = manager.start, manager.stop, BoardWriteOperation.run, threading.Event()

    def starting(kind, params=None):               # the Stop lands while the write is being started
        if kind == "board_write":
            visual.hand_chain.stop("stopped")
        return start(kind, params)

    def stopping(*a, **kw):
        out = stop(*a, **kw)
        if out:                                    # an operation was stopped: the write
            stopped.set()
        return out

    def held(self, ctx):                           # the write's thread waits for the chain's stop
        stopped.wait(3)
        return run(self, ctx)
    monkeypatch.setattr(manager, "start", starting)
    monkeypatch.setattr(manager, "stop", stopping)
    monkeypatch.setattr(BoardWriteOperation, "run", held)
    console.post(f"{VC}/hand-chain/start")
    end = _chain_end(console)
    assert (end["state"], end["failed_step"]) == ("stopped", "write")
    assert pushed == [], "stopped before it let go of the port: nothing written"
    assert end["steps"][2]["result"] == {"written": False, "reason": "stopped before the write began"}


def test_stop_while_an_operation_start_is_refused_is_a_stop_not_a_failure(console, monkeypatch):
    from orca_ui.hand.service import ServiceError
    visual = console.app.state.visual
    manager = console.app.state.service.operation_manager

    def start(kind, params=None):
        visual.hand_chain.stop("stopped")
        raise ServiceError("the hand is in maintenance", status_code=409)
    monkeypatch.setattr(manager, "start", start)
    console.post(f"{VC}/hand-chain/start")
    end = _chain_end(console)
    assert (end["state"], end["failed_step"], end["steps"][0]["state"]) == ("stopped", "calibrate", "stopped")
    assert end["summary"]["verdict"] == "stopped" and "Calibrate the motors failed" not in end["summary"]["next"]


def test_the_console_s_own_stop_of_the_calibration_stops_the_chain_with_torque_off(console, monkeypatch):
    from orca_ui.hand.operations import simulated
    monkeypatch.setattr(simulated, "DEFAULT_STEP_S", 0.5)
    asked = _runs(console)
    console.post(f"{VC}/hand-chain/start")
    assert _wait_for(lambda: (console.get("/api/operation").json()["operation"] or {}).get("state") == "running")
    offs = _torque_offs(console, monkeypatch)
    assert console.post("/api/operation/stop").json()["stopped"]
    end = _chain_end(console)
    assert (end["state"], end["stopped"], end["failed_step"]) == ("stopped", "stopped", "calibrate") and asked == []
    assert offs, "hand and plate torque off, as the pop-up says"


def test_estop_during_the_calibration_keeps_the_operation_s_e_stop(console, monkeypatch):
    from orca_ui.hand.operations import simulated
    monkeypatch.setattr(simulated, "DEFAULT_STEP_S", 0.5)
    _runs(console)
    console.post(f"{VC}/hand-chain/start")
    assert _wait_for(lambda: (console.get("/api/operation").json()["operation"] or {}).get("state") == "running")
    console.post("/api/estop")
    end = _chain_end(console)
    assert (end["state"], end["stopped"], end["failed_step"]) == ("stopped", "e-stop", "calibrate")
    assert _wait_for(lambda: console.get("/api/operation").json()["operation"]["state"] == "error")
    assert console.get("/api/operation").json()["operation"]["error"] == "stopped (e-stop)"


def test_a_stop_while_the_one_button_is_starting_refuses_it(console, monkeypatch):
    from orca_ui.api import visual_calibration
    visual = console.app.state.visual
    asked = _runs(console)
    offs = _torque_offs(console, monkeypatch)
    real = visual_calibration.rig_dependencies

    def checked():                                 # a Stop lands during the start's checks
        visual.hand_chain.stop("stopped")
        return real()
    monkeypatch.setattr(visual_calibration, "rig_dependencies", checked)
    r = console.post(f"{VC}/hand-chain/start")
    assert r.status_code == 409 and "Stop or E-STOP came while the one button was starting" in r.json()["detail"]
    assert console.get(f"{VC}/hand-chain").json()["state"] == "idle" and asked == [] and offs
    assert console.get("/api/operation").json()["operation"] is None, "nothing moved"
    monkeypatch.setattr(visual_calibration, "rig_dependencies", real)
    assert console.post(f"{VC}/hand-chain/start").json()["state"] == "running", "the next press starts"
    _chain_end(console)


def test_a_calibration_that_misses_a_joint_fails_the_chain(console):
    from orca_ui.hand.operations import simulated
    manager = console.app.state.service.operation_manager
    hand = console.app.state.service.session.hand
    joints = [j for j in hand.config.joint_ids if j != "wrist" and j in hand.config.joint_to_motor_map]

    class Partial(simulated.SimulatedCalibrateOperation):
        def run(self, ctx):
            return {"calibrated": True, "joints_calibrated": joints[1:]}
    manager.register(Partial)
    asked = _runs(console)
    console.post(f"{VC}/hand-chain/start")
    end = _chain_end(console)
    assert (end["state"], end["failed_step"]) == ("failed", "calibrate") and asked == []
    assert end["reason"] == f"the motor calibration did not calibrate every joint: not calibrated: {joints[0]}"

    class Uncalibrated(simulated.SimulatedCalibrateOperation):
        def run(self, ctx):
            return {"calibrated": False, "joints_calibrated": joints}
    manager.register(Uncalibrated)
    console.post(f"{VC}/hand-chain/start")
    assert _chain_end(console)["reason"].endswith(": the hand is not calibrated")


@pytest.mark.parametrize("firmware, board", [(None, False), (3, True)])
def test_a_hand_whose_board_keeps_no_calibration_is_measured_and_checked_but_not_passed(
        console, monkeypatch, tmp_path, firmware, board):
    pushed = _board(console, monkeypatch, tmp_path, firmware=firmware)
    if not board:
        hand = console.app.state.service.session.hand
        monkeypatch.setattr(type(hand), "board_hand_id", property(lambda self: None))
    asked = _runs(console, missing=False)
    console.post(f"{VC}/hand-chain/start")
    end = _chain_end(console)
    assert [s["state"] for s in end["steps"]] == ["done", "done", "skipped", "done"] and len(asked) == 2
    assert pushed == []
    s = end["summary"]
    why = "it is on a plain adapter" if not board else "runs firmware 3, which keeps no calibration (needs 4 or later)"
    assert s["verdict"] == "not_written" and why in s["next"] and s["next"].startswith("Measured, but the board was not written")
    assert "take the next one" not in s["next"]


def test_a_check_with_other_ranges_in_force_than_measured_fails(console):
    _runs(console, missing=False, differs=("index_mcp",))
    console.post(f"{VC}/hand-chain/start")
    end = _chain_end(console)
    assert (end["state"], end["failed_step"]) == ("failed", "check")
    assert "the ranges in force are not the ones" in end["reason"] and "index_mcp" in end["reason"]
    assert end["summary"]["verdict"] == "fail"


def test_a_check_that_solved_too_few_poses_fails_the_chain_naming_them(console):
    hand = console.app.state.service.session.hand
    visual = console.app.state.visual
    visual.run_command = lambda of: _fake_run(hand.hand_id, hand.hand_dir, of, ok=of is None, missing=False)
    console.post(f"{VC}/hand-chain/start")
    end = _chain_end(console)
    assert (end["state"], end["failed_step"]) == ("failed", "check")
    assert end["reason"] == "the check solved 5 of its 6 poses well (needs 6); not solved well: v-random-2 (3 attempts)"

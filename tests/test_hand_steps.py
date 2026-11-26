"""The hand steps after a measurement through the console: the camera check of a successful run."""

import sys
from pathlib import Path

import pytest

from orca_ui.api.visual_calibration import EXPERIMENT, _experiment_on_path

if not (EXPERIMENT / "hand_study" / "run_hand.py").is_file():
    pytest.skip(f"no hand study at {EXPERIMENT}", allow_module_level=True)

from tests.test_hand_run import VC, _console, _wait_for  # noqa: E402


# ---- through the console (mock hand, mock rig): the run is a stand-in writing a run's files

def _fake_run(hand_id: str, folder: str, check_of: str | None, ok: bool = True, sleep_s: float = 0.0) -> list[str]:
    """A command standing in for run_hand: a measurement (or the check of `check_of`) of `hand_id` (its
    files in `folder`) on the rig, written as run_hand would, `ok` or failed; it announces its folder."""
    script = f"""
import json, sys, time
from pathlib import Path
from orca_core import hand_store
from hand_study import paths, run_hand
hand, of, ok = {hand_id!r}, {check_of!r}, {ok!r}
run = paths.new_run(run_hand.the_rig(), hand, protocol=run_hand.CHECK if of else run_hand.MEASURE, tag="t",
                    **({{"check_of": of}} if of else {{}}))
print(f"run {{run}}", flush=True)
time.sleep({sleep_s!r})
(run / "night").mkdir()
(run / "night" / "t.json").write_text(json.dumps({{"tag": "t", "steps": [{{"name": "preflight", "kind": "preflight", "minutes": 1}}]}}))
state = {{"state": "done", "done": {{}}}} if ok else {{"state": "aborted", "error": "Abort('a solve worker died')", "done": {{}}}}
(run / "night" / "t.state.json").write_text(json.dumps(state))
(run / "proposed").mkdir()
if of:
    after = json.loads((Path(of) / "proposed" / "accuracy.json").read_text())["after"]
    (run / "proposed" / "check.json").write_text(json.dumps({{"n": 5, "n_all": 5, "poses": 6, "min_solved": 4, "ok": ok,
        "accuracy": {{"index_mcp": {{"rms": 1.5, "max": 3.0}}, "all": {{"rms": 1.5, "max": 3.0}}}},
        "measured_after": after, "differs": [], "of": of}}))
else:
    roms = {{"index_mcp": [-12.0, 95.5]}}
    stops = {{"index_mcp": {{"old": [-20.0, 100.0], "new": roms["index_mcp"], "n": 70, "rms": 1.0, "t_span": [0, 1], "identifiable": True}},
              "wrist": {{"old": [-30.0, 30.0], "new": [-30.0, 30.0], "n": 70, "rms": 1.0, "t_span": [0.4, 0.5], "identifiable": False}}}}
    path = hand_store.write_joint_ranges(Path({folder!r}), roms,
        source=f"camera rig {{paths.run_info(run)['rig']}}, run {{run.name}}, sessions t-N07-short, calibration q{{run.name}}")
    (run / "proposed" / "hardstops.json").write_text(json.dumps({{"n": 70, "min_span": 0.4, "stops": stops,
        "joint_ranges": {{"path": str(path), "recorded": ["index_mcp"], "rejected": {{}}, "gone": []}}}}))
    (run / "proposed" / "accuracy.json").write_text(json.dumps({{"n": 20, "n_all": 25,
        "before": {{"all": {{"rms": 4.0, "max": 9.0}}}}, "after": {{"index_mcp": {{"rms": 1.2, "max": 2.5}}, "all": {{"rms": 1.4, "max": 4.0}}}}}}))
sys.exit(0 if ok else 1)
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

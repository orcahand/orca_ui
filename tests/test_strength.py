"""The strength lift raises one motor above the console's current ceiling.
That raise must never outlive the attempt, and must stay under the hard stop."""

import time

import pytest
from fastapi.testclient import TestClient

from orca_ui.mock import materialize_mock_model
from orca_ui.server import create_app
from orca_ui.settings import UiSettings


def _wait_for(predicate, timeout=20.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(0.05)
    return False


@pytest.fixture()
def client(tmp_path):
    settings = UiSettings(config_path=materialize_mock_model(), mock=True,
                          open_browser=False, library_dir=str(tmp_path))
    with TestClient(create_app(settings)) as test_client:
        assert _wait_for(lambda: test_client.get("/api/status").json()["state"] == "connected")
        yield test_client


def test_the_raised_current_comes_back_on_every_motor_and_stays_under_the_hard_stop(client):
    service = client.app.state.service
    goal = lambda: service.session.hand._motor_client.read_goal_currents()  # noqa: E731
    assert client.post("/api/torque/enable").status_code == 200
    base = float(service.max_current)
    campaign = client.post("/api/strength/campaigns", json={"name": "t"}).json()["campaign"]["id"]
    client.put(f"/api/strength/campaigns/{campaign}",
               json={"plan": {"speed_deg_s": 120, "hold_s": 0.5}})
    start = lambda **p: client.post("/api/operation/strength_lift/start", json={  # noqa: E731
        "params": {"campaign": campaign, "card": "mcp:index:1000", "weight_g": 50, **p}})

    # Above 500 mA only on an explicit confirm; above 1 A not at all.
    assert start().status_code == 409
    assert client.put(f"/api/strength/campaigns/{campaign}",
                      json={"plan": {"currents_ma": [300, 1500]}}).status_code == 400

    motor = service.session.hand.config.joint_to_motor_map["index_mcp"]
    for stop_midway in (False, True):
        assert start(confirm_high_current=True).status_code == 200
        assert _wait_for(lambda: (goal().get(motor) or 0) > base + 1), "the tested motor was not raised"
        assert all(abs(v - base) < 1 for m, v in goal().items() if m != motor and v is not None)
        if stop_midway:
            client.post("/api/operation/stop")
        assert _wait_for(lambda: client.get("/api/operation").json()["operation"]["state"]
                         in ("done", "error"))
        assert all(abs(v - base) < 1 for v in goal().values() if v is not None)

    attempts = client.get(f"/api/strength/campaigns/{campaign}").json()["attempts"]
    assert len(attempts) == 1, "a stopped lift is not an attempt"
    assert attempts[0]["verdict"] is None, "console must never auto-judge pass/fail"
    assert attempts[0]["hold_current_ma"] is not None
    assert attempts[0]["start_temp_c"] is not None

    # Inverted motor ID (ring_mcp -> -7 on bus motor 7) and mid-hold operator verdict.
    ring_motor = abs(int(service.session.hand.config.joint_to_motor_map["ring_mcp"]))
    client.put(f"/api/strength/campaigns/{campaign}", json={"plan": {"hold_s": 10.0}})
    assert client.post("/api/operation/strength_lift/start", json={
        "params": {"campaign": campaign, "card": "mcp:ring:1000", "weight_g": 120,
                   "confirm_high_current": True}}).status_code == 200
    assert _wait_for(lambda: client.get("/api/operation").json()["operation"]["phase"] == "hold")
    assert (goal().get(ring_motor) or 0) > base + 1, "inverted motor ID was not raised"
    assert client.post("/api/operation/input", json={"value": "pass"}).status_code == 200
    assert _wait_for(lambda: client.get("/api/operation").json()["operation"]["state"] == "done")
    assert all(abs(v - base) < 1 for v in goal().values() if v is not None)

    view = client.get(f"/api/strength/campaigns/{campaign}").json()
    ring_attempt = [a for a in view["attempts"] if a["card"] == "mcp:ring:1000"][0]
    assert ring_attempt["verdict"] == "pass"
    assert view["cards"]["mcp:ring:1000"]["max_pass_g"] == 120.0

    # A motor cooling after a thermal shutdown is not driven, and nothing is recorded for it.
    from orca_core.hardware.motor_faults import MotorFaultRecord
    hand = service.session.hand
    hand.poll_faults()
    hand._fault_policy.records[ring_motor] = MotorFaultRecord(motor_id=ring_motor, cooling=True)
    assert client.post("/api/control/fault_budgets", json={"thermal_hold_all": False}).status_code == 200
    refused = client.post("/api/operation/strength_lift/start", json={
        "params": {"campaign": campaign, "card": "mcp:ring:1000", "weight_g": 120,
                   "confirm_high_current": True}})
    assert refused.status_code == 409 and "cooling" in refused.json()["detail"]
    assert len(client.get(f"/api/strength/campaigns/{campaign}").json()["attempts"]) == len(view["attempts"])
    assert view["cards"]["mcp:ring:1000"]["state"] == "part", "cards stay open until marked done"

    # Quick-move pose_only commands glide to ROM ends / initial pose without logging an attempt.
    for pose in ("rom_min", "rom_max", "neutral"):
        assert client.post("/api/operation/strength_lift/start", json={
            "params": {"campaign": campaign, "card": "mcp:index:300", "pose_only": pose}}).status_code == 200
        assert _wait_for(lambda: client.get("/api/operation").json()["operation"]["state"] == "done")
    assert len(client.get(f"/api/strength/campaigns/{campaign}").json()["attempts"]) == 2

    # Custom neutral position persists on the hand, keeps finger abduction at
    # neutral during MCP/PIP lifts (instead of yanking {f}_abd to 0°), and resets cleanly.
    orig_neutral = {j["id"]: j["neutral"] for j in client.get("/api/hand/info").json()["joints"]}
    saved_info = client.put("/api/joints/neutral", json={
        "angles": {"thumb_abd": 12.0, "index_mcp": 0.0, "pinky_abd": 15.0}}).json()
    assert saved_info["neutral_customized"] is True
    assert dict((j["id"], j["neutral"]) for j in saved_info["joints"])["thumb_abd"] == 12.0
    assert client.post("/api/operation/strength_lift/start", json={
        "params": {"campaign": campaign, "card": "pip:pinky:300", "pose_only": "rest"}}).status_code == 200
    assert _wait_for(lambda: client.get("/api/operation").json()["operation"]["state"] == "done")
    assert client.get("/api/operation").json()["operation"]["params"]["posture"]["pinky_abd"] == 15.0
    reset_info = client.delete("/api/joints/neutral").json()
    assert reset_info["neutral_customized"] is False
    assert dict((j["id"], j["neutral"]) for j in reset_info["joints"])["thumb_abd"] == orig_neutral["thumb_abd"]

    # Batch servo PID tuning applies in one call and is logged on each Strength attempt.
    idx_motor = abs(int(motor))
    batch_res = client.post("/api/motors/gains", json={
        "motor_ids": [idx_motor, ring_motor], "kp": 1600, "ki": 450, "kd": 2400})
    assert batch_res.status_code == 200
    assert batch_res.json()["gains"][str(idx_motor)]["ki"] == 450
    assert batch_res.json()["gains"][str(ring_motor)]["kd"] == 2400

    # Multi-rep lifts and Newton / torque calculations (weight-only and lever/tip-lever).
    client.put(f"/api/strength/campaigns/{campaign}", json={
        "plan": {"hold_s": 0.5, "dwell_s": 0.0, "speed_deg_s": 180,
                 "levers_mm": {"mcp:index": 40}, "tip_levers_mm": {"mcp:index": 80}}})
    assert client.post("/api/operation/strength_lift/start", json={
        "params": {"campaign": campaign, "card": "mcp:index:300", "weight_g": 100, "reps": 2}}).status_code == 200
    assert _wait_for(lambda: client.get("/api/operation").json()["operation"]["state"] == "done")
    view2 = client.get(f"/api/strength/campaigns/{campaign}").json()
    rep_attempt = [a for a in view2["attempts"] if a.get("reps") == 2][0]
    assert rep_attempt["reps_completed"] == 2
    assert rep_attempt["servo_gains"] == {"kp": 1600, "ki": 450, "kd": 2400}
    assert abs(rep_attempt["force_n"] - 0.981) < 0.01
    patched = client.patch(f"/api/strength/campaigns/{campaign}/attempts/{rep_attempt['id']}",
                           json={"verdict": "pass"}).json()
    idx_card = patched["cards"]["mcp:index:300"]
    assert abs(idx_card["weight_force_n"] - 0.981) < 0.01
    assert abs(idx_card["torque_nm"] - 0.0392) < 0.001
    assert abs(idx_card["force_n"] - 0.491) < 0.01

"""Hand a hanging-weight cycle to the board, to run with no computer attached.

The motors forget full turns when they lose power, so the board cannot be
given the bench's A and B as numbers. It is given them relative to where each
weight rests when its motor lets go — the place every power cut puts it. This
operation lets the weights down the same way, reads where they come to rest,
stores the program on the board and starts it. From then on the board starts
it at every power-up; the console stays off the bus until it is stopped.
"""

from __future__ import annotations

import math
import time

from orca_ui.hand import boardrun
from orca_ui.hand.operations import hand_ops
from orca_ui.hand.operations.base import OpContext, Operation

MAX_SPEED_DEG_S = 1500.0
REST_STILL_S = 2.0
REST_STILL_DEG = 0.3
REST_TIMEOUT_S = 60.0
# A set this far below the rest is taken as "at the rest"; further is a mistake.
BELOW_REST_TICKS = 230


class BoardRunOperation(Operation):
    kind = "board_run"

    @classmethod
    def validate(cls, service, params: dict) -> dict:
        from orca_ui.hand.service import ServiceError

        session = service.session
        if session is None:
            raise ServiceError("hand not connected", status_code=503)
        if not session.caps.motors:
            raise ServiceError("no motor bus in this session", status_code=409)
        board = service.supervisor.status().board_run
        if board is None or not board["capable"]:
            raise ServiceError(
                "this board's firmware cannot run alone — flash the standalone "
                f"firmware (FW {boardrun.MIN_FW}) from orca_firmware first", status_code=409)

        def number(key, default, lo, hi, unit=""):
            try:
                value = float(params.get(key, default))
            except (TypeError, ValueError):
                raise ServiceError(f"{key} must be a number")
            if not math.isfinite(value) or not lo <= value <= hi:
                raise ServiceError(f"{key} must be {lo:g}..{hi:g}{unit}")
            return value

        out = {
            "speed_deg_s": number("speed_deg_s", 180.0, 2.0, MAX_SPEED_DEG_S, "°/s"),
            "accel_deg_s2": number("accel_deg_s2", 900.0, 50.0, 50_000.0, "°/s²"),
            "hold_s": number("hold_s", 1.0, 0.0, 60.0, " s"),
            "pause_temp_c": number("pause_temp_c", 62.0, 30.0, 90.0, " °C"),
            "resume_temp_c": number("resume_temp_c", 56.0, 20.0, 89.0, " °C"),
        }
        if out["resume_temp_c"] >= out["pause_temp_c"]:
            raise ServiceError("resume_temp_c must be below pause_temp_c")
        raw = params.get("motors")
        if not isinstance(raw, list) or not 1 <= len(raw) <= 8:
            raise ServiceError("motors must list one to eight {id, bottom_deg, top_deg}")
        known = [int(m) for m in session.hand.config.motor_ids]
        motors = []
        for item in raw:
            try:
                motor = {"id": int(item["id"]), "bottom_deg": float(item["bottom_deg"]),
                         "top_deg": float(item["top_deg"])}
            except (KeyError, TypeError, ValueError):
                raise ServiceError("each motor needs id, bottom_deg and top_deg")
            if motor["id"] not in known or motor["id"] in [m["id"] for m in motors]:
                raise ServiceError(f"motor id {motor['id']} is unknown or listed twice")
            stroke = round((motor["top_deg"] - motor["bottom_deg"]) * boardrun.TICKS_PER_DEG)
            if stroke == 0 or abs(stroke) > boardrun.MAX_TRAVEL_TICKS:
                raise ServiceError(f"motor id {motor['id']}: A and B must differ, by 20 turns at most")
            motors.append(motor)
        out["motors"] = motors
        return out

    def run(self, ctx: OpContext) -> dict:
        service = ctx.service
        supervisor = service.supervisor
        session = service.session
        if session is None:
            raise RuntimeError("hand not connected")
        hand = session.hand
        config = supervisor.config
        p = self.params
        ids = [m["id"] for m in p["motors"]]

        ctx.set_phase("releasing", detail="letting the weights down to their rest")
        service.disable_torque()
        rest = self._wait_for_rest(ctx, hand, ids)

        motors = []
        for m in p["motors"]:
            ticks = lambda deg: round(deg * boardrun.TICKS_PER_DEG)  # noqa: E731
            rest_ticks = ticks(rest[m["id"]])
            stroke = ticks(m["top_deg"]) - ticks(m["bottom_deg"])
            lift = 1 if stroke > 0 else -1
            rise = (ticks(m["bottom_deg"]) - rest_ticks) * lift
            if rise < -BELOW_REST_TICKS:
                raise RuntimeError(
                    f"motor id {m['id']}: A is {-rise / boardrun.TICKS_PER_DEG:.0f}° below where "
                    "the weight came to rest — set A with the weight hanging, then try again")
            if rise > boardrun.MAX_TRAVEL_TICKS:
                raise RuntimeError(f"motor id {m['id']}: A is more than 20 turns above the rest")
            motors.append({"id": m["id"], "rise": max(0, rise) * lift, "stroke": stroke,
                           "rest_angle": rest_ticks % 4096,
                           "goal_current": min(2047, max(0, int(getattr(config, "max_current", 0) or 0)))})
            ctx.log(f"motor id {m['id']}: rests at {rest[m['id']]:.1f}°, bottom "
                    f"{max(0, rise) / boardrun.TICKS_PER_DEG:.0f}° above it, stroke "
                    f"{abs(stroke) / boardrun.TICKS_PER_DEG:.0f}°")
        line = boardrun.program_line(
            run_id=int(time.time()) % 65000 + 1, baud=int(config.baudrate or 1_000_000),
            speed_deg_s=p["speed_deg_s"], accel_deg_s2=p["accel_deg_s2"], hold_s=p["hold_s"],
            pause_c=p["pause_temp_c"], resume_c=p["resume_temp_c"], motors=motors)

        ctx.check_stop()
        ctx.set_phase("handing over", detail="storing the program on the board")
        lease = supervisor.enter_maintenance(self.kind)
        try:
            port = hand_ops.resolve_motor_port(config, lease.presence)
            if not port:
                raise RuntimeError("no motor bus port found — is the board still plugged in?")
            status = boardrun.start(port, line)
        finally:
            supervisor.exit_maintenance()
        ctx.log("the board runs the cycle by itself now, and again at every power-up — "
                "the laptop can be unplugged")
        return {"run_id": status["run_id"], "motors": motors}

    @staticmethod
    def _wait_for_rest(ctx: OpContext, hand, ids: list[int]) -> dict[int, float]:
        """Motor angles (deg) once every listed shaft has stood still."""
        t0 = time.monotonic()
        mark: dict[int, float] = {}
        still_since = t0
        while True:
            ctx.check_stop()
            now = time.monotonic()
            positions = hand.get_motor_pos(as_dict=True)
            angle = {i: math.degrees(float(positions[i])) for i in ids}
            if not mark or any(abs(angle[i] - mark[i]) > REST_STILL_DEG for i in ids):
                mark, still_since = angle, now
            elif now - still_since >= REST_STILL_S:
                return angle
            if now - t0 > REST_TIMEOUT_S:
                raise RuntimeError("a weight did not come to rest within a minute")
            ctx.sleep(0.1)

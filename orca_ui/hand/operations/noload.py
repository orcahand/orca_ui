"""No-load run for the motor bench: one motor with nothing on its shaft
strokes between its two captured ends at a series of speeds, and the
current it draws at constant speed is its own drag — motor, gearbox and
bearings together.

Each stroke is a trapezoid in position control. Only the cruise part is
measured: past the acceleration ramp and a short lag for the shaft to
settle onto the ramp's speed, and before the deceleration. Strokes toward
higher shaft degrees and toward lower ones are kept apart, because a
gearbox rarely drags the same both ways. Per speed and direction the run
reports the mean current, its spread and the measured speed; over the
commanded speeds it fits ``current = coulomb + viscous × speed`` per direction, the
constant drag and the part that grows with speed.

Currents are the motor's reading in mA, signed along the stroke; the page
turns them into torque with the datasheet. A free shaft at constant speed
is always driven along its motion, so readings that come out against it
on the whole mean the motor reports current the other way round: they are
turned over (``current_sign`` -1). The reading at rest, taken in the pauses at the ends, is
reported beside them: what the motor reads without turning.
"""

from __future__ import annotations

import logging
import math
import time

import numpy as np

from orca_ui.bench import assignments_of
from orca_ui.hand.operations.base import OpContext, Operation
from orca_ui.hand.operations.bench import (
    STREAM_HZ,
    _deg,
    _finite,
    check_shaft_range,
    leg_duration,
    leg_fraction,
)
from orca_ui.hand.operations.events import OperationStopped
from orca_ui.hand.states import ControlSource

logger = logging.getLogger(__name__)

MAX_SPEEDS = 12
MAX_SPEED_DEG_S = 3000.0
DEFAULT_ACCEL_DEG_S2 = 1500.0
SAMPLE_PERIOD_S = 0.02
# After the ramp the shaft lags its command for a moment; skip it.
CRUISE_LAG_S = 0.15
DWELL_S = 0.3
PUBLISH_PERIOD_S = 0.2
MIN_CRUISE_SAMPLES = 3
FALLBACK_MAX_TEMP_C = 70.0


class _Stroke:
    """One trapezoid leg from ``start`` to ``end`` at ``speed``."""

    def __init__(self, start: float, end: float, speed: float, accel: float, now: float):
        self.start, self.end, self.speed, self.accel = start, end, speed, accel
        self.distance = end - start
        self.sign = 1 if self.distance > 0 else -1
        self.t0 = now
        self.duration = leg_duration("trapezoid", self.distance, speed, accel)
        top = min(speed, math.sqrt(accel * abs(self.distance)))
        ramp = top / accel
        self.cruise = (ramp + CRUISE_LAG_S, self.duration - ramp)

    def command(self, now: float) -> float:
        f = leg_fraction("trapezoid", now - self.t0, self.duration, self.distance,
                         self.speed, self.accel)
        return self.start + self.distance * f

    def cruising(self, now: float) -> bool:
        t = now - self.t0
        return self.cruise[0] <= t <= self.cruise[1]

    def done(self, now: float) -> bool:
        return now - self.t0 >= self.duration


class _Bin:
    def __init__(self):
        self.n = 0
        self.sum = 0.0
        self.sq = 0.0
        self.vel = 0.0

    def add(self, current: float, velocity: float) -> None:
        self.n += 1
        self.sum += current
        self.sq += current * current
        self.vel += velocity

    def row(self) -> dict | None:
        if self.n < MIN_CRUISE_SAMPLES:
            return None
        mean = self.sum / self.n
        var = max(0.0, self.sq / self.n - mean * mean)
        return {"current": round(mean, 2), "spread": round(math.sqrt(var), 2),
                "speed_deg_s": round(self.vel / self.n, 1), "samples": self.n}


def _fit(points: list[tuple[float, float]]) -> dict | None:
    """Least squares current = coulomb + viscous × speed."""
    if not points:
        return None
    if len(points) == 1:
        return {"coulomb": round(points[0][1], 2), "viscous": None}
    xs = np.array([p[0] for p in points])
    ys = np.array([p[1] for p in points])
    if np.ptp(xs) < 1e-6:
        return {"coulomb": round(float(ys.mean()), 2), "viscous": None}
    slope, intercept = np.polyfit(xs, ys, 1)
    return {"coulomb": round(float(intercept), 2), "viscous": round(float(slope), 5)}


class MotorNoLoadOperation(Operation):
    kind = "motor_noload"
    control_source = ControlSource.OPERATION

    @classmethod
    def validate(cls, service, params: dict) -> dict:
        from orca_ui.hand.service import ServiceError

        session = service.session
        if session is None:
            raise ServiceError("hand not connected", status_code=503)
        if not session.caps.motors:
            raise ServiceError("no motor bus in this session", status_code=409)
        hand = session.hand
        try:
            motor_id = int(params.get("id"))
            lo = _finite(params.get("from_deg"))
            hi = _finite(params.get("to_deg"))
        except (TypeError, ValueError):
            raise ServiceError("needs an integer id and finite from_deg / to_deg")
        if motor_id not in [int(m) for m in hand.config.motor_ids]:
            raise ServiceError(f"unknown motor {motor_id}")
        if motor_id not in set(service.held_motors()):
            raise ServiceError(f"motor id {motor_id} is released — hold it first",
                               status_code=409)
        check_shaft_range(motor_id, lo, hi, getattr(hand, "motor_limits_dict", None) or {})
        raw = params.get("speeds_deg_s")
        if not isinstance(raw, list) or not 1 <= len(raw) <= MAX_SPEEDS:
            raise ServiceError(f"speeds_deg_s needs 1..{MAX_SPEEDS} speeds")
        try:
            speeds = sorted({_finite(v) for v in raw})
        except ValueError:
            raise ServiceError("speeds must be numbers")
        if speeds[0] <= 0 or speeds[-1] > MAX_SPEED_DEG_S:
            raise ServiceError(f"speeds must be above 0 and at most {MAX_SPEED_DEG_S:g}°/s")
        try:
            strokes = int(params.get("strokes", 6))
            accel = _finite(params.get("accel_deg_s2", DEFAULT_ACCEL_DEG_S2))
        except (TypeError, ValueError):
            raise ServiceError("strokes must be an integer and accel_deg_s2 a number")
        if not 2 <= strokes <= 100:
            raise ServiceError("strokes per speed must be 2..100")
        if not 50 <= accel <= 50_000:
            raise ServiceError("accel_deg_s2 must be 50..50000")
        span = abs(hi - lo)
        for speed in speeds:
            ramp = speed * speed / accel
            cruise = (span - ramp) / speed if span > ramp else 0.0
            if cruise - CRUISE_LAG_S < MIN_CRUISE_SAMPLES * SAMPLE_PERIOD_S * 2:
                raise ServiceError(
                    f"{speed:g}°/s leaves no constant-speed stretch on a {span:.0f}° "
                    "range — widen the range, raise the acceleration or drop that speed")
        max_temp = float(getattr(hand.motor_client, "max_operating_temp_c", None)
                         or FALLBACK_MAX_TEMP_C)
        try:
            temp_limit = _finite(params.get("temp_limit_c", min(60.0, max_temp)))
        except ValueError:
            raise ServiceError("temp_limit_c must be a number")
        return {"id": motor_id, "from_deg": lo, "to_deg": hi, "speeds_deg_s": speeds,
                "strokes": strokes, "accel_deg_s2": accel,
                "temp_limit_c": min(temp_limit, max_temp)}

    def run(self, ctx: OpContext) -> dict:
        from orca_ui.hand.service import ServiceError

        service = ctx.service
        session = service.session
        if session is None:
            raise ServiceError("hand not connected", status_code=503)
        p = self.params
        self._service = service
        self._hand = session.hand
        self._id = p["id"]
        self._index = [int(m) for m in self._hand.config.motor_ids].index(self._id)
        number = assignments_of(self._hand.config).get(self._id)
        self._label = f"{number} (id {self._id})" if number is not None else f"id {self._id}"
        self._t0 = time.monotonic()
        self._temp: float | None = None
        self._steps: list[dict] = []
        self._rest = _Bin()
        self._step = 0
        self._stroke_n = 0
        self._live: dict = {}
        self._temp_start: float | None = None
        self._last_publish = 0.0
        self._stop_reason: str | None = None

        speeds = p["speeds_deg_s"]
        ctx.log(f"no-load run: motor {self._label} strokes {p['from_deg']:.0f}° ↔ "
                f"{p['to_deg']:.0f}° at {', '.join(f'{s:g}' for s in speeds)} °/s, "
                f"{p['strokes']} strokes each")
        service.set_direct_motor_mode(True, from_operation=True)
        try:
            self._temp_start = self._temp = self._read_temp()
            here = _deg(self._hand.get_motor_pos(as_dict=True)[self._id])
            ends = (p["from_deg"], p["to_deg"])
            start = min(ends, key=lambda e: abs(e - here))
            ctx.set_phase("approach", detail="to the near end", progress=0.0)
            self._move(ctx, _Stroke(here, start, speeds[0], p["accel_deg_s2"], time.monotonic()),
                       None)
            pos = start
            for i, speed in enumerate(speeds):
                self._step = i
                bins = {1: _Bin(), -1: _Bin()}
                for k in range(p["strokes"]):
                    self._stroke_n = k
                    end = ends[1] if pos == ends[0] else ends[0]
                    ctx.set_phase("measuring", detail=f"{speed:g}°/s, stroke {k + 1}/{p['strokes']}",
                                  progress=(i + k / p["strokes"]) / len(speeds))
                    stroke = _Stroke(pos, end, speed, p["accel_deg_s2"], time.monotonic())
                    self._move(ctx, stroke, bins[stroke.sign])
                    pos = end
                    self._dwell(ctx)
                row = {"speed_deg_s": speed, "up": bins[1].row(), "down": bins[-1].row(),
                       "temp_c": self._temp}
                self._steps.append(row)
                ctx.log(f"  {speed:g}°/s: up {_fmt(row['up'])}, down {_fmt(row['down'])}")
                self._publish(ctx, force=True)
            self._stop_reason = "done"
        except _TooHot as hot:
            self._stop_reason = "temp"
            ctx.log(f"auto-stop: {hot}")
        except OperationStopped:
            self._stop_reason = "stopped"
            raise
        finally:
            self._hold()
            service.set_direct_motor_mode(False, from_operation=True)
            self._publish(ctx, force=True)
        report = self._report()
        fit = report["fit"]
        ctx.log(f"no-load drag: up {_fmt_fit(fit['up'])}; down {_fmt_fit(fit['down'])}"
                + ("" if report["current_sign"] > 0 else " (current read reversed, turned over)"))
        return report

    # ----- motion -----------------------------------------------------------------

    def _move(self, ctx: OpContext, stroke: _Stroke, into: _Bin | None) -> None:
        dt = 1.0 / STREAM_HZ
        next_t = time.monotonic()
        last_sample = 0.0
        last_temp = time.monotonic()
        while True:
            ctx.check_stop()
            now = time.monotonic()
            cmd = stroke.command(now)
            self._hand.write_motor_pos([self._id], np.asarray([math.radians(cmd)], dtype=float))
            if now - last_sample >= SAMPLE_PERIOD_S:
                last_sample = now
                self._sample(cmd, stroke, into, now)
            if now - last_temp >= 1.0:
                last_temp = now
                self._temp = self._read_temp()
            self._publish(ctx)
            if stroke.done(now):
                return
            next_t += dt
            delay = next_t - time.monotonic()
            if delay > 0:
                ctx.sleep(delay)
            else:
                next_t = time.monotonic()

    def _dwell(self, ctx: OpContext) -> None:
        """A pause at the end; once the shaft has settled its reading is the
        motor's at rest: whatever it draws that is not drag."""
        t0 = time.monotonic()
        while (now := time.monotonic()) < t0 + DWELL_S:
            ctx.check_stop()
            if now - t0 >= CRUISE_LAG_S:
                try:
                    state = self._hand.get_motor_state()
                    self._rest.add(float(state.current[self._index]),
                                   _deg(state.velocity[self._index]))
                except Exception:
                    pass
            ctx.sleep(SAMPLE_PERIOD_S)

    def _sample(self, cmd: float, stroke: _Stroke, into: _Bin | None, now: float) -> None:
        try:
            state = self._hand.get_motor_state()
        except Exception:
            return
        pos = _deg(state.position[self._index])
        vel = _deg(state.velocity[self._index])
        cur = float(state.current[self._index])
        cruising = into is not None and stroke.cruising(now)
        if cruising:
            # Along the stroke: positive while the motor drives it.
            into.add(cur * stroke.sign, vel * stroke.sign)
        self._live = {"cmd_deg": round(cmd, 2), "position_deg": round(pos, 2),
                      "velocity_deg_s": round(vel, 1), "current": round(cur, 1),
                      "cruising": cruising}

    def _read_temp(self) -> float | None:
        try:
            temp = float(self._hand.get_motor_temp(as_dict=True)[self._id])
        except Exception:
            return self._temp
        if temp >= self.params["temp_limit_c"]:
            raise _TooHot(f"motor {self._label} at {temp:.0f} °C, "
                          f"limit {self.params['temp_limit_c']:g} °C")
        return temp

    def _hold(self) -> None:
        if not self._service.supervisor.status().torque_enabled:
            return
        try:
            position = self._hand.get_motor_pos(as_dict=True)[self._id]
            self._hand.write_motor_pos([self._id], np.asarray([position], dtype=float))
        except Exception:
            logger.exception("could not hold motor %s after the no-load run", self._id)

    # ----- report -----------------------------------------------------------------

    def _current_sign(self) -> int:
        currents = [r[side]["current"] for r in self._steps for side in ("up", "down")
                    if r[side] is not None]
        return -1 if currents and sum(currents) < 0 else 1

    def _oriented(self, sign: int) -> list[dict]:
        if sign > 0:
            return list(self._steps)
        return [{**r, **{side: (None if r[side] is None else
                                {**r[side], "current": -r[side]["current"]})
                         for side in ("up", "down")}}
                for r in self._steps]

    @staticmethod
    def _fits(steps: list[dict]) -> dict:
        out = {}
        for side in ("up", "down"):
            points = [(r["speed_deg_s"], r[side]["current"])
                      for r in steps if r[side] is not None]
            out[side] = _fit(points)
        return out

    def _report(self) -> dict:
        p = self.params
        sign = self._current_sign()
        steps = self._oriented(sign)
        return {
            "motor_id": self._id,
            "from_deg": p["from_deg"],
            "to_deg": p["to_deg"],
            "speeds_deg_s": p["speeds_deg_s"],
            "strokes": p["strokes"],
            "step": self._step,
            "stroke": self._stroke_n,
            "steps": steps,
            "fit": self._fits(steps),
            "current_sign": sign,
            "rest": self._rest.row(),
            "temp_start_c": self._temp_start,
            "temp_c": self._temp,
            "elapsed_s": round(time.monotonic() - self._t0, 1),
            "stop_reason": self._stop_reason,
            "live": dict(self._live),
        }

    def _publish(self, ctx: OpContext, force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - self._last_publish < PUBLISH_PERIOD_S:
            return
        self._last_publish = now
        ctx.set_extra(self._report())


class _TooHot(Exception):
    pass


def _fmt(row: dict | None) -> str:
    if row is None:
        return "no cruise samples"
    return f"{row['current']:.1f} ± {row['spread']:.1f} at {row['speed_deg_s']:.0f}°/s"


def _fmt_fit(fit: dict | None) -> str:
    if fit is None:
        return "—"
    if fit["viscous"] is None:
        return f"{fit['coulomb']:.1f}"
    return f"{fit['coulomb']:.1f} + {fit['viscous'] * 100:.2f} per 100°/s"

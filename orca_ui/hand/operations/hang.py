"""Hanging-weight endurance run for the motor bench: one or more stations,
each a motor lifting its own known weight through a tendon (and whatever
tubes it runs in). All stations lift together, hold, lower together and hold
— cycle after cycle, for hours.

Lifting, a motor carries the weight plus the friction; lowering, the weight
less the friction. Measured over the constant-speed middle of each stroke,
half their difference is the friction between spool and weight and half
their sum is the weight as the motor sees it — against the weighed mass that
checks the current-to-force conversion on every cycle.

Standing still the reading is the position controller's effort, proportional
to torque, so the two holds give the friction too: holding after the lift it
carries the weight plus the friction, after lowering the weight less it. That
friction includes the motor's own gearbox; a calibration run (``run_type``
``calibration``) hangs the same weight straight from the spool, no tube, and
keeps the motor's friction per weight in ``hang_calibration.yaml`` — a tube run
then subtracts it to leave the tube's.

A station past ``pause_c`` rests with its weight at the bottom until it is
back at ``resume_c``, while the others carry on. A station whose strokes end
far from their goal twice in a row, that latches a hardware error, or that
reaches the temperature limit drops out; the run goes on while any station
is left. The run never lets go of a weight: whatever ends it, every motor
that still has torque holds where it is.
"""

from __future__ import annotations

import logging
import math
import os
import statistics
import threading
import time
from datetime import datetime

import numpy as np

from orca_ui.bench import assignments_of
from orca_ui.hand.operations.base import OpContext, Operation
from orca_ui.hand.operations.bench import (
    STREAM_HZ,
    _CsvLog,
    _deg,
    _finite,
    check_shaft_range,
    cycle_log_dir,
)
from orca_ui.hand.operations.events import OperationStopped
from orca_ui.hand.operations.noload import CRUISE_LAG_S, _Bin, _Stroke
from orca_ui.hand.states import ControlSource

logger = logging.getLogger(__name__)

G = 9.81
SAMPLE_PERIOD_S = 0.02
SETTLE_S = 0.3
PUBLISH_PERIOD_S = 0.5
FAULT_CHECK_S = 2.0
END_TOL_DEG = 10.0
OUTSIDE_TOL_DEG = 30.0  # how far outside A–B a shaft may sit when a run starts
STALLS_TO_STOP = 2
PAUSE_MAX_S = 45 * 60
MIN_SIGN_MA = 5.0
MAX_SPEED_DEG_S = 1500.0
APPROACH_DEG_S = 90.0
HISTORY_MAX_ROWS = 4000
FALLBACK_MAX_TEMP_C = 70.0
DEFAULT_NM_PER_MA = 1.0 / 0.88 / 1000  # XC330-T288 at 12 V
MIN_HOLD_SUM = 10.0  # lift + lower hold readings below this carry no weight to divide by
SWAPPED_SAG_DEG = 0.15  # mean hold sag along the lift past which the weight hangs toward B
RUN_TYPES = ("tube", "calibration")
CALIBRATION_FILE = "hang_calibration.yaml"
MASS_TOL_KG = 0.001
MIN_CAL_CYCLES = 20

HISTORY_KEYS = (
    "cycle", "t_s", "up_ma", "down_ma", "hold_top_ma", "hold_bottom_ma", "up_n", "down_n",
    "friction_n", "weight_n", "weight_pct", "loss_pct", "peak_ma", "temp_c", "cycle_s", "end_err_deg",
    "hold_friction_n", "hold_friction_pct", "motor_friction_n", "tube_friction_n",
)
LOG_COLUMNS = ("time", "event", "run_type", "mass_kg", "motor_id", "ptfe", "angle_deg", "phase", "target_deg", "position_deg",
               "velocity_deg_s", "current_ma", "speed_deg_s") + HISTORY_KEYS

STOP_REASONS = {
    "done": "all cycles done",
    "duration": "run time reached",
    "stopped": "stopped by the operator",
    "estop": "e-stop",
    "out": "every station dropped out",
    "fault": "the motors stopped answering",
    "error": "error",
}
OUT_REASONS = {
    "temp": "temperature limit",
    "cooling": "did not cool down while resting",
    "stall": "strokes ended far from their goal twice in a row",
    "fault": "latched a hardware error",
    "swapped": "the weight pulls toward B — A and B are swapped",
}


# ----- history -------------------------------------------------------------------------


def _mean_row(rows: list[dict]) -> dict:
    out = dict(rows[-1])
    for key in HISTORY_KEYS:
        if key in ("cycle", "t_s"):
            continue
        values = [r[key] for r in rows if r.get(key) is not None]
        out[key] = round(sum(values) / len(values), 3) if values else None
    return out


class _History:
    """One row per cycle; past the cap neighbouring rows are averaged and the
    stride doubles, so a night's run still fits in one payload."""

    def __init__(self):
        self._lock = threading.Lock()
        self.stride = 1
        self.rows: list[dict] = []
        self._pending: list[dict] = []

    def add(self, row: dict) -> None:
        with self._lock:
            self._pending.append(row)
            if len(self._pending) < self.stride:
                return
            self.rows.append(_mean_row(self._pending))
            self._pending = []
            if len(self.rows) > HISTORY_MAX_ROWS:
                pairs = [self.rows[i:i + 2] for i in range(0, len(self.rows), 2)]
                self.rows = [_mean_row(p) for p in pairs]
                self.stride *= 2

    def payload(self) -> dict:
        with self._lock:
            return {"stride": self.stride, "rows": {k: [r.get(k) for r in self.rows] for k in HISTORY_KEYS}}


def empty_history(run_id: str | None) -> dict:
    return {"run_id": run_id, "motors": {}}


# ----- motor calibration, kept beside the config ---------------------------------------

_calibration_lock = threading.Lock()


def calibration_path(settings) -> str:
    return os.path.join(os.path.dirname(os.path.abspath(settings.config_path)), CALIBRATION_FILE)


def _same_mass(a: float, b: float) -> bool:
    return abs(a - b) <= MASS_TOL_KG + 1e-9


def _read_calibration(settings) -> dict[int, list[dict]]:
    import yaml

    path = calibration_path(settings)
    try:
        with open(path) as f:
            data = yaml.safe_load(f) or {}
    except FileNotFoundError:
        return {}
    except Exception:
        logger.exception("unreadable %s", path)
        return {}
    out: dict[int, list[dict]] = {}
    for key, points in (data.get("motors") or {}).items():
        try:
            motor_id = int(key)
            good = [p for p in points if isinstance(p, dict)
                    and all(math.isfinite(float(p[k])) for k in ("mass_kg", "weight_n", "friction_n"))]
        except (TypeError, ValueError, KeyError):
            continue
        if good:
            out[motor_id] = sorted(good, key=lambda p: p["mass_kg"])
    return out


def _write_calibration(settings, motors: dict[int, list[dict]]) -> None:
    import yaml

    data = {"motors": {m: points for m, points in sorted(motors.items()) if points}}
    with open(calibration_path(settings), "w") as f:
        yaml.safe_dump(data, f, sort_keys=False)


def calibration_fit(points: list[dict]) -> dict | None:
    """Least squares motor friction = a + b × weight (N), from two weights or more."""
    if len({round(p["mass_kg"] / MASS_TOL_KG) for p in points}) < 2:
        return None
    xs = [float(p["weight_n"]) for p in points]
    ys = [float(p["friction_n"]) for p in points]
    mx, my = sum(xs) / len(xs), sum(ys) / len(ys)
    sxx = sum((x - mx) ** 2 for x in xs)
    if sxx < 1e-9:
        return None
    b = sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / sxx
    return {"a": round(my - b * mx, 4), "b": round(b, 5), "n": len(points)}


def motor_friction_at(points: list[dict], mass_kg: float) -> float | None:
    """The motor's own friction at a weight: off the fit, or a point at that very weight."""
    fit = calibration_fit(points)
    if fit is not None:
        return fit["a"] + fit["b"] * mass_kg * G
    same = [p for p in points if _same_mass(float(p["mass_kg"]), mass_kg)]
    return float(same[-1]["friction_n"]) if same else None


def load_calibration(settings) -> dict:
    with _calibration_lock:
        motors = _read_calibration(settings)
    return {"motors": {str(m): {"points": points, "fit": calibration_fit(points)}
                       for m, points in motors.items()}}


def save_calibration_point(settings, motor_id: int, point: dict) -> None:
    """Keep one point; a point at the same weight (±1 g) is replaced."""
    with _calibration_lock:
        motors = _read_calibration(settings)
        kept = [p for p in motors.get(motor_id, []) if not _same_mass(float(p["mass_kg"]), point["mass_kg"])]
        motors[motor_id] = sorted(kept + [point], key=lambda p: p["mass_kg"])
        _write_calibration(settings, motors)


def delete_calibration(settings, motor_id: int, mass_kg: float | None = None) -> dict:
    """Drop one motor's point at a weight (±1 g), or all its points."""
    from orca_ui.hand.service import ServiceError

    with _calibration_lock:
        motors = _read_calibration(settings)
        points = motors.get(motor_id, [])
        kept = [] if mass_kg is None else [p for p in points if not _same_mass(float(p["mass_kg"]), mass_kg)]
        if len(kept) == len(points):
            at = "" if mass_kg is None else f" at {mass_kg:g} kg"
            raise ServiceError(f"no calibration for motor id {motor_id}{at}", status_code=404)
        motors[motor_id] = kept
        _write_calibration(settings, motors)
    return load_calibration(settings)


# ----- one station -----------------------------------------------------------------------


class _Station:
    def __init__(self, spec: dict, index: int, label: str, n_per_ma: float, weight_n: float):
        self.id = spec["id"]
        self.bottom = spec["bottom_deg"]
        self.top = spec["top_deg"]
        self.ptfe = spec.get("ptfe")  # PTFE liner in this station's tube; None on calibration runs
        self.angle = spec.get("angle_deg")  # angle of the thread between motor and bearing
        self.index = index
        self.label = label
        self.n_per_ma = n_per_ma
        self.mass = spec["mass_kg"]
        self.weight_n = weight_n
        self.lift = 1 if self.top > self.bottom else -1
        self.sign = 1
        self.sign_known = True  # False until a light weight's first cycle settles it
        self.motor_friction_n: float | None = None
        self.hold_frictions: list[tuple[float, float, float | None]] = []  # (N, %, °C) per cycle
        self.holds: list[tuple[int, float, float, float | None]] = []  # (cycle, after lift, after lowering, °C)
        self.state = "active"  # active | resting | out
        self.out_reason: str | None = None
        self.out_why: str | None = None
        self.rest_since: float | None = None
        self.pauses = 0
        self.paused_s = 0.0
        self.cycles = 0
        self.stalls = 0
        self.peak = 0.0
        self.temp: float | None = None
        self.temp_start: float | None = None
        self.last_row: dict | None = None
        self.history = _History()
        self.live: dict = {}
        self.bins: dict[str, _Bin] = {}

    def report(self) -> dict:
        return {
            "motor_id": self.id, "label": self.label, "bottom_deg": self.bottom, "top_deg": self.top, "ptfe": self.ptfe, "angle_deg": self.angle,
            "mass_kg": self.mass, "weight_n": round(self.weight_n, 3),
            "state": self.state, "out_reason": self.out_reason,
            "out_detail": self.out_why or OUT_REASONS.get(self.out_reason or ""),
            "cycle": self.cycles, "temp_c": self.temp, "temp_start_c": self.temp_start,
            "pauses": self.pauses, "paused_s": round(self.paused_s, 1), "current_sign": self.sign,
            "motor_friction_n": None if self.motor_friction_n is None else round(self.motor_friction_n, 4),
            "last": self.last_row, "live": dict(self.live),
        }


# ----- the operation -------------------------------------------------------------------


class _Stop(Exception):
    def __init__(self, reason: str, why: str):
        super().__init__(why)
        self.reason = reason
        self.why = why


class MotorHangOperation(Operation):
    kind = "motor_hang"
    control_source = ControlSource.OPERATION
    log_columns = LOG_COLUMNS
    uses_calibration = True  # a tube run subtracts each motor's own friction

    def __init__(self, params: dict):
        super().__init__(params)
        self._stations: list[_Station] = []
        self._run_id: str | None = None

    @classmethod
    def validate(cls, service, params: dict) -> dict:
        from orca_ui.hand.service import ServiceError

        session = service.session
        if session is None:
            raise ServiceError("hand not connected", status_code=503)
        if not session.caps.motors:
            raise ServiceError("no motor bus in this session", status_code=409)
        hand = session.hand

        def number(key, default, lo, hi, unit=""):
            raw = params.get(key, default)
            try:
                value = _finite(raw)
            except ValueError:
                raise ServiceError(f"{key} must be a number")
            if not lo <= value <= hi:
                raise ServiceError(f"{key} must be {lo:g}..{hi:g}{unit}")
            return value

        run_type = params.get("run_type", "tube")
        if run_type not in RUN_TYPES:
            raise ServiceError(f"run_type must be one of {', '.join(RUN_TYPES)}")
        mass = number("mass_kg", None, 0.01, 20.0, " kg")
        radius = number("spool_radius_mm", 10.0, 1.0, 100.0, " mm")
        nm_per_ma = number("nm_per_ma", DEFAULT_NM_PER_MA, 1e-5, 0.1)
        speed = number("speed_deg_s", 180.0, 1.0, MAX_SPEED_DEG_S, "°/s")
        accel = number("accel_deg_s2", 900.0, 50.0, 50_000.0, "°/s²")
        hold = number("hold_s", 1.0, 0.0, 30.0, " s")
        cycles = int(number("cycles", 0, 0, 10_000_000))
        duration_h = number("duration_h", 0.0, 0.0, 240.0, " h")

        raw = params.get("motors")
        if not isinstance(raw, list) or not raw:
            raise ServiceError("motors must list at least one {id, bottom_deg, top_deg}")
        known = [int(m) for m in hand.config.motor_ids]
        held = set(service.held_motors())
        limits = getattr(hand, "motor_limits_dict", None) or {}
        try:
            positions = hand.get_motor_pos(as_dict=True)
        except Exception:
            raise ServiceError("cannot read the motor positions", status_code=409)
        motors = []
        for entry in raw:
            try:
                motor_id = int(entry["id"])
                bottom = _finite(entry["bottom_deg"])
                top = _finite(entry["top_deg"])
            except (TypeError, ValueError, KeyError):
                raise ServiceError("each motor needs an integer id and finite bottom_deg / top_deg")
            own = entry.get("mass_kg")
            if own is not None:
                try:
                    own = _finite(own)
                except (TypeError, ValueError):
                    raise ServiceError(f"motor {motor_id}: mass_kg must be a number")
                if not 0.01 <= own <= 20.0:
                    raise ServiceError(f"motor {motor_id}: mass_kg must be 0.01..20 kg")
            ptfe = entry.get("ptfe")
            if ptfe is not None and not isinstance(ptfe, bool):
                raise ServiceError(f"motor {motor_id}: ptfe must be true or false")
            angle = entry.get("angle_deg")
            if angle is not None:
                try:
                    angle = _finite(angle)
                except (TypeError, ValueError):
                    raise ServiceError(f"motor {motor_id}: angle_deg must be a number")
                if not 0.0 <= angle <= 360.0:
                    raise ServiceError(f"motor {motor_id}: angle_deg must be 0–360°")
            if motor_id not in known:
                raise ServiceError(f"unknown motor {motor_id}")
            if any(m["id"] == motor_id for m in motors):
                raise ServiceError(f"motor {motor_id} is listed twice")
            if motor_id not in held:
                raise ServiceError(f"motor id {motor_id} is released — hold it first", status_code=409)
            check_shaft_range(motor_id, bottom, top, limits)
            here = _deg(positions[motor_id]) if motor_id in positions else None
            lo, hi = sorted((bottom, top))
            if here is None or not lo - OUTSIDE_TOL_DEG <= here <= hi + OUTSIDE_TOL_DEG:
                where = "unreadable" if here is None else f"at {here:.0f}°"
                raise ServiceError(
                    f"motor id {motor_id} is {where}, outside A–B ({bottom:.0f}°..{top:.0f}°) — "
                    "set A and B again (a reboot or power cycle renumbers the position)", status_code=409)
            span = hi - lo
            ramp = speed * speed / accel
            cruise = (span - ramp) / speed if span > ramp else 0.0
            if cruise - CRUISE_LAG_S < 0.1:
                raise ServiceError(f"motor id {motor_id}: {speed:g}°/s leaves no constant-speed stretch "
                                   f"on its {span:.0f}° stroke — lift higher or slow down")
            motors.append({"id": motor_id, "bottom_deg": bottom, "top_deg": top, "ptfe": ptfe, "angle_deg": angle,
                           "mass_kg": mass if own is None else own})

        max_temp = float(getattr(hand.motor_client, "max_operating_temp_c", None) or FALLBACK_MAX_TEMP_C)
        limit = min(number("temp_limit_c", 65.0, 30.0, 100.0, " °C"), max_temp)
        pause = number("pause_c", min(58.0, limit - 2), 25.0, 100.0, " °C")
        resume = number("resume_c", 45.0, 20.0, 100.0, " °C")
        if not resume < pause < limit:
            raise ServiceError("needs resume_c < pause_c < temp_limit_c")

        ceiling = service.control_state().get("max_current")
        heaviest = max(m["mass_kg"] for m in motors)
        holding_ma = heaviest * G * radius / 1000 / nm_per_ma
        if ceiling is not None and holding_ma > 0.8 * float(ceiling):
            raise ServiceError(f"{heaviest:g} kg on a {radius:g} mm spool needs ~{holding_ma:.0f} mA just to "
                               f"hold it — over 80 % of the {float(ceiling):.0f} mA current ceiling; "
                               "raise the ceiling or hang less")

        return {"motors": motors, "run_type": run_type, "mass_kg": mass, "spool_radius_mm": radius,
                "nm_per_ma": nm_per_ma,
                "speed_deg_s": speed, "accel_deg_s2": accel, "hold_s": hold, "cycles": cycles,
                "duration_h": duration_h, "temp_limit_c": limit, "pause_c": pause, "resume_c": resume,
                "label": str(params.get("label") or "")[:80],
                "log_hz": number("log_hz", 10.0, 0.0, 50.0, " Hz"),
                "log_part_mb": number("log_part_mb", 50.0, 0.001, 2000.0, " MB")}

    def history(self) -> dict:
        return {"run_id": self._run_id,
                "motors": {str(s.id): s.history.payload() for s in self._stations}}

    # ----- run ----------------------------------------------------------------------

    def run(self, ctx: OpContext) -> dict:
        from orca_ui.hand.service import ServiceError

        service = ctx.service
        session = service.session
        if session is None:
            raise ServiceError("hand not connected", status_code=503)
        p = self.params
        self._ctx = ctx
        self._service = service
        self._hand = session.hand
        ids = [int(m) for m in self._hand.config.motor_ids]
        numbers = assignments_of(self._hand.config)
        n_per_ma = p["nm_per_ma"] / (p["spool_radius_mm"] / 1000)
        self._weight_n = p["mass_kg"] * G
        self._n_per_ma = n_per_ma
        self._stations = [
            _Station(m, ids.index(m["id"]),
                     f"{numbers[m['id']]} (id {m['id']})" if numbers.get(m["id"]) is not None else f"id {m['id']}",
                     n_per_ma, m["mass_kg"] * G)
            for m in p["motors"]
        ]
        self._run_id = getattr(ctx, "run_id", None) or datetime.now().strftime("hang-%H%M%S")
        self._t0 = time.monotonic()
        self._cycle = 0
        self._phase = "starting"
        self._last_publish = 0.0
        self._last_log = 0.0
        self._last_fault_check = 0.0
        self._last_temp = 0.0
        self._stop_reason: str | None = None
        self._stop_why: str | None = None
        self._read_fail_since: float | None = None
        self._calibrating = p["run_type"] == "calibration"
        self._started = datetime.now()
        self._csv = _CsvLog(self._log_dir(ctx.settings), self._started, int(p["log_part_mb"] * 1024 * 1024),
                            prefix=self._log_prefix(), columns=self.log_columns)
        self._csv.open()
        limits = []
        if p["cycles"]:
            limits.append(f"{p['cycles']} cycles")
        if p["duration_h"]:
            limits.append(f"{p['duration_h']:g} h")
        ctx.log(f"hanging-weight {'motor calibration (no tube)' if self._calibrating else 'tube test'}: "
                f"{len(self._stations)} station(s) "
                f"({', '.join(s.label for s in self._stations)}) lift "
                f"{' / '.join(f'{m:g}' for m in dict.fromkeys(s.mass for s in self._stations))} kg "
                f"at {p['speed_deg_s']:g}°/s, until {' or '.join(limits) if limits else 'stopped'} "
                f"· log {self._csv.name}")
        if self.uses_calibration and not self._calibrating:
            self._load_motor_friction(ctx.settings)

        service.set_direct_motor_mode(True, from_operation=True)
        try:
            self._read_temps(force=True)
            for s in self._stations:
                s.temp_start = s.temp
            positions = self._hand.get_motor_pos(as_dict=True)
            self._phase = "approach"
            ctx.set_phase("approach", detail="to the bottom", progress=0.0)
            self._move({s: _Stroke(_deg(positions[s.id]), s.bottom, min(p["speed_deg_s"], APPROACH_DEG_S),
                                   p["accel_deg_s2"], time.monotonic()) for s in self._active()}, None)
            self._detect_signs()
            while True:
                if p["cycles"] and self._cycle >= p["cycles"]:
                    self._stop_reason = "done"
                    break
                if p["duration_h"] and time.monotonic() - self._t0 >= p["duration_h"] * 3600:
                    self._stop_reason = "duration"
                    break
                if not any(s.state != "out" for s in self._stations):
                    self._stop_reason = "out"
                    break
                self._one_cycle()
        except _Stop as stop:
            self._stop_reason, self._stop_why = stop.reason, stop.why
            ctx.log(f"auto-stop: {stop.why}")
        except OperationStopped:
            self._stop_reason = "stopped" if service.supervisor.status().torque_enabled else "estop"
            raise
        except Exception as exc:
            self._stop_reason, self._stop_why = "error", str(exc)
            raise
        finally:
            self._hold([s for s in self._stations if s.out_reason != "fault"])
            service.set_direct_motor_mode(False, from_operation=True)
            self._write(time=datetime.now().isoformat(timespec="milliseconds"), event="end",
                        phase=self._stop_reason or "")
            self._csv.close()
            if self._calibrating and self._stop_reason not in (None, "error", "estop"):
                self._save_calibration(ctx.settings)
            try:
                self._finished(ctx)
            except Exception:
                logger.exception("could not close the hanging-weight run's records")
                ctx.log("could not write the run's summary")
            self._publish(force=True)
            ctx.log(f"hanging-weight run ended after {self._cycle} cycles: "
                    f"{self._stop_why or STOP_REASONS.get(self._stop_reason or '', '')}")
        return self._report()

    def _active(self) -> list[_Station]:
        return [s for s in self._stations if s.state == "active"]

    def _log_dir(self, settings) -> str:
        return cycle_log_dir(settings)

    def _log_prefix(self) -> str:
        return "hangcal" if self._calibrating else "hang"

    def _row_extra(self, st: _Station | None) -> dict:
        """More columns for a row of this station (``log_columns`` names them)."""
        return {}

    def _finished(self, ctx: OpContext) -> None:
        """The run is over and its log closed."""

    def _write(self, **fields) -> None:
        st = next((s for s in self._stations if s.id == fields.get("motor_id")), None)
        ptfe = st.ptfe if st and not self._calibrating else None
        self._csv.write(run_type=self.params["run_type"], mass_kg=st.mass if st else self.params["mass_kg"],
                        ptfe="" if ptfe is None else ("yes" if ptfe else "no"),
                        angle_deg="" if st is None or st.angle is None else st.angle,
                        **self._row_extra(st), **fields)

    # ----- motor calibration ------------------------------------------------------

    def _load_motor_friction(self, settings) -> None:
        """A tube run takes each motor's own friction at this weight from its calibration."""
        try:
            with _calibration_lock:
                calibration = _read_calibration(settings)
        except Exception:
            logger.exception("could not read the hanging-weight calibration")
            calibration = {}
        for s in self._stations:
            mass = s.mass
            points = calibration.get(s.id, [])
            s.motor_friction_n = motor_friction_at(points, mass)
            self._ctx.log(f"motor {s.label}: " + (
                f"no calibration for {mass:g} kg — tube friction is not separated from the motor's"
                if s.motor_friction_n is None else
                f"motor friction at {mass:g} kg {s.motor_friction_n:.2f} N from its calibration "
                f"({len(points)} weight{'s' if len(points) != 1 else ''})"))

    def _save_calibration(self, settings) -> None:
        """Each station with enough cycles keeps one point: the median hold friction over
        the second half of its run, once the gearbox has run in and warmed up."""
        p = self.params
        for s in self._stations:
            if len(s.hold_frictions) < MIN_CAL_CYCLES:
                self._ctx.log(f"motor {s.label}: {len(s.hold_frictions)} cycles with hold friction, "
                              f"{MIN_CAL_CYCLES} needed — calibration not saved")
                continue
            late = s.hold_frictions[len(s.hold_frictions) // 2:]
            temps = [t for _, _, t in late if t is not None]
            point = {"mass_kg": s.mass, "weight_n": round(s.weight_n, 3),
                     "friction_n": round(statistics.median(n for n, _, _ in late), 4),
                     "friction_pct": round(statistics.median(pct for _, pct, _ in late), 2),
                     "cycles": len(s.hold_frictions), "speed_deg_s": p["speed_deg_s"], "angle_deg": s.angle,
                     "temp_c": round(statistics.median(temps), 1) if temps else None,
                     "date": datetime.now().isoformat(timespec="seconds"), "run_id": self._run_id}
            try:
                save_calibration_point(settings, s.id, point)
            except Exception:
                logger.exception("could not save the hanging-weight calibration")
                self._ctx.log(f"motor {s.label}: could not save its calibration")
                continue
            self._ctx.log(f"motor {s.label}: calibration saved — motor friction {point['friction_n']:.2f} N "
                          f"({point['friction_pct']:.1f} %) at {s.mass:g} kg")

    def _one_cycle(self) -> None:
        p = self.params
        self._update_rest()
        movers = self._active()
        if not movers:
            # Everyone left is resting: wait at the bottom for one to cool.
            self._phase = "cooling"
            self._idle(1.0)
            return
        t_start = time.monotonic()
        for s in movers:
            s.peak = 0.0
            s.bins = {k: _Bin() for k in ("up", "down", "hold_top", "hold_bottom", "sag_top", "sag_bottom")}
        self._phase = "lift"
        self._move({s: _Stroke(s.bottom, s.top, p["speed_deg_s"], p["accel_deg_s2"], time.monotonic())
                    for s in movers}, "up")
        err_top = self._settle(movers, "top", "hold_top", "hold top")
        self._phase = "lower"
        self._move({s: _Stroke(s.top, s.bottom, p["speed_deg_s"], p["accel_deg_s2"], time.monotonic())
                    for s in movers if s.state != "out"}, "down")
        err_bottom = self._settle(movers, "bottom", "hold_bottom", "hold bottom")
        self._cycle += 1
        cycle_s = time.monotonic() - t_start
        for s in movers:
            if s.state == "out":
                continue
            s.cycles += 1
            err = max(err_top.get(s.id, 0.0), err_bottom.get(s.id, 0.0))
            if err > END_TOL_DEG:
                s.stalls += 1
                self._ctx.log(f"motor {s.label}, cycle {s.cycles}: stroke ended {err:.0f}° from its goal")
                if s.stalls >= STALLS_TO_STOP:
                    self._drop(s, "stall", f"strokes ended {err:.0f}° from their goal twice in a row — "
                                           "the weight is stuck or too heavy")
            else:
                s.stalls = 0
            self._record(s, cycle_s, err)
            if s.cycles == 1:
                self._check_hangs_toward_a(s)
        self._publish(force=True)

    def _check_hangs_toward_a(self, s: _Station) -> None:
        """Holding, the weight pulls each shaft a little past its goal toward where it
        hangs low; over a lift hold and a lower hold friction cancels. A shaft that sags
        toward B has A and B the wrong way round, and every lift lowers the weight."""
        top, bottom = s.bins["sag_top"], s.bins["sag_bottom"]
        if s.state == "out" or top.n < 3 or bottom.n < 3:
            return
        sag = (top.sum / top.n + bottom.sum / bottom.n) / 2
        if sag > SWAPPED_SAG_DEG:
            self._drop(s, "swapped", f"the weight pulls toward B — A and B are swapped; set A where the weight "
                                     f"hangs low (holding, the shaft sits {sag:.2f}° past its goal toward B)")
        elif sag > -SWAPPED_SAG_DEG:
            self._ctx.log(f"motor {s.label}: holding sags only {sag:+.2f}° along the lift — "
                          "too light to tell whether A is where the weight hangs low")
        else:
            self._ctx.log(f"motor {s.label}: the weight pulls toward A as set ({sag:+.2f}° along the lift)")

    def _record(self, s: _Station, cycle_s: float, err: float) -> None:
        mean = lambda b: b.sum / b.n if b.n >= 3 else None  # noqa: E731
        up_ma, down_ma = mean(s.bins["up"]), mean(s.bins["down"])
        hold_top, hold_bottom = mean(s.bins["hold_top"]), mean(s.bins["hold_bottom"])
        if not s.sign_known and up_ma is not None and down_ma is not None:
            # Friction opposes both strokes, so lifting always takes more than lowering.
            s.sign_known = True
            if up_ma < down_ma:
                s.sign = -1
                flip = lambda v: None if v is None else -v  # noqa: E731
                up_ma, down_ma, hold_top, hold_bottom = map(flip, (up_ma, down_ma, hold_top, hold_bottom))
            self._ctx.log(f"motor {s.label}: current direction taken from the first cycle"
                          + (" (read reversed, turned over)" if s.sign < 0 else ""))
        row = {"cycle": s.cycles, "t_s": round(time.monotonic() - self._t0, 2),
               "up_ma": up_ma, "down_ma": down_ma,
               "hold_top_ma": hold_top, "hold_bottom_ma": hold_bottom,
               "peak_ma": round(s.peak, 1), "temp_c": s.temp,
               "cycle_s": round(cycle_s, 3), "end_err_deg": round(err, 2)}
        if up_ma is not None and down_ma is not None:
            up_n, down_n = up_ma * s.n_per_ma, down_ma * s.n_per_ma
            friction = (up_n - down_n) / 2
            row.update(up_n=up_n, down_n=down_n, friction_n=friction, weight_n=(up_n + down_n) / 2,
                       weight_pct=100 * (up_n + down_n) / 2 / s.weight_n,
                       loss_pct=100 * friction / up_n if up_n > 0.1 else None)
        if hold_top is not None and hold_bottom is not None:
            s.holds.append((s.cycles, hold_top, hold_bottom, s.temp))
        if hold_top is not None and hold_bottom is not None and hold_top + hold_bottom >= MIN_HOLD_SUM:
            # Holding after the lift takes weight + friction, after lowering weight − friction.
            share = (hold_top - hold_bottom) / (hold_top + hold_bottom)
            hold_friction = s.weight_n * share
            row.update(hold_friction_n=hold_friction, hold_friction_pct=100 * share)
            s.hold_frictions.append((hold_friction, 100 * share, s.temp))
            if s.motor_friction_n is not None:
                row.update(motor_friction_n=s.motor_friction_n, tube_friction_n=hold_friction - s.motor_friction_n)
        elif s.motor_friction_n is not None:
            row.update(motor_friction_n=s.motor_friction_n)
        row = {k: (round(v, 3) if isinstance(v, float) else v) for k, v in row.items()}
        s.last_row = row
        s.history.add(row)
        self._write(time=datetime.now().isoformat(timespec="milliseconds"), event="cycle",
                    motor_id=s.id, phase="run", speed_deg_s=self.params["speed_deg_s"], **row)

    # ----- stations in and out ------------------------------------------------------

    def _drop(self, s: _Station, reason: str, why: str) -> None:
        if s.state == "out":
            return
        s.state, s.out_reason, s.out_why = "out", reason, why
        self._ctx.log(f"motor {s.label} drops out: {why}")
        if reason != "fault":
            self._hold([s])
        self._publish(force=True)

    def _update_rest(self) -> None:
        """Hot stations sit the next cycles out at the bottom; cooled ones rejoin."""
        p = self.params
        now = time.monotonic()
        for s in self._stations:
            if s.state == "active" and s.temp is not None and s.temp >= p["pause_c"]:
                s.state, s.rest_since = "resting", now
                s.pauses += 1
                self._ctx.log(f"motor {s.label} at {s.temp:.0f} °C — resting at the bottom until "
                              f"{p['resume_c']:g} °C")
            elif s.state == "resting":
                if s.temp is not None and s.temp <= p["resume_c"]:
                    s.paused_s += now - s.rest_since
                    s.state, s.rest_since = "active", None
                    self._ctx.log(f"motor {s.label} cooled to {s.temp:.0f} °C — back in")
                elif now - s.rest_since > PAUSE_MAX_S:
                    s.paused_s += now - s.rest_since
                    self._drop(s, "cooling", f"still {s.temp:.0f} °C after {PAUSE_MAX_S // 60} min resting")

    # ----- motion -------------------------------------------------------------------

    def _move(self, strokes: dict[_Station, _Stroke], bin_key: str | None) -> None:
        dt = 1.0 / STREAM_HZ
        next_t = time.monotonic()
        last_sample = 0.0
        while True:
            self._ctx.check_stop()
            now = time.monotonic()
            live = {s: st for s, st in strokes.items() if s.state != "out"}
            if not live:
                return
            cmds = {s: st.command(now) for s, st in live.items()}
            self._hand.write_motor_pos([s.id for s in cmds],
                                       np.asarray([math.radians(c) for c in cmds.values()], dtype=float))
            if now - last_sample >= SAMPLE_PERIOD_S:
                last_sample = now
                into = {s: (s.bins[bin_key] if bin_key and live[s].cruising(now) else None) for s in live}
                self._sample(cmds, into)
            self._watch(now)
            if all(st.done(now) for st in live.values()):
                return
            next_t += dt
            delay = next_t - time.monotonic()
            if delay > 0:
                self._ctx.sleep(delay)
            else:
                next_t = time.monotonic()

    def _settle(self, movers: list[_Station], end: str, bin_key: str, phase: str) -> dict[int, float]:
        """Hold at an end; after the settling moment the reading is the holding
        current. Returns how far each shaft is from its goal at the end."""
        self._phase = phase
        goal = lambda s: s.top if end == "top" else s.bottom  # noqa: E731
        t0 = time.monotonic()
        while (now := time.monotonic()) < t0 + max(SETTLE_S, self.params["hold_s"]):
            self._ctx.check_stop()
            live = [s for s in movers if s.state != "out"]
            settled = now - t0 >= SETTLE_S
            read = self._sample({s: goal(s) for s in live}, {s: (s.bins[bin_key] if settled else None) for s in live})
            if read and settled:
                for s in live:
                    # Along the lift: negative while the weight pulls the shaft back toward A.
                    s.bins[f"sag_{end}"].add((s.live["position_deg"] - goal(s)) * s.lift, 0.0)
            self._watch(now)
            self._ctx.sleep(SAMPLE_PERIOD_S)
        out = {}
        for s in movers:
            pos = s.live.get("position_deg")
            out[s.id] = abs(pos - goal(s)) if pos is not None else 0.0
        return out

    def _idle(self, seconds: float) -> None:
        t0 = time.monotonic()
        while time.monotonic() < t0 + seconds:
            self._ctx.check_stop()
            self._sample({s: s.bottom for s in self._stations if s.state == "resting"}, {})
            self._watch(time.monotonic())
            self._ctx.sleep(0.1)

    def _sample(self, cmds: dict[_Station, float], into: dict[_Station, _Bin | None]) -> bool:
        """Read every station once; False when the bus did not answer."""
        try:
            state = self._hand.get_motor_state()
        except Exception:
            now = time.monotonic()
            self._read_fail_since = self._read_fail_since or now
            if now - self._read_fail_since > 5.0:
                raise _Stop("fault", "the motors stopped answering for 5 s")
            return False
        self._read_fail_since = None
        now = time.monotonic()
        log = self.params["log_hz"] > 0 and now - self._last_log >= 1.0 / self.params["log_hz"]
        if log:
            self._last_log = now
        stamp = datetime.now().isoformat(timespec="milliseconds")
        for s in self._stations:
            if s.state == "out" and s.out_reason == "fault":
                continue
            pos = _deg(state.position[s.index])
            vel = _deg(state.velocity[s.index])
            cur = float(state.current[s.index])
            cmd = cmds.get(s)
            if s in cmds:
                s.peak = max(s.peak, abs(cur))
            b = into.get(s)
            if b is not None:
                # Along the lift: positive while the motor carries the weight.
                b.add(cur * s.lift * s.sign, vel * s.lift)
            s.live = {"cmd_deg": None if cmd is None else round(cmd, 2), "position_deg": round(pos, 2),
                      "velocity_deg_s": round(vel, 1), "current": round(cur, 1)}
            if log:
                self._write(time=stamp, event="sample", motor_id=s.id,
                            phase=self._phase if s.state == "active" else s.state,
                            target_deg=cmd, position_deg=pos, velocity_deg_s=vel, current_ma=cur,
                            cycle=s.cycles, speed_deg_s=self.params["speed_deg_s"], temp_c=s.temp)
        return True

    def _detect_signs(self) -> None:
        """Hold at the bottom: the weight pulls, so the current along the lift
        must come out positive. Motors that report it the other way are turned over."""
        self._phase = "weighing"
        self._ctx.set_phase("weighing", detail="holding the weights at the bottom")
        live = self._active()
        bins = {s: _Bin() for s in live}
        t0 = time.monotonic()
        while time.monotonic() < t0 + 1.5:
            self._ctx.check_stop()
            self._sample({s: s.bottom for s in live},
                         {s: (bins[s] if time.monotonic() - t0 > 0.5 else None) for s in live})
            self._ctx.sleep(SAMPLE_PERIOD_S)
        for s, b in bins.items():
            mean = b.sum / b.n if b.n else 0.0
            if mean < -MIN_SIGN_MA:
                s.sign = -1
            s.sign_known = abs(mean) >= MIN_SIGN_MA
            self._ctx.log(f"motor {s.label} holds {abs(mean):.0f} mA at the bottom ≈ "
                          f"{abs(mean) * s.n_per_ma:.1f} N (weighed {s.weight_n:.1f} N)"
                          + ("; current read reversed, turned over" if s.sign < 0 else "")
                          + ("; too light to tell the current's direction, the first cycle will" if abs(mean) < MIN_SIGN_MA else ""))

    def _read_temps(self, force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - self._last_temp < 1.0:
            return
        self._last_temp = now
        try:
            temps = self._hand.get_motor_temp(as_dict=True)
        except Exception:
            return
        for s in self._stations:
            if s.state == "out" or s.id not in temps:
                continue
            s.temp = float(temps[s.id])
            if s.temp >= self.params["temp_limit_c"]:
                self._drop(s, "temp", f"{s.temp:.0f} °C, limit {self.params['temp_limit_c']:g} °C")

    def _watch(self, now: float) -> None:
        self._read_temps()
        if now - self._last_fault_check >= FAULT_CHECK_S:
            self._last_fault_check = now
            read = getattr(getattr(self._hand, "_motor_client", None), "read_hardware_error", None)
            if read is not None:
                for s in self._stations:
                    if s.state == "out":
                        continue
                    try:
                        err = read(s.id)
                    except Exception:
                        err = None
                    if err:
                        self._drop(s, "fault", f"latched hardware error {err} — check the weight, "
                                               "it may have dropped")
        self._publish()

    def _hold(self, stations: list[_Station]) -> None:
        if not stations or not self._service.supervisor.status().torque_enabled:
            return
        try:
            positions = self._hand.get_motor_pos(as_dict=True)
            ids = [s.id for s in stations if s.id in positions]
            self._hand.write_motor_pos(ids, np.asarray([positions[i] for i in ids], dtype=float))
        except Exception:
            logger.exception("could not hold the hanging-weight motors")

    # ----- report -------------------------------------------------------------------

    def _report(self) -> dict:
        p = self.params
        return {
            "run_type": p["run_type"],
            "mass_kg": p["mass_kg"],
            "weight_n": round(self._weight_n, 3),
            "n_per_ma": round(self._n_per_ma, 5),
            "cycle": self._cycle,
            "cycles": p["cycles"],
            "duration_h": p["duration_h"],
            "phase": self._phase,
            "speed_deg_s": p["speed_deg_s"],
            "pause_c": p["pause_c"],
            "resume_c": p["resume_c"],
            "temp_limit_c": p["temp_limit_c"],
            "elapsed_s": round(time.monotonic() - self._t0, 1),
            "stations": [s.report() for s in self._stations],
            "stop_reason": self._stop_reason,
            "stop_detail": self._stop_why or STOP_REASONS.get(self._stop_reason or ""),
            "log": {"file": self._csv.name, "files": list(self._csv.files), "rows": self._csv.rows,
                    "dir": os.path.dirname(self._csv.path)},
        }

    def _publish(self, force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - self._last_publish < PUBLISH_PERIOD_S:
            return
        self._last_publish = now
        p = self.params
        if p["cycles"]:
            progress = self._cycle / p["cycles"]
        elif p["duration_h"]:
            progress = (now - self._t0) / (p["duration_h"] * 3600)
        else:
            progress = None
        running = sum(1 for s in self._stations if s.state == "active")
        self._ctx.set_phase(self._phase, detail=f"cycle {self._cycle} · {running}/{len(self._stations)} lifting",
                            progress=None if progress is None else min(1.0, progress))
        self._ctx.set_extra(self._report())

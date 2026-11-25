"""Load test for the motor bench: one motor cycles, a second one loads it.

The motor under test (the DUT) runs position cycles between two captured
shaft ends exactly as the Cycle mode runs them — same scheduler, same settle
and hold, same counting. Its shaft is coupled to a second motor (the load:
the same model, or a bigger one) that is switched to current control and
pushes back with a Goal Current the operator chooses: a constant, or a
profile over the cycle. The profile is evaluated on cycle *phase* taken from
where the DUT actually is (A→B is 0..0.5, B→A is 0.5..1), so the load stays
in step with the motion however the cycle time drifts.

``control`` decides what the operator sets. ``open``: the load's Goal
Current itself, so the DUT feels whatever torque that current makes after
friction. ``closed``: a torque for the DUT, as the DUT current it should
draw (its *effort*: current in the direction it is driving, positive when
it pushes against the load, negative when the load drives it and it holds
back). A PI loop on the DUT's measured, filtered current then sets the
load's Goal Current — a feedforward of target × ``ff_gain`` (the datasheet
torque-per-amp ratio, DUT over load, over the coupling ratio) plus the
correction — clamped to the current ceiling. Friction reverses with the
motion, so each leg (A→B, B→A) keeps its own integrator, carried from cycle
to cycle; it is frozen while clamped, just after each turnaround, and while
the load's output is still slewing. The loop regulates only while the DUT
moves: at standstill static friction makes its current meaningless, so
through the settle and the ends' dwell the load keeps the pull it had.

``drag``: the load pulls *along* — the two motors turn the same way and
neither brakes the other. Per leg an integrator raises the load's help
until it carries as much as the DUT, so each motor draws half the tendon
through the tubes and both strands stay near the loop's assembled tension.
The sum of the two (the friction below) is what it takes to move the
tendon at all: the baseline that braked runs add their load to. At
standstill the load lets go.

In every control the load's output changes at no more than
``LOAD_SLEW_MA_S``, so a turnaround passes the pull smoothly through zero
instead of flipping it at full strength against a DUT that has to break
static friction. A ``sweep`` steps
a constant target from one value to another, a set number of cycles per
step, so one run covers a range of torques.

On a tendon bench the two spools close one pretensioned tendon loop through
Bowden tubes. ``tendon`` gives the spool radii and the datasheet torque per
unit of each motor's reading, so every cycle also records the tension
difference across each spool (torque / radius) and, per leg, the loop's
friction (the tension difference lost between the driving spool and the
driven one, in N) and its efficiency (arriving over driving). The friction
includes both gearboxes' losses. With ``tendon.internal`` (each motor's
no-load drag per direction, N·m + N·m per °/s) every leg also records that
drag at the leg's mean shaft speeds, turned into tension, and the friction
left without it: the tubes' own. A loop pretensioned to T0 keeps both strands taut up to a difference of
2·T0; a load that would pass it is refused, because the slack strand can
jump its spool.

In open control, ``direction`` decides what the load current means: ``fixed`` pushes one way
throughout, like a weight the DUT lifts on one leg and lowers on the other;
``oppose`` flips with the DUT's heading so the load always brakes. Either way
a positive value resists the DUT moving A→B, and the coupling ``sense``
(+1: the load shaft turns the way the DUT's does) maps that onto the load
motor's own current sign.

Every completed cycle becomes one record — DUT peak / mean / RMS current,
the worst tracking error while moving, the error left at the ends, reached
span, holding currents, both temperatures, the load current delivered — kept
for the page as a per-cycle history and written to CSV. The first limit hit
ends the run: a temperature ceiling on either motor, a stall (legs that end
short of their end), tracking error past its ceiling, the recent cycles
drifting past the baseline of the first ones, or the load shaft slipping
away from where the coupling puts it.

The load is driven in current control when it has it. A motor without one
(the XC430-T240BB has none) refuses the mode switch without a word on the
bus, so every switch is read back from the motor: when current control does
not take, the closed loop drives the load by Goal PWM instead (the same PI,
with a PWM feedforward and a PWM ceiling), and open control is refused.

On exit — finished, auto-stopped, stopped or e-stopped — the load gets its
output zeroed and its configured control mode back (read back too; a model
without that mode is put in plain position control, its goal set to where
it stands so it cannot jump), the DUT holds where it is,
and the console's current ceiling is written again. After an e-stop the
load is left released so the mode switch cannot re-arm it.
"""

from __future__ import annotations

import logging
import math
import os
import threading
import time
from collections import deque
from datetime import datetime

import numpy as np

from orca_ui import slack
from orca_ui.bench import assignments_of
from orca_ui.hand.operations.base import OpContext, Operation
from orca_ui.hand.operations.bench import (
    END_A,
    END_B,
    HOLDING,
    MOVING,
    SETTLING,
    STREAM_HZ,
    MotorCycleOperation,
    _CsvLog,
    _deg,
    _finite,
    _MotorRun,
    check_shaft_range,
    cycle_log_dir,
)
from orca_ui.hand.operations.events import OperationStopped
from orca_ui.hand.states import ControlSource

logger = logging.getLogger(__name__)

LOAD_KINDS = ("constant", "profile")
CONTROLS = ("open", "closed", "drag")
WAVEFORMS = ("sine", "square", "ramp")
DIRECTIONS = ("fixed", "oppose")

SAMPLE_PERIOD_S = 0.05
TEMP_PERIOD_S = 1.0
PUBLISH_PERIOD_S = 0.2
# The load comes in over this long, so the DUT never meets it as a step.
LOAD_RAMP_S = 1.0
WRITE_DEADBAND_MA = 0.5
# Closed loop: the DUT current is filtered before the PI sees it, and the
# integrator rests while the current reverses at a turnaround.
EFFORT_FILTER_S = 0.2
TURN_FREEZE_S = 0.2
DEFAULT_KP = 0.05
DEFAULT_KI = 1.5
# Fastest change of the load's output, in load mA per second (scaled by the
# feedforward gain for a PWM-driven load).
LOAD_SLEW_MA_S = 600.0
DEFAULT_FF_GAIN = 1.0       # two motors of one model, coupled 1:1
DEFAULT_FF_PWM = 0.53       # Goal PWM per DUT mA: XC330-T288 against an XC430-T240BB, near stall
PWM_FULL = 885              # Goal PWM at 100 % (0.113 % per unit)
DEFAULT_PWM_LIMIT_PCT = 30.0
# Goal PWM per °/s of load shaft speed that cancels its back-EMF: full PWM
# over the no-load speed (XC430-T240BB at 12 V: 70 rpm = 420 °/s).
DEFAULT_FF_SPEED = PWM_FULL / 420.0
# Share of the back-EMF cancelled, from the load's own speed: below 1 so the
# load always brakes a little and never runs ahead into the coupling's play.
DEFAULT_BEMF_COMP = 0.8
SLIP_GROSS_DEG = 90.0

# Raw control-table access for the verified mode switch (Dynamixel X).
ADDR_OPERATING_MODE = 11
ADDR_TORQUE_ENABLE = 64
ADDR_GOAL_PWM = 100
ADDR_GOAL_CURRENT = 102
ADDR_GOAL_POSITION = 116
ADDR_PRESENT_POSITION = 132
MODE_CURRENT, MODE_POSITION, MODE_PWM = 0, 3, 16
POSITION_MODES = (3, 4, 5)
MAX_SWEEP_STEPS = 50

FALLBACK_MAX_TEMP_C = 70.0
MIN_TEMP_LIMIT_C = 30.0
DEFAULT_DUT_TEMP_C = 65.0
DEFAULT_LOAD_TEMP_C = 65.0
DEFAULT_STALL_TOL_DEG = 5.0
DEFAULT_STALL_LEGS = 3
DEFAULT_TRACK_ERR_DEG = 0.0       # 0 = off
DEFAULT_DRIFT_PCT = 50.0          # 0 = off
DEFAULT_SLIP_DEG = 30.0
# Below this tension at the driving end the efficiency is noise.
ETA_FLOOR_N = 0.5
BASELINE_CYCLES = 20
RECENT_CYCLES = 5
# Below these the drift check stays quiet: noise on a near-zero baseline is
# not wear.
DRIFT_FLOOR_MA = 20.0
DRIFT_FLOOR_DEG = 1.0
HISTORY_MAX_ROWS = 5000
MIN_LOG_HZ, MAX_LOG_HZ, DEFAULT_LOG_HZ = 0.2, 20.0, 5.0
DEFAULT_LOG_PART_MB = 50
MIN_LOG_PART_MB, MAX_LOG_PART_MB = 0.001, 2000

LOG_ON, LOG_OFF = "log on", "log off"
STOP_REASONS = {
    "cycles_done": "all cycles done",
    "dut_temp": "motor under test reached its temperature limit",
    "load_temp": "load motor reached its temperature limit",
    "stall": "motor under test stalled",
    "tracking": "tracking error past its limit",
    "drift": "recent cycles drifted past the baseline",
    "slip": "the load shaft slipped against the coupling",
    "stopped": "stopped by the operator",
    "estop": "e-stop",
    "error": "error",
}

HISTORY_KEYS = (
    "cycle", "t_s", "dut_peak_ma", "dut_mean_ma", "dut_rms_ma", "load_mean_ma",
    "target_ma", "effort_ma", "target_err_ma", "saturated_pct",
    "track_err_deg", "end_err_deg", "span_deg", "shortfall_deg",
    "hold_from_ma", "hold_to_ma", "cycle_s", "dut_temp_c", "load_temp_c",
    "t_dut_n", "t_load_n", "friction_ab_n", "friction_ba_n", "eta_ab", "eta_ba",
    "internal_ab_n", "internal_ba_n", "bowden_ab_n", "bowden_ba_n",
)
LOG_COLUMNS = (
    "time", "t_s", "event", "cycle", "phase", "dut_state", "dut_target_deg",
    "dut_position_deg", "dut_current_ma", "dut_setpoint_ma", "dut_effort_ma",
    "load_goal_ma", "load_current_ma",
    "load_position_deg", "dut_tension_n", "load_tension_n", "dut_temp_c", "load_temp_c",
) + HISTORY_KEYS[2:]


def _validate_drag(raw, side: str, spool_mm: float) -> dict | None:
    """A motor's no-load drag per direction of its shaft (``up``: toward
    higher degrees) as [N·m, N·m per °/s], in tendon newtons."""
    from orca_ui.hand.service import ServiceError

    if raw is None:
        return None
    out = {}
    for heading in ("up", "down"):
        pair = raw.get(heading) if isinstance(raw, dict) else None
        try:
            coulomb, viscous = (_finite(v) for v in pair)
        except (TypeError, ValueError):
            raise ServiceError(f"tendon internal {side}.{heading} must be [N·m, N·m per °/s]")
        if not (-1.0 <= coulomb <= 1.0 and -0.01 <= viscous <= 0.01):
            raise ServiceError(f"tendon internal {side}.{heading} is out of range")
        out[heading] = (coulomb * 1000 / spool_mm, viscous * 1000 / spool_mm)
    return out


def _drag_n(drag: dict, vel: float) -> float:
    """No-load drag at a mean shaft speed, N on the tendon."""
    coulomb, viscous = drag["up" if vel >= 0 else "down"]
    return coulomb + viscous * abs(vel)


# ----- the page's setup, kept beside the config ------------------------------------

SETUP_FILE = "load_setup.yaml"
SETUP_KEYS = ("roles", "coupling", "dut", "settings")


def setup_path(settings) -> str:
    return os.path.join(os.path.dirname(os.path.abspath(settings.config_path)),
                        SETUP_FILE)


def load_setup(settings) -> dict:
    import yaml

    path = setup_path(settings)
    data: dict = {}
    if os.path.isfile(path):
        try:
            with open(path) as f:
                data = yaml.safe_load(f) or {}
        except Exception:
            data = {}
    out = {key: data.get(key) for key in SETUP_KEYS}
    out["slack"] = slack.configured(settings)
    return out


def save_setup(settings, body: dict) -> dict:
    """Store the page's setup. Shape only: motors come and go on the bus,
    and a role naming a motor that left is dropped by the page."""
    import yaml

    from orca_ui.hand.service import ServiceError

    clean: dict = {}
    for key in SETUP_KEYS:
        value = body.get(key)
        if value is None:
            continue
        if not isinstance(value, dict):
            raise ServiceError(f"{key} must be an object")
        clean[key] = value
    roles = clean.get("roles")
    if roles is not None:
        dut, load = roles.get("dut"), roles.get("load")
        if dut is not None and dut == load:
            raise ServiceError("the motor under test cannot also be the load")
    current = {k: v for k, v in load_setup(settings).items()
               if v is not None and k in SETUP_KEYS}
    current.update(clean)
    with open(setup_path(settings), "w") as f:
        yaml.safe_dump(current, f, sort_keys=False)
    return load_setup(settings)


# ----- per-cycle statistics -----------------------------------------------------------


class _CycleStats:
    """What one cycle measured, accumulated sample by sample."""

    def __init__(self):
        self.peak = 0.0
        self.sum = 0.0
        self.sq = 0.0
        self.n = 0
        self.load_sum = 0.0
        self.load_n = 0
        self.track = 0.0
        self.end_err = 0.0
        self.target_sum = 0.0
        self.effort_sum = 0.0
        self.err_sum = 0.0
        self.loop_n = 0
        self.sat_n = 0
        # Per leg (0: A→B, 1: B→A): summed DUT effort and load brake, raw
        # units, and both shafts' velocities, °/s.
        self.leg_effort = [0.0, 0.0]
        self.leg_brake = [0.0, 0.0]
        self.leg_vel = [[0.0, 0.0], [0.0, 0.0]]
        self.leg_n = [0, 0]

    def moving(self, cur: float, err: float | None) -> None:
        a = abs(cur)
        self.peak = max(self.peak, a)
        self.sum += a
        self.sq += cur * cur
        self.n += 1
        if err is not None:
            self.track = max(self.track, abs(err))

    def load(self, cur: float) -> None:
        self.load_sum += abs(cur)
        self.load_n += 1

    def leg(self, index: int, effort: float, brake: float, dut_vel: float, load_vel: float) -> None:
        self.leg_effort[index] += effort
        self.leg_brake[index] += brake
        self.leg_vel[index][0] += dut_vel
        self.leg_vel[index][1] += load_vel
        self.leg_n[index] += 1

    def tendon_row(self, tendon: dict | None) -> dict:
        """Mean tension at each spool and the loop's efficiency per leg."""
        out = {"t_dut_n": None, "t_load_n": None, "friction_ab_n": None,
               "friction_ba_n": None, "eta_ab": None, "eta_ba": None,
               "internal_ab_n": None, "internal_ba_n": None,
               "bowden_ab_n": None, "bowden_ba_n": None}
        n = sum(self.leg_n)
        if tendon is None or n == 0:
            return out
        dut_k, load_k = tendon["dut_n_per_ma"], tendon["load_n_per_unit"]
        out["t_dut_n"] = round(sum(self.leg_effort) / n * dut_k, 2)
        out["t_load_n"] = round(sum(self.leg_brake) / n * load_k, 2)
        internal = tendon.get("internal")
        for i, (key, loss, own, rest) in enumerate((
                ("eta_ab", "friction_ab_n", "internal_ab_n", "bowden_ab_n"),
                ("eta_ba", "friction_ba_n", "internal_ba_n", "bowden_ba_n"))):
            if not self.leg_n[i]:
                continue
            drive = self.leg_effort[i] / self.leg_n[i] * dut_k
            arrive = self.leg_brake[i] / self.leg_n[i] * load_k
            # What the DUT puts in minus what the load takes out; when the
            # load drives instead, both are negative and so is the order.
            out[loss] = round(drive - arrive, 2)
            if internal:
                # Each gearbox resists its own shaft's motion whichever motor
                # drives, so both add to the loss the spools see.
                gears = sum(_drag_n(internal[side], self.leg_vel[i][j] / self.leg_n[i])
                            for j, side in enumerate(("dut", "load")) if internal.get(side))
                out[own] = round(gears, 2)
                out[rest] = round(drive - arrive - gears, 2)
            # The DUT drives the tendon (positive effort) or the load does.
            if drive > ETA_FLOOR_N and arrive > 0:
                out[key] = round(arrive / drive, 3)
            elif drive < -ETA_FLOOR_N and arrive < 0:
                out[key] = round(drive / arrive, 3)
        return out

    def loop(self, target: float, effort: float, saturated: bool) -> None:
        self.target_sum += target
        self.effort_sum += effort
        self.err_sum += abs(target - effort)
        self.loop_n += 1
        self.sat_n += 1 if saturated else 0

    def row(self) -> dict:
        return {
            "dut_peak_ma": round(self.peak, 1),
            "dut_mean_ma": round(self.sum / self.n, 1) if self.n else None,
            "dut_rms_ma": round(math.sqrt(self.sq / self.n), 1) if self.n else None,
            "load_mean_ma": round(self.load_sum / self.load_n, 1) if self.load_n else None,
            "target_ma": round(self.target_sum / self.loop_n, 1) if self.loop_n else None,
            "effort_ma": round(self.effort_sum / self.loop_n, 1) if self.loop_n else None,
            "target_err_ma": round(self.err_sum / self.loop_n, 1) if self.loop_n else None,
            "saturated_pct": round(100 * self.sat_n / self.loop_n, 1) if self.loop_n else None,
            "track_err_deg": round(self.track, 2),
            "end_err_deg": round(self.end_err, 2),
        }


def _mean_row(rows: list[dict]) -> dict:
    out = dict(rows[-1])
    for key in HISTORY_KEYS:
        if key in ("cycle", "t_s"):
            continue
        values = [r[key] for r in rows if r.get(key) is not None]
        out[key] = round(sum(values) / len(values), 3) if values else None
    return out


class _CycleHistory:
    """One row per cycle for the trend charts. Past the row cap, neighbouring
    rows are averaged and the stride doubles, so a week-long run still fits
    in one payload."""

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

    def __len__(self) -> int:
        with self._lock:
            return len(self.rows)

    def last(self) -> dict | None:
        with self._lock:
            return dict(self.rows[-1]) if self.rows else None

    def payload(self, run_id: str | None) -> dict:
        with self._lock:
            return {
                "run_id": run_id,
                "stride": self.stride,
                "rows": {k: [r.get(k) for r in self.rows] for k in HISTORY_KEYS},
            }


def _empty_history(run_id: str | None) -> dict:
    return {"run_id": run_id, "stride": 1, "rows": {k: [] for k in HISTORY_KEYS}}


# ----- the operation -------------------------------------------------------------------


class _AutoStop(Exception):
    def __init__(self, reason: str, why: str):
        super().__init__(why)
        self.reason = reason
        self.why = why


class MotorLoadOperation(Operation):
    kind = "motor_load"
    control_source = ControlSource.OPERATION

    def __init__(self, params: dict):
        super().__init__(params)
        self._log_wanted = bool(params.get("log", False))
        self._history: _CycleHistory | None = None
        self._run_id: str | None = None

    # ----- validation ----------------------------------------------------------

    @classmethod
    def validate(cls, service, params: dict) -> dict:
        from orca_ui.hand.service import ServiceError

        session = service.session
        if session is None:
            raise ServiceError("hand not connected", status_code=503)
        if not session.caps.motors:
            raise ServiceError("no motor bus in this session", status_code=409)
        hand = session.hand
        known = [int(m) for m in hand.config.motor_ids]
        held = set(service.held_motors())

        dut = params.get("dut")
        if not isinstance(dut, dict):
            raise ServiceError("dut needs {id, from_deg, to_deg, ...}")
        try:
            dut_id = int(dut.get("id"))
            lo = _finite(dut.get("from_deg"))
            hi = _finite(dut.get("to_deg"))
            load_id = int(params.get("load_id"))
        except (TypeError, ValueError):
            raise ServiceError("dut needs an integer id and finite from_deg / to_deg, "
                               "and load_id an integer id")
        for motor_id in (dut_id, load_id):
            if motor_id not in known:
                raise ServiceError(f"unknown motor {motor_id}")
        if dut_id == load_id:
            raise ServiceError("the motor under test cannot also be the load")
        for motor_id in (dut_id, load_id):
            if motor_id not in held:
                raise ServiceError(f"motor id {motor_id} is released — hold it first",
                                   status_code=409)
        limits = getattr(hand, "motor_limits_dict", None) or {}
        check_shaft_range(dut_id, lo, hi, limits)
        cycle = MotorCycleOperation._validate_cycle(dut_id, dut, lo, hi)
        if "current" not in getattr(hand.motor_client, "supported_modes", {"current"}):
            raise ServiceError("this motor family has no current control mode",
                               status_code=409)

        def number(key, default, lo, hi, what=""):
            try:
                value = _finite(params.get(key, default))
            except ValueError:
                raise ServiceError(f"{key} must be a number")
            if not lo <= value <= hi:
                raise ServiceError(f"{key} must be {lo:g}..{hi:g}{what}")
            return value

        def choice(key, options, default):
            value = str(params.get(key, default))
            if value not in options:
                raise ServiceError(f"{key} must be one of {options}")
            return value

        ceiling = service.control_state().get("max_current")
        if ceiling is None:
            raise ServiceError("motor current limits are not resolved yet",
                               status_code=409)
        ceiling = float(ceiling)
        control = choice("control", CONTROLS, "open")
        what = "the DUT target" if control == "closed" else "the load"
        drag = control == "drag"
        load_kind = "constant" if drag else choice("load_kind", LOAD_KINDS, "constant")
        waveform = choice("waveform", WAVEFORMS, "sine")
        sweep = None
        if drag:
            load_ma = amplitude = offset = peak = 0.0
        elif load_kind == "constant":
            load_ma = number("load_ma", 0.0, -ceiling, ceiling, " mA")
            amplitude, offset, peak = 0.0, load_ma, abs(load_ma)
        else:
            load_ma = 0.0
            amplitude = number("amplitude_ma", 0.0, 0.0, ceiling, " mA")
            offset = number("offset_ma", 0.0, -ceiling, ceiling, " mA")
            peak = abs(offset) + amplitude
        if params.get("sweep") and not drag:
            if control != "closed" or load_kind != "constant":
                raise ServiceError("a sweep steps a constant DUT torque: closed control, constant shape")
            raw_sweep = params["sweep"]
            if not isinstance(raw_sweep, dict):
                raise ServiceError("sweep needs {from_ma, to_ma, steps, cycles}")
            try:
                lo_ma = _finite(raw_sweep.get("from_ma"))
                hi_ma = _finite(raw_sweep.get("to_ma"))
                steps = int(raw_sweep.get("steps"))
                per = int(raw_sweep.get("cycles"))
            except (TypeError, ValueError):
                raise ServiceError("sweep needs finite from_ma / to_ma and integer steps / cycles")
            if not 2 <= steps <= MAX_SWEEP_STEPS:
                raise ServiceError(f"sweep steps must be 2..{MAX_SWEEP_STEPS}")
            if not 1 <= per <= 1_000_000:
                raise ServiceError("sweep cycles per step must be 1..1000000")
            for value in (lo_ma, hi_ma):
                if abs(value) > ceiling:
                    raise ServiceError(f"the sweep reaches {value:.0f} mA, beyond the "
                                       f"{ceiling:.0f} mA current ceiling")
            sweep = {"from_ma": lo_ma, "to_ma": hi_ma, "steps": steps, "cycles": per}
            peak = max(abs(lo_ma), abs(hi_ma))
            cycle = {**cycle, "loop": False, "cycles": steps * per}
        if peak <= 0 and not drag:
            raise ServiceError(f"{what} is zero everywhere — set a current")
        if peak > ceiling:
            raise ServiceError(
                f"{what} peaks at {peak:.0f} mA, above the {ceiling:.0f} mA current "
                "ceiling — lower it or raise max current first")
        sense = params.get("sense", 1)
        if sense not in (1, -1):
            raise ServiceError("sense must be 1 or -1 (run the coupling check)")

        tendon = cls._validate_tendon(params.get("tendon"))
        if tendon is not None and tendon["pretension_n"] > 0:
            per_ma = tendon["dut_n_per_ma"] if control == "closed" else tendon["load_n_per_unit"]
            peak_n = peak * per_ma
            if peak_n > 2 * tendon["pretension_n"]:
                raise ServiceError(
                    f"{what} peaks at {peak_n:.1f} N on the tendon, past the "
                    f"{2 * tendon['pretension_n']:.1f} N a {tendon['pretension_n']:g} N "
                    "pretension carries before its slack strand goes loose")

        max_temp = float(getattr(hand.motor_client, "max_operating_temp_c", None)
                         or FALLBACK_MAX_TEMP_C)
        return {
            "dut": cycle,
            "load_id": load_id,
            "sense": int(sense),
            "ratio": number("ratio", 1.0, 0.01, 100.0),
            "control": control,
            "sweep": sweep,
            "kp": number("kp", DEFAULT_KP, 0.0, 5.0),
            "ki": number("ki", DEFAULT_KI, 0.0, 50.0, " /s"),
            "ff_gain": number("ff_gain", DEFAULT_FF_GAIN, 0.01, 5.0),
            "ff_pwm": number("ff_pwm", DEFAULT_FF_PWM, 0.01, 20.0),
            "pwm_limit_pct": number("pwm_limit_pct", DEFAULT_PWM_LIMIT_PCT, 1.0, 100.0, " %"),
            "ff_speed": number("ff_speed", DEFAULT_FF_SPEED, 0.0, 50.0),
            "bemf_comp": number("bemf_comp", DEFAULT_BEMF_COMP, 0.0, 1.0),
            "load_kind": load_kind,
            "direction": choice("direction", DIRECTIONS, "oppose"),
            "waveform": waveform,
            "load_ma": load_ma,
            "amplitude_ma": amplitude,
            "offset_ma": offset,
            "peak_ma": peak,
            "ceiling_ma": ceiling,
            "dut_temp_limit_c": number("dut_temp_limit_c", min(DEFAULT_DUT_TEMP_C, max_temp),
                                       MIN_TEMP_LIMIT_C, max_temp, " °C"),
            "load_temp_limit_c": number("load_temp_limit_c",
                                        min(DEFAULT_LOAD_TEMP_C, max_temp),
                                        MIN_TEMP_LIMIT_C, max_temp, " °C"),
            "max_temp_c": max_temp,
            "stall_tol_deg": number("stall_tol_deg", DEFAULT_STALL_TOL_DEG, 0.5, 90.0, "°"),
            "stall_legs": int(number("stall_legs", DEFAULT_STALL_LEGS, 1, 100)),
            "track_err_deg": number("track_err_deg", DEFAULT_TRACK_ERR_DEG, 0.0, 360.0, "°"),
            "drift_pct": number("drift_pct", DEFAULT_DRIFT_PCT, 0.0, 1000.0, " %"),
            "slip_deg": number("slip_deg", DEFAULT_SLIP_DEG, 1.0, 720.0, "°"),
            "log": bool(params.get("log", False)),
            "log_hz": number("log_hz", DEFAULT_LOG_HZ, MIN_LOG_HZ, MAX_LOG_HZ, " Hz"),
            "log_part_mb": number("log_part_mb", DEFAULT_LOG_PART_MB,
                                  MIN_LOG_PART_MB, MAX_LOG_PART_MB),
            "slack": bool(params.get("slack", False)),
            "tendon": tendon,
        }

    @staticmethod
    def _validate_tendon(raw) -> dict | None:
        """Spool radii (mm), torque per unit of each motor's reading (N·m per
        DUT mA, per load mA or 0.1 % of Present Load) and the loop's
        pretension (N, 0 unknown), folded into newtons per unit."""
        from orca_ui.hand.service import ServiceError

        if raw is None:
            return None
        if not isinstance(raw, dict):
            raise ServiceError("tendon needs {dut_spool_mm, load_spool_mm, dut_nm_per_ma, "
                               "load_nm_per_unit, pretension_n}")
        out = {}
        for key, lo, hi in (("dut_spool_mm", 0.5, 200.0), ("load_spool_mm", 0.5, 200.0),
                            ("dut_nm_per_ma", 1e-6, 0.1), ("load_nm_per_unit", 1e-6, 0.1),
                            ("pretension_n", 0.0, 1000.0)):
            try:
                value = _finite(raw.get(key, 0.0 if key == "pretension_n" else None))
            except (TypeError, ValueError):
                raise ServiceError(f"tendon {key} must be a number")
            if not lo <= value <= hi:
                raise ServiceError(f"tendon {key} must be {lo:g}..{hi:g}")
            out[key] = value
        internal = raw.get("internal")
        if internal is not None and not isinstance(internal, dict):
            raise ServiceError("tendon internal needs {dut, load}")
        drags = {side: _validate_drag((internal or {}).get(side), side, out[f"{side}_spool_mm"])
                 for side in ("dut", "load")}
        return {
            "internal": drags if any(drags.values()) else None,
            "dut_spool_mm": out["dut_spool_mm"],
            "load_spool_mm": out["load_spool_mm"],
            "dut_n_per_ma": out["dut_nm_per_ma"] * 1000 / out["dut_spool_mm"],
            "load_n_per_unit": out["load_nm_per_unit"] * 1000 / out["load_spool_mm"],
            "pretension_n": out["pretension_n"],
        }

    # ----- load profile ---------------------------------------------------------

    def _phase(self) -> float:
        """Cycle phase from where the DUT is and where it is heading."""
        run = self._run
        a, b = run.ends[END_A], run.ends[END_B]
        pos = run.last_pos if run.last_pos is not None else (run.cmd or a)
        f = min(1.0, max(0.0, (pos - a) / (b - a))) if b != a else 0.0
        return f / 2 if run.target_end == END_B else 0.5 + (1.0 - f) / 2

    def _profile_ma(self, phase: float) -> float:
        """Load in mA, positive resisting the DUT's A→B motion (open control)."""
        p = self.params
        value = self._shape_ma(phase)
        if p["direction"] == "oppose" and self._run.target_end == END_A:
            value = -value
        return value

    def _shape_ma(self, phase: float) -> float:
        """The operator's shape at this phase, before any direction flip."""
        p = self.params
        if p["sweep"] is not None:
            return self._sweep_target()
        if p["load_kind"] == "constant":
            return p["load_ma"]
        if p["waveform"] == "sine":
            return p["offset_ma"] + p["amplitude_ma"] * math.sin(2 * math.pi * phase)
        if p["waveform"] == "square":
            return p["offset_ma"] + (p["amplitude_ma"] if phase < 0.5 else -p["amplitude_ma"])
        f = 2 * phase if phase < 0.5 else 2 * (1 - phase)
        return p["offset_ma"] + p["amplitude_ma"] * f

    def _sweep_step(self) -> int:
        sweep = self.params["sweep"]
        return min(self._run.completed // sweep["cycles"], sweep["steps"] - 1)

    def _sweep_target(self) -> float:
        sweep = self.params["sweep"]
        f = self._sweep_step() / (sweep["steps"] - 1)
        return sweep["from_ma"] + f * (sweep["to_ma"] - sweep["from_ma"])

    def _leg_sign(self) -> float:
        """+1 when the DUT drives toward higher shaft degrees on this leg."""
        run = self._run
        other = END_A if run.target_end == END_B else END_B
        return math.copysign(1.0, run.ends[run.target_end] - run.ends[other])

    def _ramp(self, now: float) -> float:
        return min(1.0, (now - self._t0) / LOAD_RAMP_S)

    def _regulate(self, now: float, dut_current: float) -> None:
        """One PI step on a fresh DUT current sample (closed and drag control)."""
        p = self.params
        dt = now - self._loop_t if self._loop_t is not None else SAMPLE_PERIOD_S
        self._loop_t = now
        sign = self._leg_sign()
        run = self._run
        leg = 0 if run.target_end == END_B else 1
        moving = run.state == MOVING
        if sign != self._loop_sign:
            self._loop_sign = sign
            self._turn_t = now
            self._effort = dut_current * sign
        alpha = min(1.0, dt / EFFORT_FILTER_S)
        effort = dut_current * sign
        self._effort = effort if self._effort is None else self._effort + alpha * (effort - self._effort)
        # The PI works in DUT mA; the feedforward gain turns that into the
        # load's own unit (mA, or Goal PWM) and sets its limit there.
        gain = self._gain()
        limit = self._out_limit() / gain
        learning = moving and now - self._turn_t >= TURN_FREEZE_S and not self._slewing
        if p["control"] == "drag":
            self._drag_step(leg, gain, limit, learning, dt)
            return
        target = self._shape_ma(self._phase()) * self._ramp(now)
        self._setpoint = target
        err = target - self._effort
        integral = self._integrals[leg]
        raw = target + p["kp"] * err + integral
        saturated = abs(raw) >= limit
        pushing_out = saturated and (raw > 0) == (err > 0)
        if learning and not pushing_out:
            integral = max(-limit, min(limit, integral + p["ki"] * err * dt))
            self._integrals[leg] = integral
        if moving:
            self._brake = gain * max(-limit, min(limit, target + p["kp"] * err + integral))
        self._saturated = saturated
        if not self._run.approaching:
            self._stats.loop(target, self._effort, saturated)

    def _drag_step(self, leg: int, gain: float, limit: float, learning: bool,
                   dt: float) -> None:
        """Drag: the leg's help (DUT mA, along the motion) moves toward the
        DUT's effort, so in balance each motor carries half."""
        p = self.params
        help_ = self._integrals[leg]
        err = self._effort - help_
        if learning:
            help_ = max(0.0, min(limit, help_ + p["ki"] * err * dt))
            self._integrals[leg] = help_
        out = max(0.0, min(limit, help_ + p["kp"] * err))
        self._setpoint = None
        self._saturated = out >= limit
        self._brake = -gain * out if self._run.state in (MOVING, SETTLING) else 0.0

    def _gain(self) -> float:
        p = self.params
        return p["ff_pwm"] if self._drive == "pwm" else p["ff_gain"]

    def _out_limit(self) -> float:
        """The load's output ceiling in its own unit."""
        p = self.params
        if self._drive == "pwm":
            return PWM_FULL * p["pwm_limit_pct"] / 100
        return p["ceiling_ma"]

    def _load_goal(self, now: float) -> float:
        p = self.params
        if p["control"] != "open":
            # The brake pushes against the leg the DUT drives: the load shaft
            # turns sense × the DUT's, so its goal is the opposite of that.
            goal = -p["sense"] * self._leg_sign() * self._brake
            limit = self._out_limit()
            goal = self._slew(max(-limit, min(limit, goal)), now)
            if self._drive == "pwm":
                # A driven-back motor at PWM 0 brakes with its back-EMF; add
                # most of what cancels it at the load's own measured speed.
                goal += p["bemf_comp"] * p["ff_speed"] * self._load_vel
                goal = max(-PWM_FULL, min(PWM_FULL, goal))
            return goal
        resist = self._profile_ma(self._phase())
        ramp = self._ramp(now)
        # Resisting A→B means pushing the load shaft against the way it turns
        # when the DUT goes A→B: -(sense × sign(B - A)).
        travel = math.copysign(1.0, self._run.ends[END_B] - self._run.ends[END_A])
        goal = -p["sense"] * travel * resist * ramp
        return self._slew(max(-p["peak_ma"], min(p["peak_ma"], goal)), now)

    def _slew(self, goal: float, now: float) -> float:
        """The load's output moved toward the goal at no more than the slew rate."""
        dt = 0.0 if self._slew_t is None else max(0.0, now - self._slew_t)
        self._slew_t = now
        rate = LOAD_SLEW_MA_S * (self.params["ff_pwm"] if self._drive == "pwm" else 1.0)
        step = rate * dt
        out = self._slewed + max(-step, min(step, goal - self._slewed))
        self._slewing = abs(goal - out) > WRITE_DEADBAND_MA
        self._slewed = out
        return out

    # ----- run -----------------------------------------------------------------

    def history(self) -> dict:
        if self._history is None:
            return _empty_history(self._run_id)
        return self._history.payload(self._run_id)

    def run(self, ctx: OpContext) -> dict:
        from orca_ui.hand.service import ServiceError

        service = ctx.service
        session = service.session
        if session is None:
            raise ServiceError("hand not connected", status_code=503)
        p = self.params
        self._ctx = ctx
        self._run_id = ctx.run_id
        self._service = service
        self._hand = session.hand
        self._index = {int(m): i for i, m in enumerate(self._hand.config.motor_ids)}
        self._run = _MotorRun(p["dut"])
        self._dut_id = self._run.id
        self._load_id = p["load_id"]
        self._numbers = assignments_of(self._hand.config)
        self._history = _CycleHistory()
        self._slip_check = not bool(getattr(ctx.settings, "mock", False))
        self._webhook = slack.webhook(ctx.settings) if p["slack"] else None
        self._t0 = time.monotonic()
        self._stop_reason: str | None = None
        self._stop_why: str | None = None
        self._stats = _CycleStats()
        self._prev_state = self._run.state
        self._short_legs = 0
        self._baseline: list[dict] = []
        self._recent: deque[dict] = deque(maxlen=RECENT_CYCLES)
        self._first: list[dict] = []
        self._last_row: dict | None = None
        self._load_goal_ma = 0.0
        self._brake = 0.0
        self._integrals = [0.0, 0.0]
        self._slewed = 0.0
        self._slew_t: float | None = None
        self._slewing = False
        self._effort: float | None = None
        self._setpoint: float | None = None
        self._saturated = False
        self._loop_t: float | None = None
        self._loop_sign = 0.0
        self._turn_t = float("-inf")
        self._sweep_logged = -1
        self._load_written: float | None = None
        self._drive = "current"
        self._mode_before: int | None = None
        self._load_vel = 0.0
        self._play: tuple[float, float] | None = None
        self._learning = (float("inf"), float("-inf"))
        self._load_pos: float | None = None
        self._load_cur: float | None = None
        self._dut_tension: float | None = None
        self._load_tension: float | None = None
        self._load_start: float | None = None
        self._dut_start: float | None = None
        self._dut_temp: float | None = None
        self._load_temp: float | None = None
        self._dut_temp_max: float | None = None
        self._load_temp_max: float | None = None
        self._last_publish = 0.0
        self._last_sample = 0.0
        self._last_temp = float("-inf")
        self._last_log = float("-inf")
        self._live: dict = {}
        self._csv = _CsvLog(cycle_log_dir(ctx.settings), datetime.now(),
                            int(p["log_part_mb"] * 1_000_000),
                            prefix="load", columns=LOG_COLUMNS)

        self._log_plan(ctx)
        self._notify(self._start_text())
        service.set_direct_motor_mode(True, from_operation=True)
        try:
            self._drive = self._engage_load()
            ctx.log(f"load motor {self._label(self._load_id)}: "
                    + ("current control" if self._drive == "current" else
                       f"no current control — driven by PWM (limit {p['pwm_limit_pct']:g} %)"))
            self._write_load(0.0)
            positions = self._hand.get_motor_pos(as_dict=True)
            self._dut_start = _deg(positions[self._dut_id])
            self._load_start = self._load_pos = _deg(positions[self._load_id])
            self._run.begin(self._dut_start, time.monotonic())
            try:
                self._read_temps(time.monotonic())
                ctx.set_phase("cycling", detail=self._detail(),
                              progress=self._run.progress())
                self._publish(ctx, force=True)
                self._loop(ctx)
                self._stop_reason = self._stop_reason or "cycles_done"
            except _AutoStop as stop:
                self._stop_reason, self._stop_why = stop.reason, stop.why
                ctx.log(f"auto-stop: {stop.why}")
        except OperationStopped:
            torqued = self._service.supervisor.status().torque_enabled
            self._stop_reason = "stopped" if torqued else "estop"
            raise
        except Exception as exc:
            self._stop_reason, self._stop_why = "error", str(exc)
            raise
        finally:
            self._release()
            service.set_direct_motor_mode(False, from_operation=True)
            self._csv.close()
            self._publish(ctx, force=True)
            self._log_report(ctx)
            self._notify(self._end_text())

        return self._result()

    def handle_input(self, value: str) -> bool:
        if value not in (LOG_ON, LOG_OFF):
            return False
        self._log_wanted = value == LOG_ON
        return True

    def _sync_log(self, ctx: OpContext) -> None:
        if self._log_wanted == self._csv.on:
            return
        if self._log_wanted:
            self._csv.open()
            ctx.log(f"logging to {self._csv.name}")
        else:
            self._csv.close()
            ctx.log(f"logging off after {self._csv.rows} rows")
        self._publish(ctx, force=True)

    def _loop(self, ctx: OpContext) -> None:
        dt = 1.0 / STREAM_HZ
        next_t = time.monotonic()
        run = self._run
        while not run.done:
            ctx.check_stop()
            ctx.pause_point()
            now = time.monotonic()
            self._sync_log(ctx)
            if now - self._last_sample >= SAMPLE_PERIOD_S:
                self._sample(now)
            if now - self._last_temp >= TEMP_PERIOD_S:
                self._read_temps(now)
            if run.finish_hold_if_due(now):
                self._close_cycle(ctx, now)
            if run.tick(now, dt):
                self._hand.write_motor_pos(
                    [self._dut_id], np.asarray([math.radians(run.cmd)], dtype=float))
            self._drive_load(now)
            self._publish(ctx)
            next_t += dt
            delay = next_t - time.monotonic()
            if delay > 0:
                ctx.sleep(delay)
            else:
                next_t = time.monotonic()

    # ----- bus -------------------------------------------------------------------

    def _write_load(self, value: float) -> None:
        """The load's output: Goal Current in mA, or Goal PWM in units."""
        client = self._hand.motor_client
        with self._hand._motor_lock:
            if self._drive == "pwm":
                client.sync_write([self._load_id], [int(round(value))],
                                  ADDR_GOAL_PWM, 2)
            else:
                client.write_desired_current([self._load_id], np.asarray([value], dtype=float))
        self._load_written = value

    # ----- verified mode switching ---------------------------------------------------

    def _raw_client(self):
        """The real Dynamixel client, for register reads; None on a mock or
        another family (those keep orca_core's own mode switch)."""
        try:
            from orca_core.hardware.dynamixel_client import DynamixelClient
        except Exception:
            return None
        client = self._hand.motor_client
        return client if isinstance(client, DynamixelClient) else None

    @staticmethod
    def _txrx(client, name: str, motor_id: int, address: int, value: int | None = None):
        fn = getattr(client.packet_handler, name)
        if value is None:
            data, result, error = fn(client.port_handler, motor_id, address)
            return data if result == 0 and error == 0 else None
        result, error = fn(client.port_handler, motor_id, address, value)
        return result == 0 and error == 0

    def _set_mode(self, client, motor_id: int, mode: int, enable: bool = True) -> int | None:
        """Write an operating mode and return what the motor then reports.
        Position modes get their goal set to where the shaft is first."""
        from orca_core.hardware.dynamixel_client import signed_to_unsigned, unsigned_to_signed

        with self._hand._motor_lock, client._bus_lock:
            self._txrx(client, "write1ByteTxRx", motor_id, ADDR_TORQUE_ENABLE, 0)
            self._txrx(client, "write1ByteTxRx", motor_id, ADDR_OPERATING_MODE, mode)
            got = self._txrx(client, "read1ByteTxRx", motor_id, ADDR_OPERATING_MODE)
            if got in POSITION_MODES:
                raw = self._txrx(client, "read4ByteTxRx", motor_id, ADDR_PRESENT_POSITION)
                if raw is not None:
                    here = unsigned_to_signed(raw, size=4)
                    self._txrx(client, "write4ByteTxRx", motor_id, ADDR_GOAL_POSITION,
                               signed_to_unsigned(here, size=4))
            elif got == MODE_PWM:
                self._txrx(client, "write2ByteTxRx", motor_id, ADDR_GOAL_PWM, 0)
            elif got == MODE_CURRENT:
                self._txrx(client, "write2ByteTxRx", motor_id, ADDR_GOAL_CURRENT, 0)
            if enable:
                self._txrx(client, "write1ByteTxRx", motor_id, ADDR_TORQUE_ENABLE, 1)
            modes = getattr(client, "_operating_modes", None)
            if isinstance(modes, dict) and got is not None:
                modes[motor_id] = got
        return got

    def _engage_load(self) -> str:
        """Current control if the load takes it, else PWM (closed control
        only); the switch is read back, never assumed."""
        from orca_ui.hand.service import ServiceError

        client = self._raw_client()
        if client is None:
            self._hand.set_control_mode("current", [self._load_id])
            return "current"
        load = self._load_id
        self._mode_before = self._txrx(client, "read1ByteTxRx", load, ADDR_OPERATING_MODE)
        if self._set_mode(client, load, MODE_CURRENT) == MODE_CURRENT:
            return "current"
        if self.params["control"] == "open":
            self._restore_load_mode(enable=True)
            raise ServiceError(
                f"motor {self._label(load)} has no current control (an XC430-T240BB has "
                "none) — use 'DUT torque, closed loop', which drives it by PWM",
                status_code=409)
        got = self._set_mode(client, load, MODE_PWM)
        if got == MODE_PWM:
            return "pwm"
        self._restore_load_mode(enable=True)
        raise ServiceError(f"motor {self._label(load)} takes neither current nor PWM "
                           f"control (its mode reads {got})", status_code=409)

    def _restore_load_mode(self, enable: bool) -> None:
        """The configured mode back; a model without it gets the mode it had,
        else plain position control."""
        from orca_core.constants import MODE_MAP

        hand = self._hand
        client = self._raw_client()
        if client is None:
            hand.set_control_mode(hand.config.control_mode, [self._load_id])
            return
        wanted = MODE_MAP.get(hand.config.control_mode, MODE_POSITION)
        for mode in (wanted, self._mode_before, MODE_POSITION):
            if mode is None or mode not in POSITION_MODES:
                continue
            if self._set_mode(client, self._load_id, mode, enable=enable) == mode:
                return
        logger.error("load motor %s: no position mode could be restored", self._load_id)

    def _drive_load(self, now: float) -> None:
        goal = self._load_goal(now)
        self._load_goal_ma = goal
        if self._load_written is None or abs(goal - self._load_written) >= WRITE_DEADBAND_MA:
            self._write_load(goal)

    def _sample(self, now: float) -> None:
        self._last_sample = now
        try:
            state = self._hand.get_motor_state()
        except Exception:
            return
        run = self._run
        di, li = self._index[self._dut_id], self._index[self._load_id]
        pos, cur = _deg(state.position[di]), float(state.current[di])
        self._load_vel = _deg(state.velocity[li])
        self._load_pos, self._load_cur = _deg(state.position[li]), float(state.current[li])
        run.observe(now, pos, cur)
        if self.params["control"] != "open":
            self._regulate(now, cur)
        sign = self._leg_sign()
        effort = cur * sign
        # Positive while the load resists the DUT's motion on this leg.
        brake = -self.params["sense"] * sign * self._load_cur
        if run.state in (MOVING, SETTLING) and not run.approaching:
            err = (run.cmd - pos) if run.mode != "step" and run.state == MOVING else None
            self._stats.moving(cur, err)
            self._stats.leg(0 if run.target_end == END_B else 1, effort, brake,
                            _deg(state.velocity[di]), self._load_vel)
        tendon = self.params["tendon"]
        self._dut_tension = effort * tendon["dut_n_per_ma"] if tendon else None
        self._load_tension = brake * tendon["load_n_per_unit"] if tendon else None
        self._stats.load(self._load_cur)
        if self._prev_state == SETTLING and run.state == HOLDING:
            self._end_of_leg(pos)
        self._prev_state = run.state
        self._check_slip(pos)
        self._live = {
            "t": time.time(),
            "phase": round(self._phase(), 3),
            "dut_target_deg": round(run.cmd, 2) if run.cmd is not None else None,
            "dut_position_deg": round(pos, 2),
            "dut_current_ma": round(cur, 1),
            "load_goal_ma": round(self._load_goal_ma, 1) if self._drive == "current" else None,
            "load_goal_pct": (round(100 * self._load_goal_ma / PWM_FULL, 1)
                              if self._drive == "pwm" else None),
            "dut_setpoint_ma": _r1(self._setpoint),
            "dut_effort_ma": _r1(self._effort),
            "saturated": self._saturated,
            # Without current control the register reads Present Load, 0.1 %.
            "load_current_ma": round(self._load_cur, 1) if self._drive == "current" else None,
            "load_present_pct": round(self._load_cur / 10, 1) if self._drive == "pwm" else None,
            "load_position_deg": round(self._load_pos, 2),
            "dut_tension_n": _r2(self._dut_tension),
            "load_tension_n": _r2(self._load_tension),
        }
        if self._csv.on and now - self._last_log >= 1.0 / self.params["log_hz"]:
            self._last_log = now
            self._csv.write(**self._sample_fields(now), event="sample")

    def _end_of_leg(self, pos: float) -> None:
        """A leg settled: how far short of its end did the DUT stop?"""
        run = self._run
        err = abs(run.target - pos)
        if not run.approaching:
            self._stats.end_err = max(self._stats.end_err, err)
        if err > self.params["stall_tol_deg"]:
            self._short_legs += 1
            if self._short_legs >= self.params["stall_legs"]:
                raise _AutoStop("stall", f"{self._short_legs} legs in a row ended "
                                f"{err:.1f}° short of their end (tolerance "
                                f"{self.params['stall_tol_deg']:g}°)")
        else:
            self._short_legs = 0

    def _check_slip(self, dut_pos: float) -> None:
        """A coupling has play: the load-to-DUT offset swings within a band as
        the torque reverses. The first full cycle learns that band; a slip is
        the offset leaving it by more than the tolerance. Until then only a
        gross let-go is caught."""
        if not self._slip_check or self._dut_start is None or self._load_start is None:
            return
        p = self.params
        offset = (self._load_pos - self._load_start) - p["sense"] * p["ratio"] * (dut_pos - self._dut_start)
        run = self._run
        if self._play is None:
            if not run.approaching and run.completed == 0:
                lo, hi = self._learning
                self._learning = (min(lo, offset), max(hi, offset))
            elif run.completed >= 1:
                self._play = self._learning
            if abs(offset) > max(SLIP_GROSS_DEG, 3 * p["slip_deg"]):
                raise _AutoStop("slip", f"the load shaft is {offset:+.0f}° away from where the "
                                "coupling puts it, before its play was learned")
            return
        lo, hi = self._play
        out = offset - hi if offset > hi else lo - offset if offset < lo else 0.0
        if out > p["slip_deg"]:
            raise _AutoStop("slip", f"the load shaft is {out:.0f}° outside the coupling's play "
                            f"({hi - lo:.0f}° learned in the first cycle; tolerance "
                            f"{p['slip_deg']:g}°)")

    def _read_temps(self, now: float) -> None:
        self._last_temp = now
        try:
            temps = self._hand.get_motor_temp(as_dict=True)
        except Exception:
            return
        self._dut_temp = float(temps[self._dut_id])
        self._load_temp = float(temps[self._load_id])
        self._dut_temp_max = max(self._dut_temp, self._dut_temp_max or self._dut_temp)
        self._load_temp_max = max(self._load_temp, self._load_temp_max or self._load_temp)
        p = self.params
        if self._dut_temp >= p["dut_temp_limit_c"]:
            raise _AutoStop("dut_temp", f"motor under test at {self._dut_temp:.0f} °C, "
                            f"limit {p['dut_temp_limit_c']:g} °C")
        if self._load_temp >= p["load_temp_limit_c"]:
            raise _AutoStop("load_temp", f"load motor at {self._load_temp:.0f} °C, "
                            f"limit {p['load_temp_limit_c']:g} °C")

    def _release(self) -> None:
        """Load off and back in its configured mode, DUT held where it is,
        the console's ceiling back on. After an e-stop the load stays
        released: the mode switch would otherwise turn its torque back on."""
        hand = self._hand
        torqued = self._service.supervisor.status().torque_enabled
        try:
            self._write_load(0.0)
        except Exception:
            logger.exception("could not zero the load output")
        try:
            self._restore_load_mode(enable=torqued)
        except Exception:
            logger.exception("could not restore the load motor's control mode")
        if not torqued:
            try:
                hand.disable_torque([self._load_id])
            except Exception:
                pass
            return
        try:
            position = hand.get_motor_pos(as_dict=True)[self._dut_id]
            hand.write_motor_pos([self._dut_id], np.asarray([position], dtype=float))
        except Exception:
            pass
        try:
            self._service.reapply_current_ceiling()
        except Exception:
            pass

    # ----- cycles ------------------------------------------------------------------

    def _close_cycle(self, ctx: OpContext, now: float) -> None:
        run = self._run
        report = run.report(now)
        row = {
            "cycle": run.completed,
            "t_s": round(now - self._t0, 1),
            **self._stats.row(),
            **self._stats.tendon_row(self.params["tendon"]),
            "span_deg": report["span_deg"],
            "shortfall_deg": report["shortfall_deg"],
            "hold_from_ma": report["hold_current_from_ma"],
            "hold_to_ma": report["hold_current_to_ma"],
            "cycle_s": report["cycle_s"],
            "dut_temp_c": self._dut_temp,
            "load_temp_c": self._load_temp,
        }
        self._stats = _CycleStats()
        self._last_row = row
        self._history.add(row)
        if len(self._first) < BASELINE_CYCLES:
            self._first.append(row)
        self._recent.append(row)
        if self._csv.on:
            self._csv.write(**{**self._sample_fields(now), **row}, event="cycle")
        if run.completed % 100 == 0:
            ctx.log(self._progress_line(row))
        if self.params["sweep"] is not None and not run.done:
            step = self._sweep_step()
            if step != self._sweep_logged:
                self._sweep_logged = step
                ctx.log(f"sweep step {step + 1}/{self.params['sweep']['steps']}: "
                        f"DUT target {self._sweep_target():.0f} mA")
        ctx.set_detail(self._detail())
        progress = run.progress()
        if progress is not None:
            ctx.set_progress(progress)
        self._publish(ctx, force=True)
        self._check_cycle(row)

    def _check_cycle(self, row: dict) -> None:
        p = self.params
        if p["track_err_deg"] > 0 and row["track_err_deg"] > p["track_err_deg"]:
            raise _AutoStop("tracking", f"cycle {row['cycle']}: tracking error "
                            f"{row['track_err_deg']:.1f}° over the {p['track_err_deg']:g}° limit")
        if p["drift_pct"] <= 0 or len(self._first) < BASELINE_CYCLES \
                or row["cycle"] < BASELINE_CYCLES + RECENT_CYCLES:
            return
        factor = 1 + p["drift_pct"] / 100
        for key, floor, unit in (("dut_peak_ma", DRIFT_FLOOR_MA, "mA"),
                                 ("track_err_deg", DRIFT_FLOOR_DEG, "°")):
            base = _avg(self._first, key)
            recent = _avg(list(self._recent), key)
            if base is None or recent is None:
                continue
            if recent > base * factor and recent - base > floor:
                name = "peak current" if key == "dut_peak_ma" else "tracking error"
                raise _AutoStop("drift", f"{name} over the last {RECENT_CYCLES} cycles is "
                                f"{recent:.1f} {unit}, {100 * (recent / base - 1):.0f}% above "
                                f"the first {BASELINE_CYCLES} ({base:.1f} {unit})")

    # ----- snapshot ----------------------------------------------------------------

    def _detail(self) -> str:
        run = self._run
        total = "" if run.loop else f"/{run.cycles_target}"
        bits = [f"cycle {run.completed}{total}"]
        if self._dut_temp is not None:
            bits.append(f"DUT {self._dut_temp:.0f} °C")
        if self._load_temp is not None:
            bits.append(f"load {self._load_temp:.0f} °C")
        return " · ".join(bits)

    def _publish(self, ctx: OpContext, force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - self._last_publish < PUBLISH_PERIOD_S:
            return
        self._last_publish = now
        p = self.params
        run = self._run
        report = run.report(now)
        ctx.set_extra({
            "elapsed_s": round(now - self._t0, 1),
            "progress": run.progress(),
            "cycle": run.completed,
            "cycles": report["cycles"],
            "eta_s": report["eta_s"],
            "cycles_per_min": report["cycles_per_min"],
            "dut_state": report["state"],
            "dut_id": self._dut_id,
            "load_id": self._load_id,
            "control": p["control"],
            "load_drive": self._drive,
            "pwm_limit_pct": p["pwm_limit_pct"],
            "sweep": (None if p["sweep"] is None else {
                **p["sweep"], "step": self._sweep_step(),
                "target_ma": round(self._sweep_target(), 1)}),
            "load_kind": p["load_kind"],
            "direction": p["direction"],
            "waveform": p["waveform"],
            "peak_ma": p["peak_ma"],
            "ceiling_ma": p["ceiling_ma"],
            "dut_temp_c": self._dut_temp,
            "load_temp_c": self._load_temp,
            "dut_temp_max_c": self._dut_temp_max,
            "load_temp_max_c": self._load_temp_max,
            "dut_temp_limit_c": p["dut_temp_limit_c"],
            "load_temp_limit_c": p["load_temp_limit_c"],
            "track_err_limit_deg": p["track_err_deg"],
            "drift_pct": p["drift_pct"],
            "baseline": self._baseline_summary(),
            "slip_check": self._slip_check,
            "tendon": (None if p["tendon"] is None else {
                **{k: p["tendon"][k] for k in ("dut_spool_mm", "load_spool_mm", "pretension_n")},
                "internal": [side for side, d in (p["tendon"]["internal"] or {}).items() if d]}),
            "stop_reason": self._stop_reason,
            "stop_detail": self._stop_why or STOP_REASONS.get(self._stop_reason or ""),
            "live": dict(self._live),
            "last_cycle": self._last_row,
            "history_points": len(self._history) if self._history else 0,
            "history_last": self._history.last() if self._history else None,
            "log": {"on": self._csv.on, "file": self._csv.name,
                    "files": list(self._csv.files), "rows": self._csv.rows},
        })
        ctx.set_detail(self._detail())

    def _baseline_summary(self) -> dict | None:
        if len(self._first) < BASELINE_CYCLES:
            return None
        return {k: _avg(self._first, k) for k in ("dut_peak_ma", "track_err_deg")}

    def _result(self) -> dict:
        return {
            "elapsed_s": round(time.monotonic() - self._t0, 1),
            "cycles": self._run.completed,
            "stop_reason": self._stop_reason,
            "stop_detail": self._stop_why or STOP_REASONS.get(self._stop_reason or ""),
            "first": _summary(self._first),
            "last": _summary(list(self._recent)),
            "dut_temp_max_c": self._dut_temp_max,
            "load_temp_max_c": self._load_temp_max,
            "log_file": self._csv.files[-1] if self._csv.files else None,
            "log_files": list(self._csv.files),
            "log_rows": self._csv.rows,
        }

    # ----- csv / log / slack -------------------------------------------------------

    def _label(self, motor_id: int) -> str:
        number = self._numbers.get(motor_id)
        return f"{number} (id {motor_id})" if number is not None else f"id {motor_id}"

    def _sample_fields(self, now: float) -> dict:
        run = self._run
        return {
            "time": datetime.now().isoformat(timespec="milliseconds"),
            "t_s": now - self._t0,
            "cycle": run.completed,
            "phase": round(self._phase(), 3),
            "dut_state": run.state,
            "dut_target_deg": run.cmd,
            "dut_position_deg": run.last_pos,
            "dut_current_ma": run.last_cur,
            "dut_setpoint_ma": self._setpoint,
            "dut_effort_ma": self._effort,
            "load_goal_ma": self._load_goal_ma,
            "load_current_ma": self._load_cur,
            "load_position_deg": self._load_pos,
            "dut_tension_n": self._dut_tension,
            "load_tension_n": self._load_tension,
            "dut_temp_c": self._dut_temp,
            "load_temp_c": self._load_temp,
        }

    def _load_text(self) -> str:
        p = self.params
        closed = p["control"] == "closed"
        tendon = p["tendon"]
        per_ma = None if tendon is None else (
            tendon["dut_n_per_ma"] if closed else tendon["load_n_per_unit"])

        def amount(ma: float, signed: bool = True) -> str:
            text = f"{ma:+.0f} mA" if signed else f"{ma:.0f} mA"
            return text if per_ma is None else text + f" ({ma * per_ma:{'+' if signed else ''}.1f} N)"

        if p["control"] == "drag":
            return ("pulling along: both motors turn the same way and share the drag "
                    f"(kp {p['kp']:g}, ki {p['ki']:g}/s, ff {p['ff_gain']:g})")
        if closed:
            if p["sweep"] is not None:
                sw = p["sweep"]
                shape = (f"DUT torque swept {amount(sw['from_ma'])} → {amount(sw['to_ma'])} "
                         f"in {sw['steps']} steps of {sw['cycles']} cycles")
            elif p["load_kind"] == "constant":
                shape = f"DUT torque held at {amount(p['load_ma'])}"
            else:
                shape = (f"DUT torque {p['waveform']} {amount(p['offset_ma'])} ± "
                         f"{amount(p['amplitude_ma'], signed=False)} over the cycle")
            text = shape + f" (closed loop, kp {p['kp']:g}, ki {p['ki']:g}/s, ff {p['ff_gain']:g})"
        else:
            if p["load_kind"] == "constant":
                shape = f"constant {amount(p['load_ma'])}"
            else:
                shape = (f"{p['waveform']} {amount(p['offset_ma'])} ± "
                         f"{amount(p['amplitude_ma'], signed=False)} over the cycle")
            text = shape + (", always braking" if p["direction"] == "oppose" else ", fixed direction")
        if tendon is not None and tendon["pretension_n"] > 0:
            text += f", tendon pretensioned to {tendon['pretension_n']:g} N"
        return text

    def _log_plan(self, ctx: OpContext) -> None:
        p, run = self.params, self._run
        count = "nonstop" if run.loop else f"{run.cycles_target} cycles"
        ctx.log(f"load test: motor {self._label(self._dut_id)} cycles "
                f"{run.ends[END_A]:.1f}° ↔ {run.ends[END_B]:.1f}° at {run.speed:g}°/s, "
                f"{count}; motor {self._label(self._load_id)} loads it, {self._load_text()}"
                + (" — logging to CSV" if self._log_wanted else ""))
        ctx.log(f"  stop at DUT {p['dut_temp_limit_c']:g} °C, load {p['load_temp_limit_c']:g} °C, "
                f"{p['stall_legs']} short legs (> {p['stall_tol_deg']:g}°)"
                + (f", tracking > {p['track_err_deg']:g}°" if p["track_err_deg"] > 0 else "")
                + (f", +{p['drift_pct']:g}% drift" if p["drift_pct"] > 0 else "")
                + (f", {p['slip_deg']:g}° slip" if self._slip_check else
                   " (slip check off: mock)"))

    @staticmethod
    def _progress_line(row: dict) -> str:
        return (f"cycle {row['cycle']}: peak {row['dut_peak_ma']:.0f} mA, tracking "
                f"{row['track_err_deg']:.1f}°, DUT {_fmt(row['dut_temp_c'], '°C')}, "
                f"load {_fmt(row['load_temp_c'], '°C')}")

    def _log_report(self, ctx: OpContext) -> None:
        ctx.log(f"load test over after {_fmt_s(time.monotonic() - self._t0)}, "
                f"{self._run.completed} cycles: "
                f"{self._stop_why or STOP_REASONS.get(self._stop_reason or '', '')}")
        if self._csv.rows:
            ctx.log(f"  log: {self._csv.rows} rows in {len(self._csv.files)} "
                    f"file(s) under {os.path.dirname(self._csv.path)}")

    def _notify(self, text: str) -> None:
        if self._webhook:
            slack.post(self._webhook, text)

    def _start_text(self) -> str:
        run = self._run
        count = "nonstop" if run.loop else f"{run.cycles_target:,} cycles"
        return (f"▶️ *Load test started* — motor {self._label(self._dut_id)} against "
                f"{self._label(self._load_id)}, {count}, {self._load_text()}")

    def _end_text(self) -> str:
        reason = self._stop_reason or "error"
        icon = "🏁" if reason == "cycles_done" else ("⏹️" if reason == "stopped" else "🔴")
        lines = [f"{icon} *Load test ended*: "
                 f"{self._stop_why or STOP_REASONS.get(reason, reason)}",
                 f"{self._run.completed:,} cycles in {_fmt_s(time.monotonic() - self._t0)}"]
        first, last = _summary(self._first), _summary(list(self._recent))
        if first and last:
            for key, name, unit, digits in (("dut_peak_ma", "peak current", " mA", 1),
                                            ("dut_mean_ma", "mean current", " mA", 1),
                                            ("track_err_deg", "tracking error", "°", 1),
                                            ("shortfall_deg", "span shortfall", "°", 1),
                                            ("t_dut_n", "tension at the DUT", " N", 1),
                                            ("friction_ab_n", "friction A→B", " N", 2),
                                            ("friction_ba_n", "friction B→A", " N", 2),
                                            ("bowden_ab_n", "tubes alone A→B", " N", 2),
                                            ("bowden_ba_n", "tubes alone B→A", " N", 2),
                                            ("eta_ab", "loop efficiency A→B", "", 2),
                                            ("eta_ba", "loop efficiency B→A", "", 2)):
                if first.get(key) is not None and last.get(key) is not None:
                    lines.append(f"• {name}: {first[key]:.{digits}f} → "
                                 f"{last[key]:.{digits}f}{unit}")
        lines.append(f"• max temperature: DUT {_fmt(self._dut_temp_max, '°C')}, "
                     f"load {_fmt(self._load_temp_max, '°C')}")
        if self._csv.files:
            lines.append(f"• log: `{self._csv.files[-1]}`")
        return "\n".join(lines)


def _avg(rows: list[dict], key: str) -> float | None:
    values = [r[key] for r in rows if r.get(key) is not None]
    return sum(values) / len(values) if values else None


def _summary(rows: list[dict]) -> dict | None:
    if not rows:
        return None
    return {k: (round(v, 2) if (v := _avg(rows, k)) is not None else None)
            for k in HISTORY_KEYS[2:]}


def _r1(value: float | None) -> float | None:
    return None if value is None else round(value, 1)


def _r2(value: float | None) -> float | None:
    return None if value is None else round(value, 2)


def _fmt(value: float | None, unit: str) -> str:
    return "—" if value is None else f"{value:.0f} {unit}"


def _fmt_s(seconds: float) -> str:
    m, s = divmod(int(seconds), 60)
    h, m = divmod(m, 60)
    return f"{h}h {m:02d}m {s:02d}s" if h else f"{m}m {s:02d}s"

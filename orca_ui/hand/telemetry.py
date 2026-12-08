"""Sampler threads: hardware state → StreamHub topics.

Three cadences: fast (encoder-measured joints + tactile, in-memory reads),
mid (loop trim, and the motor estimate on hands without a loop), slow (motor
telemetry, stream stats). All rates come from settings and are decoupled from
the hardware rates — orca_core's clients buffer the latest frame internally.

Motor-bus reads share the servo bus with the joint loop's writes, so with a
loop running they are confined to the slow tick, one per tick, and deferred
while the hand is being driven.
"""

from __future__ import annotations

import logging
import math
import threading
import time
from typing import Callable

from orca_core.hardware.sensing.constants import (
    AUTO_ENC_ANGLE_MASK,
    AUTO_ENC_NUM_JOINTS,
    ENCODER_LSB_DEG,
    JOINT_TO_ENCODER_SLOT,
)
from orca_core.hardware.sensing.health import EncoderStreamHealth

from orca_ui.hand.faults import (
    BusErrorMonitor,
    TrackingMonitor,
    classify_hw_error,
)
from orca_ui.streaming import topics as T
from orca_ui.streaming.hub import StreamHub

logger = logging.getLogger(__name__)

# How often the latched Hardware Error Status registers are swept. One
# transaction where the motor family can read the register from every motor at
# once, one read per motor otherwise.
HW_ERROR_SWEEP_S = 10.0
# While a motor is being held off to cool, the hold has to be re-asserted
# faster than the hardware brings it back.
FAULT_HOLD_POLL_S = 1.0
# Consecutive failed or stale motor reads before the bus going quiet is
# reported. Skipping a stale read is normal and must not shout; a bus that
# has stopped answering is not, and left unreported it reads as a hand that
# simply stopped moving for no recorded reason.
STALE_READ_WARN_AFTER = 5

# Bare motor mode reads position and current this often. There is no control
# loop to starve and no tendon whose timing matters — the point of a bench is
# watching the current while a motor pushes — so the usual pacing does not
# apply. Two transactions a cycle for a whole chain is a fraction of what the
# joint loop does at 200 Hz.
BENCH_TELEMETRY_HZ = 20.0

# Temperature rides the same tick but far slower: it moves over minutes, and
# it is a bus round trip of its own. Slow enough to cost nothing, fast enough
# that a motor heating under load is visible while it happens.
BENCH_TEMP_HZ = 1.0

# Motor-bus telemetry on a hand with no joint loop. Current is what an operator
# watches while tensioning, so it reads at the same rate bare motor mode uses;
# there is no control loop to starve, and one transaction a tick for a whole
# chain is a fraction of what the joint loop does at 200 Hz. Temperature rides
# the same tick far slower: it moves over minutes and costs a round trip of its
# own.
MOTOR_TELEMETRY_HZ = 20.0
MOTOR_TELEMETRY_MIN_INTERVAL_S = 1.0 / MOTOR_TELEMETRY_HZ
MOTOR_TEMP_HZ = 1.0

# How long motor telemetry may go unread while the hand keeps moving before a
# read is forced through anyway.
MAX_TELEMETRY_STALENESS_S = 30.0

# Measured-stream fallback hysteresis: a joint is dropped from the published
# measured stream the moment its encoder health window is unhealthy, and
# readmitted only after this many consecutive healthy windows (~1 s each).
# Without the hysteresis a flapping sensor leaks a burst of noise into the
# 3D model every time one window happens to pass clean.
ENCODER_RESTORE_WINDOWS = 5


def _clean_angles(angles: dict | None) -> dict | None:
    """Drop None/NaN entries and round for the wire."""
    if not angles:
        return None
    out = {}
    for joint, value in angles.items():
        if value is None:
            continue
        value = float(value)
        if math.isnan(value):
            continue
        out[joint] = round(value, 2)
    return out or None


class SensorHealthMonitor:
    """Rolls encoder frames into windowed per-joint health verdicts and
    assembles the ``sensors.health`` payload — the browser twin of
    orca_core's ``scripts/monitor_sensors.py`` electrical monitor.

    ``feed`` runs on the fast tick (in-memory read, no bus traffic);
    ``payload`` runs on the slow tick and closes the accumulation window, so
    verdicts cover roughly the last second of frames.
    """

    def __init__(self):
        self._health = EncoderStreamHealth()
        self._last_ts: float | None = None
        self._last_reading = None
        self._prev_rates: dict[str, tuple[float, int]] = {}  # name -> (t, frames)

    def feed(self, reading) -> None:
        if reading is None:
            return
        if reading.timestamp != self._last_ts:
            self._health.update(reading)
            self._last_ts = reading.timestamp
        self._last_reading = reading

    @staticmethod
    def _verdict(report) -> str:
        if report.healthy:
            return "live"
        if report.frames == 0:
            return "no frames"
        if report.parity_errors:
            return "parity"
        if report.angle_error_flags:
            return "chip error"
        return "no encoder"  # stuck/floating bus: no chip answering this slot

    def _rate(self, name: str, frames_ok: int | None) -> float:
        if frames_ok is None:
            self._prev_rates.pop(name, None)
            return 0.0
        now = time.monotonic()
        prev = self._prev_rates.get(name)
        self._prev_rates[name] = (now, frames_ok)
        if prev is None or now <= prev[0]:
            return 0.0
        return max(0.0, (frames_ok - prev[1]) / (now - prev[0]))

    def _encoder_section(self, session) -> dict:
        stats = _call(session, "encoder_stats")
        reading = self._last_reading
        health, self._health = self._health, EncoderStreamHealth()
        joints = {}
        for joint, slot in JOINT_TO_ENCODER_SLOT.items():
            report = health.report(slot)
            deg = None
            if reading is not None:
                deg = round((int(reading.raw_counts[slot]) & AUTO_ENC_ANGLE_MASK)
                            * ENCODER_LSB_DEG, 2)
            joints[joint] = {
                "slot": slot,
                "deg": deg,
                "verdict": self._verdict(report),
                "reason": report.reason,
            }
        live = sum(1 for j in joints.values() if j["verdict"] == "live")
        out = {
            "present": True,
            "hz": round(self._rate("enc", getattr(stats, "frames_ok", None)), 1),
            "error_byte": reading.error_byte if reading is not None else None,
            "joints": joints,
            "live": live,
            "total": AUTO_ENC_NUM_JOINTS,
        }
        if stats is not None:
            freshness = stats.last_freshness_ms
            out["fresh_ms"] = None if math.isinf(freshness) else round(freshness, 0)
        return out

    def _tactile_section(self, session) -> dict:
        cfg = _call(session, "tactile_configuration")
        stats = _call(session, "tactile_stats")
        fingers = {}
        if cfg is not None:
            for finger, connected in cfg.connected.items():
                fingers[finger] = {
                    "connected": bool(connected),
                    "taxels": int(cfg.num_taxels.get(finger, 0)),
                }
        return {
            "present": True,
            "hz": round(self._rate("tac", getattr(stats, "frames_ok", None)), 1),
            "stream_rearms": getattr(stats, "stream_rearms", None),
            "fingers": fingers,
        }

    def payload(self, session) -> dict:
        out: dict = {"encoders": None, "tactile": None, "links": {}}
        if session.caps.encoders:
            out["encoders"] = self._encoder_section(session)
        else:
            self._health = EncoderStreamHealth()
            self._last_reading = None
        if session.caps.tactile:
            out["tactile"] = self._tactile_section(session)
        link_health = _call(session, "sensing_link_health") or {}
        for name, health in link_health.items():
            out["links"][name] = {
                "connected": health.connected,
                "port_dead": health.port_dead,
                "port_error": health.port_error,
                "resyncs": health.stats.bad_header_resyncs,
                "bad_lrc": sum(health.stats.frames_bad_lrc.values()),
            }
        return out


def _call(obj, name: str):
    """Optional-accessor call: None when absent or failing (sessions are
    duck-typed; reads may race a reconnect tearing the link down)."""
    fn = getattr(obj, name, None)
    if fn is None:
        return None
    try:
        return fn()
    except Exception:
        return None


class _Sampler(threading.Thread):
    def __init__(self, name: str, period_s: float, tick: Callable[[], None]):
        super().__init__(name=name, daemon=True)
        self._period = period_s
        self._tick = tick
        self._stop_event = threading.Event()

    def stop(self) -> None:
        self._stop_event.set()

    def run(self) -> None:
        while not self._stop_event.is_set():
            started = time.monotonic()
            try:
                self._tick()
            except Exception:
                # Session may vanish mid-read during reconnects; the
                # supervisor owns recovery, samplers just keep sampling.
                logger.debug("sampler tick failed", exc_info=True)
            elapsed = time.monotonic() - started
            self._stop_event.wait(timeout=max(0.0, self._period - elapsed))


class TelemetryService:
    def __init__(self, service, hub: StreamHub, settings):
        self._service = service
        self._hub = hub
        self._samplers = [
            _Sampler("telemetry-fast", 1.0 / settings.fast_hz, self._fast_tick),
            _Sampler("telemetry-mid", 1.0 / settings.mid_hz, self._mid_tick),
            _Sampler("telemetry-slow", 1.0 / settings.slow_hz, self._slow_tick),
        ]
        self._mock = bool(getattr(settings, "mock", False))
        self._bus_reads = ("state", "temps")
        self._bus_read_index = 0
        # Start the staleness window now, so a hand already moving at startup
        # isn't read immediately on a "never read" technicality.
        self._last_bus_read = time.monotonic()
        # Negative infinity so the first slow tick publishes straight away:
        # the panel should not sit empty for a whole interval after connect.
        self._last_motor_telemetry = float("-inf")
        self._last_bench_read = float("-inf")
        self._last_bench_temp = float("-inf")
        self._last_motor_temp = float("-inf")
        self._motor_health: dict[str, dict] = {"temps": {}, "currents": {}}
        self._sensor_health = SensorHealthMonitor()
        # Joints whose encoder is currently distrusted (joint -> "verdict:
        # reason"). Written on the slow tick, read on the fast tick — always
        # replaced wholesale, never mutated in place.
        self._enc_suppressed: dict[str, str] = {}
        self._enc_healthy_streak: dict[str, int] = {}
        # Per-motor fault accounting (bus errors + command adherence),
        # counters scoped to the current session.
        self._bus_errors = BusErrorMonitor()
        self._tracking = TrackingMonitor()
        self._faults_session_key: int | None = None
        # Latched Hardware Error Status per motor, swept rarely: a latched
        # motor answers the bus and acks torque enable but never energizes,
        # so nothing else in the telemetry notices it has stopped moving.
        self._hw_errors: dict[int, list[str]] = {}
        # Classified form of the same, keyed by motor id.
        self._hw_error_info: dict[int, dict] = {}
        self._hw_errors_warned: set[int] = set()
        # Which motors answered the last error sweep. None until the first
        # one: "we have not asked" is not the same as "nothing answered".
        self._motor_answering: "dict[int, bool] | None" = None
        # Core's per-motor fault records, refreshed each fault poll.
        self._fault_records: dict = {}
        self._last_fault_poll = 0.0
        # Per-motor shutdown threshold from the motors themselves; None until
        # read, {} when the family cannot report it.
        self._shutdown_temps: "dict[int, float] | None" = None
        # Per-motor stop mask: which latched bits de-energize that motor.
        # None until read, {} when the family cannot report it.
        self._stop_masks: "dict[int, int] | None" = None
        # Consecutive failed or stale motor reads, for reporting a bus that
        # has gone quiet rather than silently withholding telemetry.
        self._stale_reads = 0
        # Consecutive fault-poll exceptions. Reported, not swallowed: a crash
        # here means nothing is recovering motors.
        self._fault_poll_failures = 0
        self._last_hw_error_sweep = 0.0
        self._was_driven = False

    def start(self) -> None:
        self._bus_errors.attach()
        for sampler in self._samplers:
            sampler.start()

    def stop(self) -> None:
        self._bus_errors.detach()
        for sampler in self._samplers:
            sampler.stop()

    # ----- ticks ---------------------------------------------------------------

    def _fast_tick(self) -> None:
        session = self._service.session
        if session is None:
            return

        if session.caps.encoders:
            measured = _clean_angles(session.measured_joints())
            suppressed = self._enc_suppressed
            if measured and suppressed:
                # Distrusted sensors fall back: their joints leave the
                # measured stream entirely, so every consumer (3D model,
                # sparklines) rides the motor estimate instead
                # of the noise. The payload names them so clients drop any
                # stale value they already hold.
                measured = {j: v for j, v in measured.items()
                            if j not in suppressed}
            if measured or suppressed:
                payload: dict = {"angles": measured or {}}
                if suppressed:
                    payload["suppressed"] = sorted(suppressed)
                self._hub.publish(T.JOINTS_MEASURED, payload)
            self._sensor_health.feed(_call(session, "encoder_reading"))

        if getattr(self._service.settings, "bare", False) and session.caps.motors:
            self._bench_tick(session)

        if session.caps.tactile:
            reading = session.tactile_data()
            if reading is not None:
                forces = getattr(reading.forces, "forces", None)
                if forces:
                    self._hub.publish(T.TACTILE_FORCES, {"forces": forces})
                taxels = getattr(reading.taxels, "taxels", None)
                if taxels:
                    self._hub.publish(T.TACTILE_TAXELS, {"taxels": taxels})

    def _bench_tick(self, session) -> None:
        """Position and current for bare motors, fast enough to watch a stall.

        Temperature rides along at its own slower rate. The loopless hand's
        ordinary telemetry is held to one read every ten seconds, which on a
        bench reads as a temperature that only moves when something is
        clicked.
        """
        now = time.monotonic()
        if now - self._last_bench_read < 1.0 / BENCH_TELEMETRY_HZ:
            return
        self._last_bench_read = now
        hand = getattr(session, "hand", None)
        if hand is None:
            return
        try:
            positions = hand.get_motor_pos(as_dict=True)
            currents = hand.get_motor_current(as_dict=True)
            if not getattr(hand, "last_read_ok", True):
                logger.debug("bench telemetry read stale; skipping this tick")
                self._note_read_failure("bench read returned a stale cache")
                return
        except Exception as error:
            logger.debug("bench telemetry read failed", exc_info=True)
            self._note_read_failure(f"bench read raised {type(error).__name__}")
            return
        self._note_read_ok()
        if now - self._last_bench_temp >= 1.0 / BENCH_TEMP_HZ:
            try:
                self._motor_health["temps"] = {
                    int(k): round(float(v), 1)
                    for k, v in hand.get_motor_temp(as_dict=True).items()}
                self._last_bench_temp = now
            except Exception:
                logger.debug("bench temperature read failed", exc_info=True)
        self._motor_health["positions"] = {
            int(k): round(float(v), 4) for k, v in positions.items()}
        self._motor_health["currents"] = {
            int(k): round(float(v), 1) for k, v in currents.items()}
        self._hub.publish(T.MOTORS_TELEMETRY,
                          self._motor_health_payload(session))

    def _mid_tick(self) -> None:
        session = self._service.session
        if session is None:
            self._tracking.idle()
            return

        # The estimate costs a bus round trip, so with a loop running it rides
        # the slow tick instead. Without one it is gated on the pose source:
        # in "auto" that means reading the motors while they are limp and
        # stopping once torque is on, so streamed commands are not competing
        # with reads for a half-duplex bus.
        estimate = None
        if (session.caps.motors and not session.caps.feedback_loop
                and self._estimate_is_wanted()):
            estimate = self._publish_estimate(session)

        if session.caps.feedback_loop:
            trim = _clean_angles(session.loop_correction())
            if trim is not None:
                self._hub.publish(T.JOINTS_CORRECTION, {"trim": trim})

        if session.caps.motors and (session.caps.encoders or estimate is not None):
            self._feed_tracking(session, estimate)

    def _slow_tick(self) -> None:
        session = self._service.session
        # Faults publish with or without a session: bus errors during a failed
        # connect are exactly what the panel needs to show. Same for the USB
        # picture: "no board" versus "board but silent motors" matters most
        # while there is nothing to connect to.
        self._publish_motor_faults(session)
        self._publish_usb_presence(session)
        if session is None:
            return

        if session.caps.motors:
            self._sweep_hardware_errors(session)
            self._drive_fault_policy(session)
            if not session.caps.feedback_loop:
                if self._motor_telemetry_is_due():
                    now = time.monotonic()
                    self._last_motor_telemetry = now
                    temps_due = now - self._last_motor_temp >= 1.0 / MOTOR_TEMP_HZ
                    if temps_due:
                        self._last_motor_temp = now
                    self._publish_motor_health(session, temps=temps_due)
            elif not self._hand_is_driven():
                self._bus_read_tick(session)
            elif self._telemetry_is_stale():
                # The one read motion may not defer: an overheating motor.
                self._last_bus_read = time.monotonic()
                self._publish_motor_health(session, currents=False)

        if (session.caps.motors and not session.caps.feedback_loop
                and not self._estimate_is_wanted()):
            # The model follows targets, so the mid tick is not polling the
            # estimate; adherence tracking still needs it, once a second.
            self._feed_tracking(session, self._estimate_for_tracking(session))

        self._hub.publish(T.STATS, self._service.stats())
        health = self._sensor_health.payload(session)
        self._update_encoder_suppression(health)
        self._hub.publish(T.SENSORS_HEALTH, health)

    def _update_encoder_suppression(self, health: dict) -> None:
        """Distrust noisy encoders (fast to condemn, slow to forgive).

        Runs each health window (~1 s): an unhealthy verdict suppresses the
        joint's measured stream immediately; only ``ENCODER_RESTORE_WINDOWS``
        consecutive clean windows restore it. The health payload is annotated
        with the suppression set so the UI can log and explain it.
        """
        encoders = health.get("encoders")
        if not encoders:
            if self._enc_suppressed:
                logger.info("encoder stream gone — clearing %d suppressed "
                            "joint(s)", len(self._enc_suppressed))
            self._enc_suppressed = {}
            self._enc_healthy_streak = {}
            return
        suppressed = dict(self._enc_suppressed)
        for joint, info in (encoders.get("joints") or {}).items():
            verdict = info.get("verdict")
            if verdict == "no frames":
                # The whole stream is down, not this joint; suppressing every
                # joint would then hold them all through five clean windows.
                continue
            if verdict != "live":
                detail = f"{verdict}: {info.get('reason')}"
                if joint not in suppressed:
                    logger.warning(
                        "joint %s encoder unhealthy (%s) — dropping it from "
                        "the measured stream; the 3D model and joint streams "
                        "fall back to the motor estimate until it reads "
                        "clean for %ds", joint, detail,
                        ENCODER_RESTORE_WINDOWS)
                suppressed[joint] = detail
                self._enc_healthy_streak.pop(joint, None)
            elif joint in suppressed:
                streak = self._enc_healthy_streak.get(joint, 0) + 1
                if streak >= ENCODER_RESTORE_WINDOWS:
                    del suppressed[joint]
                    self._enc_healthy_streak.pop(joint, None)
                    logger.info("joint %s encoder healthy for %d windows — "
                                "measured stream restored", joint, streak)
                else:
                    self._enc_healthy_streak[joint] = streak
        self._enc_suppressed = suppressed
        encoders["suppressed"] = dict(suppressed)
        encoders["restore_after_s"] = ENCODER_RESTORE_WINDOWS

    # ----- motor-bus reads -----------------------------------------------------
    #
    # A group read holds the bus for a round trip per motor, so one landing
    # mid-motion freezes the hand for more than a loop cycle.

    def _hand_is_driven(self) -> bool:
        """True while something is actively commanding motion."""
        service = getattr(self, "_service", None)
        if service is None:
            return False
        try:
            if service.worker.stats().get("ramping"):
                return True
        except Exception:
            pass
        manager = getattr(service, "operation_manager", None)
        try:
            return bool(manager and manager.active())
        except Exception:
            return False

    def _estimate_is_wanted(self) -> bool:
        """True while the model is following the motor estimate.

        Command-adherence tracking needs the estimate too, so it goes quiet on
        a motor-only hand whenever the estimate does; pinning the pose source
        to "estimate" is how an operator gets it back during motion.
        """
        try:
            return self._service.effective_pose_source() == "estimate"
        except Exception:
            return True

    def _estimate_for_tracking(self, session) -> dict | None:
        """One motor read for adherence tracking while the hand is torqued;
        nothing while it is limp, when deviation is expected."""
        try:
            if not self._service.supervisor.status().torque_enabled:
                return None
            estimate, _currents = session.motor_snapshot()
        except Exception:
            return None
        return _clean_angles(estimate)

    def _motor_telemetry_is_due(self) -> bool:
        """True once the loopless hand's telemetry has aged out its rate limit."""
        return ((time.monotonic() - self._last_motor_telemetry)
                >= MOTOR_TELEMETRY_MIN_INTERVAL_S)

    def _telemetry_is_stale(self) -> bool:
        """True once telemetry is old enough to be worth one hitch, so a long
        replay or teleop session cannot hide an overheating motor."""
        return (time.monotonic() - self._last_bus_read) > MAX_TELEMETRY_STALENESS_S

    def _bus_read_tick(self, session) -> None:
        """One read per tick: position and current share a register block,
        temperature needs its own."""
        which = self._bus_reads[self._bus_read_index % len(self._bus_reads)]
        self._bus_read_index += 1
        self._last_bus_read = time.monotonic()
        if which == "state":
            self._publish_motor_state(session)
        else:
            self._publish_motor_health(session, currents=False)

    def _motor_health_payload(self, session) -> dict:
        """temps/currents plus the family's rated max operating temperature
        (same source as scripts/stress_test.py's monitor)."""
        payload = dict(self._motor_health)
        client = getattr(getattr(session, "hand", None), "motor_client", None)
        max_temp = getattr(client, "max_operating_temp_c", None)
        if max_temp is not None:
            payload["max_temp_c"] = float(max_temp)
        # The rated figure above is a datasheet number; what actually turns a
        # motor off is its own Temperature Limit register, which hands do not
        # all ship alike. EEPROM, so read once per session.
        # The bench path builds this service without __init__, so read
        # through getattr rather than assuming the attribute exists.
        if getattr(self, "_shutdown_temps", None) is None and client is not None:
            read = getattr(client, "read_temperature_limits", None)
            try:
                self._shutdown_temps = {} if read is None else {
                    int(mid): value for mid, value in (read() or {}).items()
                    if value is not None}
            except Exception:
                logger.debug("temperature limits unreadable", exc_info=True)
                self._shutdown_temps = {}
        if getattr(self, "_shutdown_temps", None):
            payload["shutdown_temps"] = dict(self._shutdown_temps)
        return payload

    def _publish_motor_state(self, session) -> None:
        """Joint estimate and currents, from one read."""
        try:
            estimate, raw = session.motor_state_snapshot()
        except Exception:
            logger.debug("motor state read failed", exc_info=True)
            return
        angles = _clean_angles(estimate)
        if angles:
            self._hub.publish(T.JOINTS_ESTIMATE, {"angles": angles})
        if raw:
            self._publish_raw_motor_state(raw)
            self._motor_health["currents"] = {
                int(k): round(float(v), 1) for k, v in raw["currents"].items()}
            self._hub.publish(T.MOTORS_TELEMETRY,
                              self._motor_health_payload(session))

    def _publish_raw_motor_state(self, raw: dict) -> None:
        self._hub.publish(T.MOTORS_STATE, {
            "positions": {int(k): round(float(v), 2)
                          for k, v in raw["positions"].items()},
            "velocities": {int(k): round(float(v), 1)
                           for k, v in raw["velocities"].items()},
            "currents": {int(k): round(float(v), 1)
                         for k, v in raw["currents"].items()},
        })

    def _publish_estimate(self, session) -> dict | None:
        """The estimate and the raw motor state ride the same read: an
        uncalibrated hand has no estimate, but its motors still have
        positions, and the bench page is built on those."""
        try:
            estimate, raw = session.motor_state_snapshot()
        except Exception:
            logger.debug("motor state read failed", exc_info=True)
            return None
        if raw:
            self._publish_raw_motor_state(raw)
        estimate = _clean_angles(estimate)
        if estimate:
            self._hub.publish(T.JOINTS_ESTIMATE, {"angles": estimate})
        return estimate

    # ----- motor faults --------------------------------------------------------

    def _feed_tracking(self, session, estimate: dict | None) -> None:
        """Command-adherence sample: last written targets vs sampled pose.

        Gated off (state cleared, totals kept) whenever nothing is actually
        commanding the joints — torque disabled, direct motor mode (replay
        writes motor space, so joint targets are stale), or no data.
        """
        torque_on = False
        try:
            torque_on = bool(self._service.supervisor.status().torque_enabled)
        except Exception:
            pass
        direct = bool(getattr(self._service, "_direct_motor_mode", False))
        targets: dict = {}
        try:
            targets = self._service.worker.applied_targets()
        except Exception:
            pass
        actual: dict | None
        if session.caps.encoders:
            actual = _clean_angles(session.measured_joints())
            if actual and self._enc_suppressed:
                # A distrusted encoder reads garbage — comparing against it
                # would flag a healthy motor as not following.
                actual = {j: v for j, v in actual.items()
                          if j not in self._enc_suppressed}
        else:
            actual = estimate
        if torque_on and not direct and targets and actual:
            self._tracking.update(targets, actual)
        else:
            self._tracking.idle()

    def forget_hw_error(self, motor_id: int) -> None:
        """Drop a motor's cached latch after a reboot cleared it, so the
        dashboard updates on the reply instead of waiting out the sweep. A
        fault that is still there comes straight back on the next sweep."""
        mid = int(motor_id)
        self._hw_errors.pop(mid, None)
        self._hw_error_info.pop(mid, None)
        self._hw_errors_warned.discard(mid)

    def _sweep_hardware_errors(self, session) -> None:
        """Refresh the latched-error table, warning once per newly latched motor."""
        hand = getattr(session, "hand", None)
        client = getattr(hand, "motor_client", None)
        # Free: the reads that already happened carried each motor's error
        # byte. A motor that faulted since the last sweep is confirmed on the
        # next tick rather than waiting out the interval.
        alerted = self._drain_alerts(client)
        now = time.monotonic()
        # Only a motor we have no latch recorded for earns that shortcut. A
        # latch persists until the motor is rebooted and re-alerts on every
        # status packet meanwhile, so honouring every alert would put a bus
        # read on every tick for as long as the fault lasts — including
        # mid-motion, where the sweep is not gated and the bus can least
        # spare one. Re-reading tells us nothing: the flags cannot change.
        news = any(int(mid) not in self._hw_errors for mid in alerted)
        driven = self._hand_is_driven()
        # An operation that held the bus may have rebooted a motor; re-read
        # as soon as it lets go rather than showing its latch for another
        # interval.
        released = self._was_driven and not driven
        self._was_driven = driven
        if not news and not released and (
            driven or now - self._last_hw_error_sweep < HW_ERROR_SWEEP_S
        ):
            return
        self._last_hw_error_sweep = now
        raw = self._read_hardware_errors(client, hand)
        if raw is None:
            return
        # A motor that did not answer reads None. This is the only per-motor
        # liveness signal on the bus: a bulk position read returns a full
        # array and leaves a silent motor's stale value in place.
        self._motor_answering = {
            int(mid): raw.get(int(mid)) is not None
            for mid in hand.config.motor_ids
        }
        motor_to_joint = hand.config.motor_to_joint_dict
        found: dict[int, list[str]] = {}
        classified: dict[int, dict] = {}
        for mid in hand.config.motor_ids:
            try:
                flags = client.decode_hardware_error(raw[int(mid)])
            except Exception:
                continue
            if not flags:
                self._hw_errors_warned.discard(int(mid))
                continue
            # Whether this motor de-energized itself comes from its own stop
            # mask. Asserting it instead was wrong for every condition a
            # given hand does not unload on, which is three of the six.
            mask = self._sweep_stop_masks(client).get(int(mid))
            stopped = None
            if mask is not None:
                try:
                    halted, _ = client.split_faults(raw[int(mid)], mask)
                    stopped = bool(halted)
                except Exception:
                    stopped = None
            info = classify_hw_error(
                flags, motor=mid, joint=motor_to_joint.get(mid),
                temperature_c=(self._motor_health.get("temps") or {}).get(int(mid)),
                can_reboot=hasattr(client, "reboot_motor"),
                stopped=stopped)
            found[int(mid)] = flags
            classified[int(mid)] = info
            if int(mid) in self._hw_errors_warned:
                continue
            self._hw_errors_warned.add(int(mid))
            # Advice that matches the fault: a power latch at 32 °C must not
            # be met with "let it cool".
            message = (
                f"{info['headline']}: {info['disabled_note']} "
                f"{info['advice']}"
            )
            logger.warning(message)
            # orca_ui installs no log handler that prints, and a motor that
            # has stopped moving has to reach the operator, not just the
            # stream — same yellow the core's warnings use.
            print(f"\033[93mWarning: {message}\033[0m")
        self._hw_errors = found
        self._hw_error_info = classified

    def _note_read_failure(self, reason: str) -> None:
        """Count a failed or stale motor read, and report a persistent one.

        A single stale read is ordinary and silent. A run of them means the
        bus has stopped answering, which otherwise leaves no trace at all:
        the reads are skipped rather than published, so an overnight loss
        looks like a hand that stopped moving for no reason.
        """
        self._stale_reads = getattr(self, "_stale_reads", 0) + 1
        if self._stale_reads != STALE_READ_WARN_AFTER:
            return
        message = (f"motor reads have failed {self._stale_reads} times in a "
                   f"row ({reason}); the bus has stopped answering. Telemetry "
                   "is being withheld rather than shown stale.")
        logger.warning(message)
        print(f"\033[93mWarning: {message}\033[0m")

    def _note_read_ok(self) -> None:
        """Clear the stale-read run, reporting a recovery that was announced."""
        if getattr(self, "_stale_reads", 0) >= STALE_READ_WARN_AFTER:
            logger.warning("motor reads are answering again")
        self._stale_reads = 0

    def _drive_fault_policy(self, session) -> None:
        """Let orca_core act on what the motors are reporting.

        The console is a subscriber here, not the decision-maker: core owns
        what a fault means and performs the recovery, and this only chooses
        the moment and reports the outcome. Skipped while the hand is being
        driven - a reboot takes the bus for the best part of a second, and
        mid-motion is the worst time to lose it.
        """
        hand = getattr(session, "hand", None)
        poll = getattr(hand, "poll_faults", None)
        if poll is None:
            return
        # Deferred while the hand is driven, but not indefinitely: a motor
        # overheats under exactly the sustained load that keeps the hand
        # driven, so a long replay or teleop session must not be able to hide
        # it. Same trade the health read already makes. A motor that faulted
        # has stopped itself, so recovering it mid-run costs bus time, not
        # motion.
        if self._hand_is_driven() and not self._telemetry_is_stale():
            return
        now = time.monotonic()
        # A cooling motor re-energizes itself about a second after dropping
        # below its limit, so re-asserting the hold every sweep interval
        # leaves it running most of the time and it never cools. Poll fast
        # while anything is being held off, and pay the bus for it.
        cooling = any(getattr(record, "cooling", False)
                      for record in (getattr(self, "_fault_records", None)
                                     or {}).values())
        interval = FAULT_HOLD_POLL_S if cooling else HW_ERROR_SWEEP_S
        if now - self._last_fault_poll < interval:
            return
        self._last_fault_poll = now
        config = None
        get_config = getattr(self._service, "fault_policy_config", None)
        if get_config is not None:
            config = get_config()
        try:
            actions = poll(config) if config is not None else poll()
        except Exception:
            # Not debug: this is the code that recovers motors, and a crash
            # in it means nothing is being recovered. Swallowing it silently
            # makes a hand that stops look like a mystery rather than a bug.
            self._fault_poll_failures = getattr(
                self, "_fault_poll_failures", 0) + 1
            if self._fault_poll_failures in (1, 10, 100):
                logger.warning(
                    "fault handling raised (%d time(s)); motors are not being "
                    "recovered while this persists",
                    self._fault_poll_failures, exc_info=True)
            return
        self._fault_poll_failures = 0
        for action in actions:
            # A reboot cleared that motor's latch, so drop the cached cause
            # rather than leaving it on the panel until the next sweep - which
            # is deferred while the hand is driven, so the fault would sit
            # there beside a motor that is working again. A fault still
            # present comes straight back on the next sweep.
            if action.kind == "reboot":
                self.forget_hw_error(action.motor_id)
            if action.prominent:
                message = f"motor {action.motor_id} {action.reason}"
                logger.warning(message)
                # orca_ui installs no printing handler, and a motor being
                # recovered or abandoned has to reach the operator.
                print(f"\033[93mWarning: {message}\033[0m")
        self._fault_records = getattr(hand, "fault_records", {}) or {}

    def _sweep_stop_masks(self, client) -> dict:
        """Each motor's stop mask, read once per session.

        EEPROM on both families, so it does not change under us, and it is
        the only honest answer to "did this fault stop the motor".
        """
        if getattr(self, "_stop_masks", None) is None:
            read = getattr(client, "read_stop_mask", None)
            try:
                self._stop_masks = {} if read is None else {
                    int(mid): value for mid, value in (read() or {}).items()}
            except Exception:
                logger.warning("stop masks unreadable; whether a fault stops "
                               "a motor cannot be reported", exc_info=True)
                self._stop_masks = {}
        return self._stop_masks

    @staticmethod
    def _drain_alerts(client) -> dict:
        """Motors whose status packets carried the Alert bit since last asked.

        A hint about when to sweep, not a diagnosis: the sweep reads the error
        register itself, and rebooting is the operator's call.
        """
        take = getattr(client, "take_hardware_alerts", None)
        if take is None:
            return {}
        try:
            return take() or {}
        except Exception:
            # Not debug: this is how a fault is noticed between sweeps. If it
            # fails, faults go unnoticed while the hand is being driven and
            # nothing says so.
            logger.warning("hardware-alert drain failed; faults raised between "
                           "sweeps will be missed", exc_info=True)
            return {}

    @staticmethod
    def _read_hardware_errors(client, hand) -> dict | None:
        """Every motor's latched error in one transaction where the family
        supports it, falling back to one read each. ``None`` if unreadable."""
        read_all = getattr(client, "read_hardware_errors", None)
        read_one = getattr(client, "read_hardware_error", None)
        try:
            if read_all is not None:
                return read_all(hand.config.motor_ids)
            if read_one is not None:
                return {int(mid): read_one(mid) for mid in hand.config.motor_ids}
        except Exception:
            logger.warning("hardware-error sweep failed; no motor's latch "
                           "state is known this tick", exc_info=True)
        return None

    def _publish_motor_faults(self, session) -> None:
        if session is not None:
            key = id(session)
            if key != self._faults_session_key:
                # New session: last connect's counters would misattribute old
                # faults to fresh hardware.
                self._faults_session_key = key
                self._bus_errors.reset()
                self._tracking.reset()
                self._hw_errors = {}
                self._hw_error_info = {}
                self._hw_errors_warned = set()
                self._motor_answering = None
                self._fault_records = {}
                self._shutdown_temps = None
                self._stop_masks = None
        bus = self._bus_errors.snapshot()
        tracking = self._tracking.snapshot()
        config = getattr(getattr(self._service, "supervisor", None),
                         "config", None)
        motor_ids = [int(m) for m in (getattr(config, "motor_ids", None) or [])]
        motor_to_joint = {
            int(k): str(v)
            for k, v in (getattr(config, "motor_to_joint_dict", None)
                         or {}).items()}
        motors = {}
        for mid in sorted(set(motor_ids) | set(bus["motors"])):
            entry = bus["motors"].get(mid) or {
                "errors": 0, "overloads": 0,
                "last_error": None, "last_error_age_s": None,
            }
            joint = motor_to_joint.get(mid)
            entry["joint"] = joint
            entry["tracking"] = tracking.get(joint) if joint else None
            entry["hw_error_flags"] = self._hw_errors.get(mid) or []
            # True/False once swept, None while never asked.
            entry["answering"] = (self._motor_answering or {}).get(mid)
            # Classified: which kind of latch, and what to do about it. The
            # dashboard needs this to tell a power latch from a hot motor.
            entry["hw_error"] = self._hw_error_info.get(mid)
            # What core's fault policy has done about this motor so far.
            record = self._fault_records.get(mid)
            entry["recovery"] = None if record is None else {
                "load_reboots": record.reboots,
                "thermal_recoveries": record.thermal_recoveries,
                "cooling": record.cooling,
                "given_up": record.given_up,
                "thermal_given_up": record.thermal_given_up,
                "faults": len(record.events),
            }
            motors[mid] = entry
        self._hub.publish(T.MOTORS_FAULTS,
                          {"motors": motors, "bus": bus["bus"]})

    def _publish_usb_presence(self, session) -> None:
        """Known USB serial devices by vendor id — enumeration only, no port
        is opened, so this is safe beside a live session and other tools."""
        try:
            devices = self._usb_devices()
        except Exception:
            logger.debug("usb enumeration failed", exc_info=True)
            return
        motor_port = None
        if session is not None:
            motor_port = (getattr(session, "ports", None) or {}).get("motor")
        self._hub.publish(T.USB_PRESENCE, {
            "present": bool(devices),
            "devices": devices,
            "motor_port": motor_port,
        })

    def _usb_devices(self) -> list[dict]:
        if self._mock:
            return [{"device": "mock", "description": "simulated motor bus",
                     "kind": "mock"}]
        import serial.tools.list_ports
        from orca_core.constants import KNOWN_VIDS

        labels: dict[int, str] = {}
        for kind, vids in KNOWN_VIDS.items():
            for vid in (vids if isinstance(vids, (list, tuple)) else [vids]):
                labels.setdefault(int(vid), str(kind))
        out = []
        for port in serial.tools.list_ports.comports():
            kind = labels.get(port.vid) if port.vid is not None else None
            if kind is None:
                continue
            out.append({"device": port.device,
                        "description": port.description or "",
                        "kind": kind})
        out.sort(key=lambda d: d["device"])
        return out

    def _publish_motor_health(self, session, temps: bool = True,
                              currents: bool = True) -> None:
        """Publish temps/currents, keeping the half this tick didn't read so the
        payload always carries a complete table."""
        try:
            if temps:
                self._motor_health["temps"] = {
                    int(k): round(float(v), 1)
                    for k, v in session.hand.get_motor_temp(as_dict=True).items()}
            if currents:
                reading = session.hand.get_motor_current(as_dict=True)
                # A failed bus read returns the client's stale cache, so
                # publishing it would present a frozen value as a live one.
                if not getattr(session.hand, "last_read_ok", True):
                    logger.debug("motor current read stale; skipping this publish")
                    self._note_read_failure("current read returned a stale cache")
                    return
                self._note_read_ok()
                self._motor_health["currents"] = {
                    int(k): round(float(v), 1) for k, v in reading.items()}
        except Exception as error:
            logger.debug("motor telemetry read failed", exc_info=True)
            self._note_read_failure(f"current read raised {type(error).__name__}")
            return
        self._hub.publish(T.MOTORS_TELEMETRY,
                          self._motor_health_payload(session))

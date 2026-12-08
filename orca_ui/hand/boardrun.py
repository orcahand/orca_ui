"""The board's own run: a lift-and-lower program the OH board keeps going by
itself, with no computer attached (orca_firmware, FW 4 and later).

Everything here is the board's text protocol on its motor port. None of it
is bus traffic, which matters: the first byte of ordinary Dynamixel traffic
from USB ends a running program, so a console that finds one running has to
keep its motor client away and talk only through these.

    ORCA_INFO?      ->  ORCA:MOTOR;...;FW=4;RUN=ACTIVE;BID=...
    ORCA_RUN?       ->  ORCA:RUN;STATE=ACTIVE;ID=..;STARTS=..;UP=..;M=<id>,<state>,<cycles>,<faults>,<temp>,<fault>,<hw error>
    ORCA_RUN:SET;.. ->  ORCA:OK | ORCA:ERR;<what>
    ORCA_RUN:GO     ->  ORCA:OK
    ORCA_RUN:STOP   ->  the last ORCA:RUN line; nothing is stored afterwards
"""

from __future__ import annotations

import logging
import time

logger = logging.getLogger(__name__)

MIN_FW = 4
# Not a Dynamixel rate, so opening the port never retunes the motor bus.
PORT_BAUD = 921600
REPLY_TIMEOUT_S = 0.4
TICKS_PER_DEG = 4096 / 360
DEG_S_PER_PV = 0.229 * 6            # Profile Velocity unit, 0.229 rev/min
DEG_S2_PER_PA = 214.577 * 360 / 3600  # Profile Acceleration unit, 214.577 rev/min^2
MAX_TRAVEL_TICKS = 81920
RUNNING = ("grace", "active")

MOTOR_STATES = {
    "W": "waiting for the motor", "S": "settling", "A": "to the bottom",
    "B": "at the bottom", "L": "lifting", "T": "at the top", "D": "lowering",
    "R": "to the rest", "C": "cooling", "F": "waiting to retry", "X": "left out",
    "-": "idle",
}
FAULTS = {
    0: "", 1: "stuck", 2: "hardware error", 3: "not at its rest",
    4: "refused a setting", 5: "stopped answering", 6: "restarted",
}
SET_ERRORS = {
    "NOSTORE": "the board's flash is not laid out for a stored program",
    "FLASH": "the board could not write its flash",
    "M": "a motor's numbers are out of range",
    "PV": "the speed is out of range", "PA": "the acceleration is out of range",
    "HOLD": "the hold time is out of range", "TEMP": "the temperatures are out of range",
    "BAUD": "the board cannot run the bus at this baud rate",
}


class BoardRunError(RuntimeError):
    pass


def _exchange(port: str, line: str, marker: str, timeout: float = REPLY_TIMEOUT_S) -> str | None:
    """Send one text line; the reply line that starts with ``marker``, or None."""
    import serial

    try:
        with serial.Serial(port, baudrate=PORT_BAUD, timeout=0.05, exclusive=True) as link:
            link.reset_input_buffer()
            link.write(line.encode("ascii") + b"\n")
            link.flush()
            deadline = time.monotonic() + timeout
            buf = bytearray()
            while time.monotonic() < deadline:
                buf.extend(link.read(512))
                start = buf.find(marker.encode("ascii"))
                end = buf.find(b"\n", start) if start >= 0 else -1
                if end >= 0:
                    return buf[start:end].decode("ascii", "replace").strip()
    except (OSError, serial.SerialException) as exc:
        logger.debug("board text command on %s failed: %s", port, exc)
    return None


def _fields(line: str) -> tuple[dict, list[str]]:
    single, motors = {}, []
    for token in line.split(";")[1:]:
        key, sep, value = token.partition("=")
        if not sep:
            continue
        if key == "M":
            motors.append(value)
        else:
            single[key] = value
    return single, motors


def _int(value, default=0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def parse_status(line: str) -> dict | None:
    """One ``ORCA:RUN;...`` line as the console reports it."""
    if not line or not line.startswith("ORCA:RUN"):
        return None
    single, raw = _fields(line)
    motors = []
    for item in raw:
        part = item.split(",")
        if len(part) != 7:
            continue
        temp = _int(part[4], -1)
        motors.append({
            "id": _int(part[0]),
            "state": MOTOR_STATES.get(part[1], part[1]),
            "out": part[1] == "X",
            "cycles": _int(part[2]),
            "faults": _int(part[3]),
            "temp_c": temp if temp >= 0 else None,
            "last_fault": FAULTS.get(_int(part[5]), ""),
            "hw_error": _int(part[6]),
        })
    return {
        "state": single.get("STATE", "NONE").lower(),
        "yielded": single.get("WHY") == "HOST",
        "run_id": _int(single.get("ID")),
        "starts": _int(single.get("STARTS")),
        "up_s": _int(single.get("UP")),
        "motors": motors,
    }


def survey(ports: list[str]) -> dict | None:
    """What the first board on ``ports`` says about running alone, a board
    with a program stored taking precedence. None when no board answered.

    Safe on every firmware and in every state: ``ORCA_INFO?`` is answered by
    the board itself, and ``ORCA_RUN?`` is only sent where it is understood.
    """
    found = None
    for port in ports:
        info = _exchange(port, "ORCA_INFO?", "ORCA:")
        if info is None or not info.startswith(("ORCA:MOTOR", "ORCA:SENSOR")):
            continue
        single, _ = _fields(info)
        fw = _int(single.get("FW"))
        board = {"port": port, "fw": fw, "capable": fw >= MIN_FW, "state": "none",
                 "yielded": False, "run_id": 0, "starts": 0, "up_s": 0, "motors": []}
        if "RUN" in single:
            board["state"] = single["RUN"].lower()
            status = parse_status(_exchange(port, "ORCA_RUN?", "ORCA:RUN") or "")
            if status is not None:
                board.update(status)
        if board["state"] != "none":
            return board
        found = found or board
    return found


def program_line(*, run_id: int, baud: int, speed_deg_s: float, accel_deg_s2: float,
                 hold_s: float, pause_c: float, resume_c: float, motors: list[dict]) -> str:
    """The ``ORCA_RUN:SET`` line. Each motor: id, rise and stroke in ticks
    (signed along the lift), rest_angle in ticks within a turn, goal_current."""
    head = (f"ORCA_RUN:SET;ID={run_id};BAUD={int(baud)}"
            f";PV={max(1, round(speed_deg_s / DEG_S_PER_PV))}"
            f";PA={max(1, round(accel_deg_s2 / DEG_S2_PER_PA))}"
            f";HOLD={round(hold_s * 1000)};TP={round(pause_c)};TR={round(resume_c)}")
    return head + "".join(
        f";M={m['id']},{m['rise']},{m['stroke']},{m['rest_angle']},{m['goal_current']}"
        for m in motors)


def start(port: str, line: str) -> dict:
    """Store a program and start it. Returns the board's status after it."""
    reply = None
    for _ in range(2):
        reply = _exchange(port, line, "ORCA:", timeout=1.5)
        if reply is not None:
            break
    if reply != "ORCA:OK":
        what = (reply or "").partition(";")[2]
        raise BoardRunError(
            "the board did not take the program: "
            + (SET_ERRORS.get(what, what) if reply else "no answer"))
    if _exchange(port, "ORCA_RUN:GO", "ORCA:", timeout=1.5) != "ORCA:OK":
        raise BoardRunError("the board stored the program but did not start it")
    status = parse_status(_exchange(port, "ORCA_RUN?", "ORCA:RUN") or "")
    if status is None or status["state"] != "active":
        raise BoardRunError("the board did not report the program running")
    return status


def stop(port: str) -> dict:
    """End the program and erase it. Returns its last status."""
    status = parse_status(_exchange(port, "ORCA_RUN:STOP", "ORCA:RUN", timeout=1.5) or "")
    if status is None:
        raise BoardRunError("the board did not answer — is it still plugged in?")
    return status

"""The rig's hand run as a child process of the console.

``python -m hand_study.run_hand --hand-id <id>`` (orca_core's visual calibration experiment) measures
the hand on the camera rig: about an hour of poses, each photographed by both cameras at every plate
stop, then the joint ranges fit and the accuracy check. With ``--check <run>`` it is the ~5 min
camera check of that measurement instead (a few poses, the ranges in force). It drives the hand and the plate through this
console's own REST API, so the console only starts it, follows its files and kills it. Its process
group (the runner, the plan builder, the solve workers) dies together: on Stop, on E-STOP and when
the console shuts down. Hand and plate torque goes off whenever a run ends. A console that died
without ending its run: the run sees it gone and ends itself (run_hand.watch_console), and the next
console kills a group still recorded in ``active.json`` (``reap_leftover``).
"""

from __future__ import annotations

import json
import logging
import os
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Callable

from orca_core import hand_store

logger = logging.getLogger(__name__)

LOG_TAIL_BYTES = 4000
ACTIVE_FILE = "active.json"     # the running run's process group, beside the logs
CONSOLE_ENV = "ORCA_UI_PID"     # hand_study.paths.CONSOLE_ENV: the run ends itself when this pid is gone
RIG_ENV = "ORCA_RIG_ID"         # hand_study.paths.RIG_ENV: the rig the console has connected


class HandRun:
    def __init__(self, experiment: Path, ui_url: str, log_dir: Callable[[], Path],
                 safe_off: Callable[[], None], on_end: Callable[[dict], None] | None = None):
        """`safe_off`: hand and plate torque off (never raises); `on_end(state)`: after a run ended on its own."""
        self.experiment = experiment
        self.ui_url = ui_url
        self.log_dir = log_dir
        self.safe_off = safe_off
        self.on_end = on_end
        self._lock = threading.Lock()
        self._proc: subprocess.Popen | None = None
        self._starting = False
        self._stops = 0                            # Stop / E-STOP calls: one between a start's checks and its spawn cancels it
        self._info: dict = {}
        self._measurement: dict | None = None      # beside a check: the hand's measurement before it, as it ended
        self._settled = threading.Event()          # the last run ended and what follows its end (on_end) is done
        self._settled.set()

    def alive(self) -> bool:
        """A run is running, or being started (so a check made meanwhile already sees it). `_starting`
        is read first: a start sets the process before it clears `_starting`, so one of the two is seen."""
        if self._starting:
            return True
        proc = self._proc
        return proc is not None and proc.poll() is None

    def stops(self) -> int:
        """How many times Stop or E-STOP was asked: a start passes the count it saw before its checks."""
        return self._stops

    def settled(self, timeout: float | None = None) -> bool:
        """Wait until the last run ended and its on_end (the hand's reconnect) ran; True when it has."""
        return self._settled.wait(timeout)

    def start(self, hand_id: str, dry: bool = False, limit: int | None = None, rig_id: str | None = None,
              guard: Callable[[], None] | None = None, command: list[str] | None = None,
              stops: int | None = None, check_of: str | None = None) -> dict:
        """Start a run for `hand_id` on the rig `rig_id`: a measurement, or with `check_of` (a
        measurement's run folder) the camera check of it. `guard()` raises to refuse; it runs under the
        same lock as the start, while alive() already says True (`command`: another program, for tests).
        `stops`: stops() before the caller's checks; a Stop or E-STOP since cancels the start.
        RuntimeError if a run is running or the start was cancelled."""
        before = self.status() if check_of else None
        with self._lock:
            if self.alive():
                raise RuntimeError("a hand run is already running: stop it first")
            if stops is not None and stops != self._stops:
                raise RuntimeError("Stop or E-STOP came while the run was being started: it was not started")
            self._starting = True
            try:
                if guard is not None:
                    guard()
                kept = self._measurement if check_of else None
                if before and before.get("kind") == "measure" and before.get("hand") == hand_id:
                    kept = {k: v for k, v in before.items() if k != "measurement"}
                self._launch(hand_id, dry, limit, rig_id, command, check_of)
                self._measurement = kept if kept and kept.get("hand") == hand_id else None
            finally:
                self._starting = False
        proc = self._proc
        threading.Thread(target=self._wait, args=(proc,), name="hand-run", daemon=True).start()
        logger.warning("hand run started for %s (pid %s, log %s)", hand_id, proc.pid, self._info["log"])
        return self.status()

    def _launch(self, hand_id: str, dry: bool, limit: int | None, rig_id: str | None,
                command: list[str] | None, check_of: str | None = None) -> None:
        """The run's process in a new session (its own group), its record in ACTIVE_FILE."""
        folder = self.log_dir()
        folder.mkdir(parents=True, exist_ok=True)
        stamp = f"{hand_id}-{time.strftime('%Y%m%d-%H%M%S')}"
        log, k = folder / f"{stamp}.log", 1
        while log.exists():                        # two runs in one second each get their own log
            k += 1
            log = folder / f"{stamp}-{k}.log"
        cmd = command or [sys.executable, "-m", "hand_study.run_hand", "--hand-id", hand_id,
                          *(["--check", check_of] if check_of else []),
                          *(["--dry"] if dry else []), *(["--limit", str(limit)] if limit else [])]
        # As hand_study.run_hand.run_env gives every process of a run: this ORCA_HOME (absolute) and
        # the experiment on the path; the run adds its own folder and config for its children.
        env = {**os.environ, "ORCA_UI": self.ui_url, hand_store.ORCA_HOME_ENV: str(hand_store.orca_home()),
               CONSOLE_ENV: str(os.getpid()),
               "PYTHONPATH": os.pathsep.join(filter(None, [str(self.experiment), os.environ.get("PYTHONPATH")]))}
        env.pop(RIG_ENV, None)
        if rig_id:
            env[RIG_ENV] = rig_id
        started = time.time()
        with log.open("ab") as out:
            proc = subprocess.Popen(cmd, cwd=self.experiment, env=env, stdout=out, stderr=subprocess.STDOUT,
                                    stdin=subprocess.DEVNULL, start_new_session=True)
        self._proc = proc
        self._settled.clear()
        self._info = {"hand": hand_id, "dry": dry, "pid": proc.pid, "started": started, "log": str(log),
                      "kind": "check" if check_of else "measure", "check_of": check_of,
                      "run": None, "ended": None, "returncode": None, "stopped": None}
        try:
            (folder / ACTIVE_FILE).write_text(json.dumps({"pgid": proc.pid, "hand": hand_id, "log": str(log),
                                                          "console": os.getpid(), "command": cmd,
                                                          "started": started}))
        except OSError:
            logger.exception("hand run: could not record its process group")

    def _wait(self, proc: subprocess.Popen) -> None:
        try:
            self._ended(proc)
        finally:
            if self._proc is proc:
                self._settled.set()

    def _ended(self, proc: subprocess.Popen) -> None:
        proc.wait()
        with self._lock:
            if self._proc is not proc:
                return
            self._info.update(ended=time.time(), returncode=proc.returncode)
            stopped = self._info["stopped"]
            try:
                (self.log_dir() / ACTIVE_FILE).unlink(missing_ok=True)
            except OSError:
                pass
        logger.warning("hand run ended (exit %s%s)", proc.returncode, f", {stopped}" if stopped else "")
        if stopped:
            return                                 # stop() or E-STOP turns the torque off
        self.safe_off()
        if self.on_end is not None:
            try:
                self.on_end(self.status())
            except Exception:
                logger.exception("hand run: after the run")

    def stop(self, why: str = "stopped", release: bool = True) -> bool:
        """Kill the run's whole process group at once (True if one was running); `release`: hand and
        plate torque off after. Never raises: E-STOP calls it. A start not yet spawned is cancelled."""
        self._stops += 1
        with self._lock:
            proc = self._proc
            if proc is None or proc.poll() is not None:
                return False
            self._info["stopped"] = why
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        except Exception:
            logger.exception("hand run: kill failed")
        try:
            proc.wait(timeout=5)
        except Exception:
            logger.exception("hand run: did not end after the kill")
        if release:
            self.safe_off()
        return True

    def reap_leftover(self) -> dict | None:
        """At console start: kill a run an earlier console left behind (recorded in active.json), when
        that console is gone and the group's leader is still that run: its command and start time.
        Returns the record (`killed`), None when there is none or it is not ours to end. Never raises."""
        path = self.log_dir() / ACTIVE_FILE
        try:
            left = json.loads(path.read_text())
            pgid, started = int(left["pgid"]), float(left["started"])
            console = int(left.get("console") or 0)
        except FileNotFoundError:
            return None
        except Exception as e:                     # malformed or foreign: not a record of ours
            logger.warning("hand run record %s unreadable (%s): left as it is", path, e)
            return None
        if console and console != os.getpid() and _alive(console):
            logger.warning("the hand run in %s belongs to a console still running (pid %s): left alone",
                           path, console)
            return None
        left["killed"] = False
        if pgid > 1 and pgid != os.getpgrp() and _is_run(pgid, left.get("command"), started):
            try:
                os.killpg(pgid, signal.SIGKILL)
                left["killed"] = True
            except (ProcessLookupError, PermissionError):
                pass
        try:
            path.unlink(missing_ok=True)
        except OSError as e:
            logger.warning("hand run record %s: %s", path, e)
        logger.warning("hand run left by an earlier console: %s", left)
        return left

    def status(self) -> dict:
        """The process as the console knows it, the run folder it announced, the log's last lines."""
        with self._lock:
            info = dict(self._info)
        if not info:
            return {"state": "idle"}
        if info["run"] is None:
            info["run"] = self._announced(Path(info["log"]))
            with self._lock:
                if info["run"] and self._info.get("log") == info["log"]:
                    self._info["run"] = info["run"]
        info["state"] = "running" if info["ended"] is None else "stopped" if info["stopped"] else "ended"
        info["log_tail"] = self._tail(Path(info["log"])).splitlines()[-12:]
        if info.get("kind") == "check" and self._measurement:
            info["measurement"] = dict(self._measurement)
        return info

    @staticmethod
    def _tail(log: Path) -> str:
        try:
            with log.open("rb") as f:
                f.seek(max(f.seek(0, os.SEEK_END) - LOG_TAIL_BYTES, 0))
                return f.read().decode(errors="replace")
        except OSError:
            return ""

    @staticmethod
    def _announced(log: Path) -> str | None:
        """The run folder run_hand prints once its plans are built ("run <folder>")."""
        try:
            with log.open(errors="replace") as f:
                return next((line[4:].strip() for line in f if line.startswith("run /")), None)
        except OSError:
            return None


_FITS: dict[str, tuple[float, float | None]] = {}   # a solved pose's (t0, rms_px; None: suspect), read once


def fit_trend(spec: dict) -> list[float | None]:
    """Each solved pose's fit residual (its est.json ``rms_px``) in the order the poses were taken,
    None for one its solve marked suspect: the poses run_hand.drift sums up, as a line for the page
    (warn only). `spec`: the run's night spec (run_hand.night_files). A pose not solved yet, or whose
    est.json is half written, is left for the next poll."""
    poses = []
    for st in spec.get("steps", []):
        if not st.get("session"):
            continue
        for d in Path(st["session"]).glob("configs/*"):
            key = str(d)
            if key not in _FITS:
                try:
                    est = json.loads((d / "est.json").read_text())
                except (OSError, ValueError):
                    continue
                if est.get("rms_px") is None:
                    continue
                try:
                    t0 = float(json.loads((d / "meta.json").read_text()).get("t0") or 0.0)
                except (OSError, ValueError):
                    t0 = 0.0
                _FITS[key] = (t0, None if est.get("suspect") else float(est["rms_px"]))
            poses.append(_FITS[key])
    return [rms for _, rms in sorted(poses, key=lambda p: p[0])]


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)                            # signal 0: only asks whether it exists
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _is_run(pgid: int, command: list[str] | None, started: float, tolerance_s: float = 5.0) -> bool:
    """Whether process `pgid` (the group's leader) is the recorded run: its command line is the run's
    (``-m hand_study.run_hand``, or the recorded command) and it started when the record says."""
    try:
        out = subprocess.run(["ps", "-ww", "-p", str(pgid), "-o", "lstart=,command="], capture_output=True, text=True,
                             timeout=10, env={**os.environ, "LC_ALL": "C"}).stdout.strip()
        t = time.mktime(time.strptime(out[:24], "%a %b %d %H:%M:%S %Y"))
    except (OSError, subprocess.SubprocessError, ValueError):
        return False
    argv = out[24:].strip()
    ours = "-m hand_study.run_hand" in argv or (bool(command) and argv == " ".join(command))
    return ours and abs(t - started) <= tolerance_s

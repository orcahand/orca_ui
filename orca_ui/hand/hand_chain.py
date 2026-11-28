"""The assemblers' one button for a hand on the rig: its steps in order, each the console's own.

calibrate (orca_core's normal motor calibration, the hand on the plate) -> measure (the rig's hand
run, the short protocol, ~35 min) -> write (the board_write operation; skipped, with why, without a
firmware checkout) -> check (the ~8 min camera check with the ranges just written). Every step stays runnable on its
own; this only chains them. A step that fails or is stopped ends the chain there, saying which and
why; Stop and E-STOP end the step that is running (its process group, its operation) and the chain,
and one that comes while the chain is being started refuses the start. Every step works on the hand
the chain was started for, and ends the chain when another one is connected.
The steps are the caller's (orca_ui.api.visual_calibration): each takes the chain, waits on it
(stop-aware) and returns what came of it, or raises StepFailed / StepSkipped; a step may say how far
it is (`set_progress`, the status' `progress`, cleared when it ends). The same runner drives the
rig's one button (its own steps, labels and no hand).
"""

from __future__ import annotations

import logging
import threading
import time
from typing import Callable

logger = logging.getLogger(__name__)

STEPS = ("calibrate", "measure", "write", "check")
LABELS = {"calibrate": "Calibrate the motors", "measure": "Measure joint ranges",
          "write": "Write to board", "check": "Check with the cameras"}


class StepFailed(Exception):
    """The step ran and did not do its job: the chain ends here, saying why (`result`: what it did)."""

    def __init__(self, reason: str, result: dict | None = None):
        super().__init__(reason)
        self.result = result


class StepSkipped(Exception):
    """The step cannot run on this computer (no firmware checkout): the chain goes on, saying why."""


class ChainStopped(Exception):
    """Stop or E-STOP: the chain ends at once (`result`: what the step did before it ended)."""

    def __init__(self, why: str = "stopped", result: dict | None = None):
        super().__init__(why)
        self.result = result


class StartStopped(RuntimeError):
    """A Stop or E-STOP came while the chain was being started: it was not started."""


class HandChain:
    def __init__(self, steps: dict[str, Callable[["HandChain"], dict | None]],
                 on_stop: Callable[[str, bool], None], summarize: Callable[[dict], dict] | None = None,
                 order: tuple[str, ...] = STEPS, labels: dict[str, str] | None = None,
                 on_end: Callable[[dict], None] | None = None, name: str = "hand chain"):
        """`on_stop(why, release)`: end the step running now (never raises); `summarize(status)`: what
        the end of the chain shows, from its steps' results (never fatal); `on_end(status)`: run once
        the steps are over, before the summary (never fatal)."""
        self.steps, self.order, self.labels = steps, order, labels or LABELS
        self.on_stop, self.summarize, self.on_end, self.name = on_stop, summarize, on_end, name
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._why: str | None = None
        self._stops = 0                           # Stop / E-STOP calls: one while a start is checked cancels it
        self._thread: threading.Thread | None = None
        self._state: dict = {"state": "idle"}

    def alive(self) -> bool:
        thread = self._thread
        return thread is not None and thread.is_alive()

    def stops(self) -> int:
        """How many times Stop or E-STOP was asked: a start passes the count it saw before its checks."""
        return self._stops

    def start(self, hand_id: str, stops: int | None = None) -> dict:
        """Run the steps for `hand_id` (each step checks it is still the hand connected). `stops`:
        stops() before the caller's checks; a Stop or E-STOP since refuses the start (StartStopped)."""
        with self._lock:
            if self.alive():
                if self._stop.is_set():            # its step ends at its next look (a solve: when it is done)
                    raise RuntimeError(f"the {self.name} is stopping: wait a few seconds")
                raise RuntimeError(f"the {self.name} is already running: stop it first")
            if stops is not None and stops != self._stops:
                raise StartStopped("Stop or E-STOP came while the one button was starting: nothing was started")
            self._stop = threading.Event()
            self._why = None
            self._state = {"state": "running", "hand": hand_id, "started": time.time(), "ended": None,
                           "step": None, "stopped": None, "failed_step": None, "reason": None, "summary": None,
                           "progress": None,
                           "steps": [{"name": n, "label": self.labels.get(n, n), "state": "todo", "reason": None,
                                      "result": None, "started": None, "ended": None} for n in self.order]}
            self._thread = threading.Thread(target=self._run, name=self.name.replace(" ", "-"), daemon=True)
            self._thread.start()
        return self.status()

    def stop(self, why: str = "stopped", release: bool = True) -> bool:
        """End the chain now: the running step is ended (on_stop) and no further step starts; the
        status says "stopping" (and why) at once, until the step has ended. Never raises (E-STOP
        calls it). True if the chain was running. Counted even when none is: a start being checked
        meanwhile is refused."""
        with self._lock:                          # against a start: counted, or seen running
            self._stops += 1
            if not self.alive():
                return False
            self._why = why
            self._stop.set()
            if self._state.get("state") in ("running", "stopping"):
                self._state.update(state="stopping", stopped=why)
        try:
            self.on_stop(why, release)
        except Exception:
            logger.exception("%s: ending the running step", self.name)
        return True

    def stopped(self) -> str | None:
        return self._why if self._stop.is_set() else None

    def join(self, timeout: float | None = None) -> bool:
        """Wait until the chain's thread ended (its step, on_end, the summary); True if it has."""
        thread = self._thread
        if thread is not None:
            thread.join(timeout)
        return not self.alive()

    def check_stop(self) -> None:
        if self._stop.is_set():
            raise ChainStopped(self._why or "stopped")

    def wait(self, done: Callable[[], bool], what: str, timeout_s: float | None = None, poll_s: float = 0.5) -> None:
        """Until done(); a stop ends it (ChainStopped), as does `timeout_s` (StepFailed: `what` did not
        happen in time)."""
        t0 = time.monotonic()
        while not done():
            self.check_stop()
            if timeout_s is not None and time.monotonic() - t0 > timeout_s:
                raise StepFailed(f"{what} did not happen within {timeout_s:.0f} s")
            self._stop.wait(poll_s)
        self.check_stop()

    def set_progress(self, **progress) -> None:
        """How far the running step is (the status' `progress`, e.g. {stop, of, angle})."""
        with self._lock:
            self._state["progress"] = dict(progress) or None

    def status(self) -> dict:
        with self._lock:
            out = dict(self._state)
            out["progress"] = dict(out["progress"]) if out.get("progress") else out.get("progress")
            out["steps"] = [dict(s) for s in self._state.get("steps", [])]
        return out

    def result(self, name: str) -> dict | None:
        """What step `name` returned in this chain (None before it is done)."""
        return next((s["result"] for s in self.status().get("steps", []) if s["name"] == name), None)

    def _step(self, name: str, **kv) -> None:
        with self._lock:
            for s in self._state["steps"]:
                if s["name"] == name:
                    s.update(kv)

    def _run(self) -> None:
        state, failed, reason = "done", None, None
        for name in self.order:
            try:
                self.check_stop()
            except ChainStopped:
                state = "stopped"
                break
            with self._lock:
                self._state.update(step=name, progress=None)
            self._step(name, state="running", started=time.time())
            logger.warning("%s: %s", self.name, name)
            try:
                result = self.steps[name](self)
                self._step(name, state="done", result=result, ended=time.time())
            except StepSkipped as e:
                self._step(name, state="skipped", reason=str(e), ended=time.time())
            except ChainStopped as e:
                self._step(name, state="stopped", reason=str(e), result=e.result, ended=time.time())
                state, failed, reason = "stopped", name, str(e)
                break
            except StepFailed as e:
                self._step(name, state="failed", reason=str(e), result=e.result, ended=time.time())
                state, failed, reason = "failed", name, str(e)
                break
            except Exception as e:
                logger.exception("%s: %s", self.name, name)
                self._step(name, state="failed", reason=f"{type(e).__name__}: {e}", ended=time.time())
                state, failed, reason = "failed", name, f"{type(e).__name__}: {e}"
                break
        if state == "done" and self._stop.is_set():
            state, reason = "stopped", self._why
        with self._lock:
            self._state.update(step=None, progress=None)
        # The end as on_end and the summary see it; published with the summary, once both ran (until
        # then the status still says running, or stopping).
        end = {"state": state, "failed_step": failed, "reason": reason,
               "stopped": self._why if state == "stopped" else None}
        if self.on_end is not None:
            try:
                self.on_end({**self.status(), **end})
            except Exception:
                logger.exception("%s: its end", self.name)
        summary = None
        if self.summarize is not None:
            try:
                summary = self.summarize({**self.status(), **end})
            except Exception:
                logger.exception("%s: its summary", self.name)
        with self._lock:
            self._state.update(end, summary=summary, ended=time.time())
        logger.warning("%s ended: %s%s", self.name, state, f" at {failed}: {reason}" if failed else "")

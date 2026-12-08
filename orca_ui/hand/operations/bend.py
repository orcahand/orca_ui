"""Bend bench: what a bend in a Bowden tube costs, card by card.

Two motors side by side (lanes A and B) each lift a hanging weight through
their own tube; between the tube's two terminals a printed card bends it to a
radius over a wrap angle. Both lanes get the same card, so the lanes compare
two tubes, liners or tendons. With no card the tubes run straight — the
baseline every card is measured against.

A *campaign* is one pair of lanes taken through a plan of cards and weights.
It is a folder: ``campaign.json`` and ``runs/`` with each run's CSV and, beside
it, a summary of the same name. A run is the hanging-weight run with a card
attached: per lane it keeps the two holds of every cycle and, over the cycles
after the warm-up, the median of λ = ½·ln(hold after lifting / hold after
lowering) — the friction of the whole path in capstan terms. The bend's share
is the difference to a straight run; the page works that out.
"""

from __future__ import annotations

import csv
import io
import json
import logging
import math
import os
import re
import shutil
import statistics
import subprocess
import sys
import threading
import zipfile
from datetime import datetime

from orca_ui.hand.operations.base import OpContext
from orca_ui.hand.operations.bench import _finite
from orca_ui.hand.operations.hang import LOG_COLUMNS, MIN_HOLD_SUM, MotorHangOperation, _Station

logger = logging.getLogger(__name__)

LANE_KEYS = ("A", "B")
MIN_KEPT_CYCLES = 10  # cycles past the warm-up a lane needs for a result
DEFAULT_PLAN = {"radii_mm": [10, 20, 30, 50], "angles_deg": [30, 60, 90], "masses_kg": [2.5],
                "repeats": 1, "baselines": 2, "cycles": 60, "warmup_cycles": 20, "speed_deg_s": 180.0}
SUMMARY_COLUMNS = (
    "run", "started", "card", "radius_mm", "angle_deg", "mass_kg", "lane", "motor_id", "tube", "liner", "tendon",
    "tube_length_mm", "cycles", "hold_lift", "hold_lower", "share_pct", "lambda", "lambda_iqr", "drift", "temp_c",
    "state", "valid", "ignored", "direction", "speed_deg_s", "stop_reason", "notes",
)

_ID = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
_RUN_ID = re.compile(r"^bend-\d{8}-\d{6}$")
_lock = threading.RLock()


def _error(message: str, status_code: int = 400):
    from orca_ui.hand.service import ServiceError

    return ServiceError(message, status_code=status_code)


# ----- where campaigns live ------------------------------------------------------------


def _config_dir(settings) -> str:
    return os.path.dirname(os.path.abspath(settings.config_path))


def default_root(settings) -> str:
    return os.path.join(_config_dir(settings), "bend")


def bend_root(settings) -> str:
    try:
        with open(os.path.join(_config_dir(settings), "bend.json")) as f:
            root = json.load(f).get("root")
    except (OSError, ValueError):
        root = None
    return root if isinstance(root, str) and os.path.isabs(root) else default_root(settings)


def get_settings(settings) -> dict:
    return {"root": bend_root(settings), "default_root": default_root(settings)}


def set_root(settings, root) -> dict:
    """Keep campaigns in ``root`` from now on; empty goes back to the default."""
    path = os.path.join(_config_dir(settings), "bend.json")
    if not root:
        with _lock:
            if os.path.exists(path):
                os.remove(path)
        return get_settings(settings)
    root = os.path.abspath(os.path.expanduser(str(root)))
    try:
        os.makedirs(root, exist_ok=True)
    except OSError as exc:
        raise _error(f"cannot use {root}: {exc.strerror or exc}")
    with _lock, open(path, "w") as f:
        json.dump({"root": root}, f, indent=2)
    return get_settings(settings)


def _campaign_dir(settings, campaign_id: str) -> str:
    if not isinstance(campaign_id, str) or not _ID.match(campaign_id):
        raise _error("no such campaign", 404)
    return os.path.join(bend_root(settings), campaign_id)


def runs_dir(settings, campaign_id: str) -> str:
    return os.path.join(_campaign_dir(settings, campaign_id), "runs")


# ----- campaigns ---------------------------------------------------------------------------


def _numbers(raw, lo: float, hi: float, what: str, at_least: int = 0) -> list[float]:
    if not isinstance(raw, list):
        raise _error(f"{what} must be a list of numbers")
    out: list[float] = []
    for value in raw:
        try:
            value = _finite(value)
        except (TypeError, ValueError):
            raise _error(f"{what} must be a list of numbers")
        if not lo <= value <= hi:
            raise _error(f"{what} must be {lo:g}..{hi:g}")
        if value not in out:
            out.append(value)
    if len(out) < at_least:
        raise _error(f"{what} needs at least {at_least}")
    return sorted(out)


def _whole(raw, lo: int, hi: int, what: str) -> int:
    try:
        value = _finite(raw)
    except (TypeError, ValueError):
        raise _error(f"{what} must be a number")
    if value != int(value) or not lo <= value <= hi:
        raise _error(f"{what} must be a whole number {lo}..{hi}")
    return int(value)


def _clean_plan(raw) -> dict:
    plan = {**DEFAULT_PLAN, **(raw if isinstance(raw, dict) else {})}
    cycles = _whole(plan["cycles"], MIN_KEPT_CYCLES, 100_000, "cycles")
    warmup = _whole(plan["warmup_cycles"], 0, 100_000, "warm-up cycles")
    if cycles - warmup < MIN_KEPT_CYCLES:
        raise _error(f"a run needs {MIN_KEPT_CYCLES} cycles after its warm-up")
    try:
        speed = _finite(plan["speed_deg_s"])
    except (TypeError, ValueError):
        raise _error("speed must be a number")
    if not 1.0 <= speed <= 1500.0:
        raise _error("speed must be 1..1500°/s")
    return {"radii_mm": _numbers(plan["radii_mm"], 1.0, 500.0, "radii"),
            "angles_deg": _numbers(plan["angles_deg"], 1.0, 180.0, "angles"),
            "masses_kg": _numbers(plan["masses_kg"], 0.01, 20.0, "weights", at_least=1),
            "repeats": _whole(plan["repeats"], 1, 20, "repeats"),
            "baselines": _whole(plan["baselines"], 1, 20, "straight runs"),
            "cycles": cycles, "warmup_cycles": warmup, "speed_deg_s": speed}


def _clean_lanes(raw) -> list[dict]:
    given = {str(lane.get("key")): lane for lane in raw if isinstance(lane, dict)} if isinstance(raw, list) else {}
    lanes = []
    for key in LANE_KEYS:
        lane = given.get(key, {})
        motor = lane.get("motor_id")
        if motor is not None:
            try:
                motor = int(motor)
            except (TypeError, ValueError):
                raise _error(f"lane {key}: motor id must be a number")
            if any(other["motor_id"] == motor for other in lanes):
                raise _error(f"motor id {motor} is on both lanes")
        lanes.append({"key": key, "motor_id": motor, "tube": str(lane.get("tube") or "")[:80],
                      "liner": bool(lane.get("liner")), "tendon": str(lane.get("tendon") or "")[:80],
                      "notes": str(lane.get("notes") or "")[:300]})
    return lanes


def _slug(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:40].strip("-")
    return slug or "campaign"


def _read_campaign(settings, campaign_id: str) -> dict:
    folder = _campaign_dir(settings, campaign_id)
    try:
        with open(os.path.join(folder, "campaign.json")) as f:
            data = json.load(f)
    except (OSError, ValueError):
        raise _error("no such campaign", 404)
    try:
        plan, lanes = _clean_plan(data.get("plan")), _clean_lanes(data.get("lanes"))
    except Exception:
        logger.exception("campaign %s has an unreadable plan", campaign_id)
        plan, lanes = _clean_plan(None), _clean_lanes(None)
    return {"id": campaign_id, "name": str(data.get("name") or campaign_id), "created": str(data.get("created") or ""),
            "notes": str(data.get("notes") or ""), "lanes": lanes, "plan": plan,
            "skipped": [str(k) for k in data.get("skipped") or [] if isinstance(k, str)], "dir": folder}


def _write_campaign(campaign: dict) -> None:
    os.makedirs(os.path.join(campaign["dir"], "runs"), exist_ok=True)
    kept = {k: v for k, v in campaign.items() if k not in ("id", "dir")}
    tmp = os.path.join(campaign["dir"], "campaign.json.tmp")
    with open(tmp, "w") as f:
        json.dump(kept, f, indent=2)
    os.replace(tmp, os.path.join(campaign["dir"], "campaign.json"))


def load_campaign(settings, campaign_id: str) -> dict:
    with _lock:
        return _read_campaign(settings, campaign_id)


def list_campaigns(settings) -> list[dict]:
    root = bend_root(settings)
    out = []
    with _lock:
        for name in sorted(os.listdir(root)) if os.path.isdir(root) else []:
            if not _ID.match(name) or not os.path.isfile(os.path.join(root, name, "campaign.json")):
                continue
            try:
                campaign = _read_campaign(settings, name)
            except Exception:
                continue
            runs = _read_runs(settings, name)
            campaign["runs"] = len(runs)
            campaign["counted"] = sum(1 for r in runs if r["valid"] and not r["ignored"])
            campaign["last_run"] = runs[-1]["started"] if runs else None
            out.append(campaign)
    return sorted(out, key=lambda c: c["last_run"] or c["created"], reverse=True)


def create_campaign(settings, body: dict) -> dict:
    name = str(body.get("name") or "").strip()[:80]
    if not name:
        raise _error("give the campaign a name")
    root = bend_root(settings)
    with _lock:
        base = f"{datetime.now():%Y-%m-%d}-{_slug(name)}"
        campaign_id, n = base, 1
        while os.path.exists(os.path.join(root, campaign_id)):
            n += 1
            campaign_id = f"{base}-{n}"
        campaign = {"id": campaign_id, "name": name, "created": datetime.now().isoformat(timespec="seconds"),
                    "notes": str(body.get("notes") or "")[:2000], "lanes": _clean_lanes(body.get("lanes")),
                    "plan": _clean_plan(body.get("plan")), "skipped": [], "dir": os.path.join(root, campaign_id)}
        _write_campaign(campaign)
    return campaign


def update_campaign(settings, campaign_id: str, body: dict) -> dict:
    with _lock:
        campaign = _read_campaign(settings, campaign_id)
        if "name" in body:
            campaign["name"] = str(body["name"] or "").strip()[:80] or campaign["name"]
        if "notes" in body:
            campaign["notes"] = str(body["notes"] or "")[:2000]
        if "lanes" in body:
            campaign["lanes"] = _clean_lanes(body["lanes"])
        if "plan" in body:
            campaign["plan"] = _clean_plan(body["plan"])
        if "skipped" in body:
            campaign["skipped"] = sorted({str(k)[:40] for k in body["skipped"] or [] if isinstance(k, str)})
        _write_campaign(campaign)
    return campaign


def delete_campaign(settings, campaign_id: str) -> None:
    """Out of sight, not gone: the folder moves to ``_trash`` in the root."""
    with _lock:
        folder = _read_campaign(settings, campaign_id)["dir"]
        trash = os.path.join(bend_root(settings), "_trash")
        os.makedirs(trash, exist_ok=True)
        shutil.move(folder, os.path.join(trash, f"{campaign_id}-{datetime.now():%Y%m%d-%H%M%S}"))


# ----- runs --------------------------------------------------------------------------------


def _read_runs(settings, campaign_id: str) -> list[dict]:
    folder = runs_dir(settings, campaign_id)
    runs = []
    for name in sorted(os.listdir(folder)) if os.path.isdir(folder) else []:
        if not name.endswith(".json") or not _RUN_ID.match(name[:-5]):
            continue
        try:
            with open(os.path.join(folder, name)) as f:
                run = json.load(f)
        except (OSError, ValueError):
            logger.warning("unreadable run summary %s", name)
            continue
        if isinstance(run, dict) and isinstance(run.get("lanes"), list):
            run["files"] = [f for f in run.get("files", []) if os.path.isfile(os.path.join(folder, f))]
            runs.append(run)
    return sorted(runs, key=lambda r: r.get("started") or "")


def list_runs(settings, campaign_id: str) -> list[dict]:
    with _lock:
        _read_campaign(settings, campaign_id)
        return _read_runs(settings, campaign_id)


def _run_path(settings, campaign_id: str, run_id: str) -> str:
    if not isinstance(run_id, str) or not _RUN_ID.match(run_id):
        raise _error("no such run", 404)
    path = os.path.join(runs_dir(settings, campaign_id), f"{run_id}.json")
    if not os.path.isfile(path):
        raise _error("no such run", 404)
    return path


def _write_json(path: str, data: dict) -> None:
    with open(path + ".tmp", "w") as f:
        json.dump(data, f, indent=1)
    os.replace(path + ".tmp", path)


def update_run(settings, campaign_id: str, run_id: str, body: dict) -> dict:
    """Leave a run out of the results (or take it back in), or change its note."""
    with _lock:
        path = _run_path(settings, campaign_id, run_id)
        with open(path) as f:
            run = json.load(f)
        if "ignored" in body:
            run["ignored"] = bool(body["ignored"])
        if "notes" in body:
            run["notes"] = str(body["notes"] or "")[:500]
        _write_json(path, run)
    return run


def trash_run(settings, campaign_id: str, run_id: str) -> None:
    """Move a run's summary and CSVs to the campaign's ``trash`` folder."""
    with _lock:
        path = _run_path(settings, campaign_id, run_id)
        folder = os.path.dirname(path)
        trash = os.path.join(_campaign_dir(settings, campaign_id), "trash")
        os.makedirs(trash, exist_ok=True)
        for name in os.listdir(folder):
            if name == f"{run_id}.json" or (name.startswith(f"{run_id}-") and name.endswith(".csv")):
                shutil.move(os.path.join(folder, name), os.path.join(trash, name))


def run_file(settings, campaign_id: str, name: str) -> str:
    """One of a campaign's run files (CSV or summary), by its name."""
    if name != os.path.basename(name) or not name.startswith("bend-") or not name.endswith((".csv", ".json")):
        raise _error("no such file", 404)
    path = os.path.join(runs_dir(settings, campaign_id), name)
    if not os.path.isfile(path):
        raise _error("no such file", 404)
    return path


def summary_csv(settings, campaign_id: str) -> str:
    """One row per run and lane: what was set and what came out."""
    runs = list_runs(settings, campaign_id)
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(SUMMARY_COLUMNS)
    for run in runs:
        card = run.get("card") or {}
        for lane in run["lanes"]:
            row = {**{k: run.get(k) for k in ("started", "direction", "speed_deg_s", "stop_reason",
                                               "notes", "valid", "ignored")},
                   **{k: lane.get(k) for k in SUMMARY_COLUMNS if k in lane},
                   "run": run.get("id"), "card": "straight" if card.get("radius_mm") is None else "bend",
                   "radius_mm": card.get("radius_mm"), "angle_deg": card.get("angle_deg")}
            writer.writerow(["" if row.get(c) is None else row[c] for c in SUMMARY_COLUMNS])
    return out.getvalue()


def export_zip(settings, campaign_id: str) -> bytes:
    """The campaign as one archive: its plan, every run's CSV and summary, the table."""
    with _lock:
        campaign = _read_campaign(settings, campaign_id)
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as z:
            z.write(os.path.join(campaign["dir"], "campaign.json"), f"{campaign_id}/campaign.json")
            z.writestr(f"{campaign_id}/summary.csv", summary_csv(settings, campaign_id))
            folder = os.path.join(campaign["dir"], "runs")
            for name in sorted(os.listdir(folder)) if os.path.isdir(folder) else []:
                if name.startswith("bend-") and name.endswith((".csv", ".json")):
                    z.write(os.path.join(folder, name), f"{campaign_id}/runs/{name}")
    return buffer.getvalue()


def reveal(settings, campaign_id: str) -> str:
    """Open the campaign's folder in the file manager of the machine the bench runs on."""
    folder = load_campaign(settings, campaign_id)["dir"]
    try:
        if sys.platform == "darwin":
            subprocess.Popen(["open", folder])
        elif os.name == "nt":
            os.startfile(folder)  # type: ignore[attr-defined]
        else:
            subprocess.Popen(["xdg-open", folder])
    except OSError as exc:
        raise _error(f"could not open {folder}: {exc}")
    return folder


# ----- a run's summary -----------------------------------------------------------------------


def _g(value: float | None) -> str:
    return "" if value is None else f"{value:g}"


def cell_key(radius_mm: float | None, angle_deg: float, mass_kg: float) -> str:
    card = "S" if radius_mm is None else f"R{_g(radius_mm)}-T{_g(angle_deg)}"
    return f"{card}@{_g(mass_kg)}"


def _median(values: list[float], digits: int) -> float | None:
    return round(statistics.median(values), digits) if values else None


def lane_result(station: _Station, lane: dict, warmup: int) -> dict:
    """One lane of a run: medians over the cycles past the warm-up."""
    # Holds that add up to almost nothing carry no weight: their ratio is noise.
    lam_of = lambda top, bottom: (0.5 * math.log(top / bottom)  # noqa: E731
                                  if top > 0 and bottom > 0 and top + bottom >= MIN_HOLD_SUM else None)
    past = [h for h in station.holds if h[0] > warmup]
    kept = [(top, bottom, lam_of(top, bottom), temp) for cycle, top, bottom, temp in past]
    kept = [k for k in kept if k[2] is not None]
    lams = [k[2] for k in kept]
    third = len(lams) // 3
    quartiles = statistics.quantiles(lams, n=4) if len(lams) >= 4 else None
    why = None
    if station.state == "out":
        state, why = "out", station.out_why
    elif len(kept) >= MIN_KEPT_CYCLES:
        state = "ok"
    elif len(past) >= MIN_KEPT_CYCLES:
        state = "unread"
        why = (f"holding took {round(statistics.median(h[1] for h in past))} mA after lifting and "
               f"{round(statistics.median(h[2] for h in past))} mA after lowering, where {station.mass:g} kg should take "
               f"about {round(station.weight_n / station.n_per_ma)} mA: the weight is too light for the motor to feel, "
               "or it was not hanging on the tendon")
    else:
        state = "short"
    return {
        "lane": lane["key"], "motor_id": station.id, "mass_kg": station.mass, "weight_n": round(station.weight_n, 3),
        "tube": lane["tube"], "liner": lane["liner"], "tendon": lane["tendon"],
        "tube_length_mm": lane.get("tube_length_mm"),
        "cycles": len(kept),
        "hold_lift": _median([k[0] for k in kept], 2), "hold_lower": _median([k[1] for k in kept], 2),
        "share_pct": _median([100 * (k[0] - k[1]) / (k[0] + k[1]) for k in kept], 3),
        "lambda": _median(lams, 5),
        "lambda_iqr": round(quartiles[2] - quartiles[0], 5) if quartiles else None,
        "drift": round(statistics.median(lams[-third:]) - statistics.median(lams[:third]), 5) if third >= 3 else None,
        "temp_c": _median([k[3] for k in kept if k[3] is not None], 1),
        "state": state, "out_detail": why,
        "series": {"cycle": [h[0] for h in station.holds],
                   "lambda": [None if (lam := lam_of(h[1], h[2])) is None else round(lam, 5) for h in station.holds],
                   "temp_c": [h[3] for h in station.holds]},
    }


# ----- the operation -------------------------------------------------------------------------


class MotorBendOperation(MotorHangOperation):
    kind = "motor_bend"
    uses_calibration = False
    log_columns = LOG_COLUMNS[:7] + ("lane", "radius_mm", "bend_deg") + LOG_COLUMNS[7:]

    @classmethod
    def validate(cls, service, params: dict) -> dict:
        bend = params.get("bend")
        if not isinstance(bend, dict):
            raise _error("a bend run needs its campaign and card")
        campaign = load_campaign(service.settings, bend.get("campaign"))

        def optional(key, lo, hi, what):
            raw = bend.get(key)
            if raw is None or raw == "":
                return None
            try:
                value = _finite(raw)
            except (TypeError, ValueError):
                raise _error(f"{what} must be a number")
            if not lo <= value <= hi:
                raise _error(f"{what} must be {lo:g}..{hi:g}")
            return value

        radius = optional("radius_mm", 1.0, 500.0, "bend radius")
        angle = 0.0 if radius is None else optional("angle_deg", 1.0, 180.0, "wrap angle")
        if angle is None:
            raise _error("a bend card needs its wrap angle")
        direction = bend.get("direction")
        if direction not in (None, "left", "right"):
            raise _error("direction must be left or right")
        lengths = bend.get("tube_length_mm") if isinstance(bend.get("tube_length_mm"), dict) else {}
        lane_of = {lane["motor_id"]: lane for lane in campaign["lanes"] if lane["motor_id"] is not None}
        raw = params.get("motors")
        if not isinstance(raw, list) or not raw:
            raise _error("motors must list at least one lane's {id, bottom_deg, top_deg}")
        motors, lanes = [], {}
        for entry in raw:
            try:
                motor_id = int(entry["id"])
            except (TypeError, ValueError, KeyError):
                raise _error("each motor needs an integer id")
            lane = lane_of.get(motor_id)
            if lane is None:
                raise _error(f"motor id {motor_id} is on no lane of campaign {campaign['name']}")
            length = lengths.get(lane["key"])
            try:
                length = None if length in (None, "") else _finite(length)
            except (TypeError, ValueError):
                raise _error(f"lane {lane['key']}: tube length must be a number")
            if length is not None and not 0.0 < length <= 5000.0:
                raise _error(f"lane {lane['key']}: tube length must be up to 5000 mm")
            lanes[motor_id] = {**{k: lane[k] for k in ("key", "tube", "liner", "tendon")}, "tube_length_mm": length}
            motors.append({**entry, "ptfe": lane["liner"], "angle_deg": None})

        clean = super().validate(service, {**params, "motors": motors, "run_type": "tube", "duration_h": 0})
        if clean["cycles"] < MIN_KEPT_CYCLES:
            raise _error(f"a bend run needs at least {MIN_KEPT_CYCLES} cycles")
        warmup = _whole(params.get("warmup_cycles", 0), 0, clean["cycles"], "warm-up cycles")
        if clean["cycles"] - warmup < MIN_KEPT_CYCLES:
            raise _error(f"a run needs {MIN_KEPT_CYCLES} cycles after its warm-up")
        clean.update(run_type="bend", warmup_cycles=warmup, bend={
            "campaign": campaign["id"], "name": campaign["name"], "radius_mm": radius, "angle_deg": angle,
            "cell": cell_key(radius, angle, clean["mass_kg"]), "direction": direction,
            "notes": str(bend.get("notes") or "")[:500], "lanes": lanes})
        return clean

    def run(self, ctx: OpContext) -> dict:
        bend = self.params["bend"]
        card = "straight, no card" if bend["radius_mm"] is None else f"card R{_g(bend['radius_mm'])} · {_g(bend['angle_deg'])}°"
        ctx.log(f"bend run: {card} · campaign {bend['name']} · the first {self.params['warmup_cycles']} cycles "
                "warm up and are left out")
        return super().run(ctx)

    def _log_dir(self, settings) -> str:
        return runs_dir(settings, self.params["bend"]["campaign"])

    def _log_prefix(self) -> str:
        return "bend"

    def _row_extra(self, st: _Station | None) -> dict:
        bend = self.params["bend"]
        return {"lane": bend["lanes"][st.id]["key"] if st else "", "radius_mm": bend["radius_mm"],
                "bend_deg": bend["angle_deg"]}

    def _run_name(self) -> str:
        return self._started.strftime("bend-%Y%m%d-%H%M%S")

    def _report(self) -> dict:
        p, bend = self.params, self.params["bend"]
        return {**super()._report(), "warmup_cycles": p["warmup_cycles"], "bend": {
            **{k: bend[k] for k in ("campaign", "name", "radius_mm", "angle_deg", "cell", "direction")},
            "run": self._run_name(), "lanes": {str(m): lane["key"] for m, lane in bend["lanes"].items()}}}

    def _finished(self, ctx: OpContext) -> None:
        p, bend = self.params, self.params["bend"]
        lanes = [lane_result(s, bend["lanes"][s.id], p["warmup_cycles"]) for s in self._stations]
        run = {
            "id": self._run_name(), "campaign": bend["campaign"], "cell": bend["cell"],
            "card": {"radius_mm": bend["radius_mm"], "angle_deg": bend["angle_deg"]}, "mass_kg": p["mass_kg"],
            "started": self._started.isoformat(timespec="seconds"),
            "ended": datetime.now().isoformat(timespec="seconds"),
            "speed_deg_s": p["speed_deg_s"], "cycles_planned": p["cycles"], "cycles_done": self._cycle,
            "warmup_cycles": p["warmup_cycles"], "stop_reason": self._stop_reason,
            "stop_detail": self._stop_why, "direction": bend["direction"],
            "notes": bend["notes"], "lanes": lanes, "files": list(self._csv.files), "ignored": False,
            "valid": self._stop_reason in ("done", "stopped") and any(lane["state"] == "ok" for lane in lanes),
        }
        with _lock:
            _write_json(os.path.join(self._log_dir(ctx.settings), f"{run['id']}.json"), run)
        for lane in lanes:
            ctx.log(f"lane {lane['lane']}: " + (
                f"λ {lane['lambda']:.4f} over {lane['cycles']} cycles "
                f"({lane['share_pct']:.1f} % of the weight lost between spool and weight)"
                if lane["state"] == "ok" else
                f"no result — {lane['out_detail'] or 'too few cycles past the warm-up'}"))

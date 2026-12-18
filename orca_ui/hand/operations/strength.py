"""Hand strength campaign: attach a weight, move the joint or grasp, observe
whether it lifts, log full motor telemetry, and record the operator's verdict.

Each card is one test (single-joint MCP / PIP / Thumb MCP / Thumb DIP / Wrist lift, whole-hand
Bar carry / Crush, or a thumb-to-finger Pinch) at one motor current ceiling. A motor whose
model has no current register lifts at full output on every card, and its attempts say so.
Crush and Pinch hang no weight: the hand squeezes an object and the operator judges whether
it gave way (Crush), or squeezes a scale and the operator enters its reading in grams,
which is stored with the force in newtons (Pinch). The pinch is measured thumb to index
only, as a check of the force :mod:`strength_pinch` calculates from the joint results. Bar carry holds the bar until the
operator opens the hand; weight is added by hand meanwhile and the weight at which the bar
slipped is entered the same way. A hold that a hot motor ended is flagged as failed due to
heat, with the seconds it lasted, and its weight counts as held rather than slipped.
For each weight hung on the finger or object, :class:`StrengthLiftOperation` moves from
rest to the lifted posture at the card's current, holds while recording joint
angles, raw motor shaft angles, motor currents, and motor temperatures (or
until the operator clicks Pass / Fail / Lower), lowers gently, and restores
the console's current ceiling on every motor. Pass / Fail is always judged by
the operator.

Campaigns live next to the active config:
``<config dir>/strength/<id>/campaign.json`` with ``attempts.jsonl`` and one
trace CSV per attempt.
"""

from __future__ import annotations

import csv
import io
import json
import logging
import os
import re
import threading
import time
import uuid
from datetime import datetime

from orca_ui.hand.operations.base import OpContext, Operation
from orca_ui.hand.operations.strength_pinch import pinch_estimates
from orca_ui.hand.states import ControlSource

logger = logging.getLogger(__name__)

G = 9.81
# Hard stop for tested motors. Above HIGH_CURRENT_MA the run needs an explicit
# confirm: tendons and knots are untested beyond calibration current.
MAX_CURRENT_MA = 1000
HIGH_CURRENT_MA = 500
MAX_START_TEMP_C = 60.0
# An open-ended hold ends by itself after this long or at this motor temperature,
# below the 70 °C at which the servos shut down.
RELEASE_HOLD_MAX_S = 600.0
RELEASE_HOLD_MAX_TEMP_C = 65.0
TEMP_CHECK_S = 2.0
# A motor with no current limit pushes against an end stop at full output, so its
# lifts and pose moves stay this far inside the joint's range.
UNCAPPED_END_MARGIN_DEG = 8.0
SAMPLE_HZ = 20.0

FINGERS = ("index", "middle", "ring", "pinky")

# Closed thumb-index pinch: thumb cmc, abd, mcp, dip, then the finger's mcp, pip.
PINCH_CLOSED = (-4.0, 22.0, 42.0, 48.0, 48.0, 68.0)


def _pinch_motion() -> dict:
    """Open → closed for the thumb and the ``{f}`` finger; thumb_abd holds still."""
    cmc, abd, t_mcp, t_dip, f_mcp, f_pip = PINCH_CLOSED
    return {
        "thumb_cmc": [cmc - 4.0, cmc],
        "thumb_abd": [abd, abd],
        "thumb_mcp": [10.0, t_mcp],
        "thumb_dip": [12.0, t_dip],
        "{f}_mcp": [12.0, f_mcp],
        "{f}_pip": [15.0, f_pip],
    }


# Thumb opposing the fingers and wrapping around the bar from the other side, as a
# human hand holds a bar. The closed angles are the fist taught on the hand for Crush.
CARRY_THUMB_MOTION = {
    "thumb_cmc": [-10.0, 2.0],
    "thumb_abd": [40.0, -15.0],
    "thumb_mcp": [5.0, 60.0],
    "thumb_dip": [10.0, 85.0],
}
# A carry thumb that stays beside the index finger; stored plans get the wrap instead.
CARRY_THUMB_BESIDE = {
    "thumb_cmc": [-20.0, -18.0],
    "thumb_abd": [45.0, 6.0],
    "thumb_mcp": [0.0, 40.0],
    "thumb_dip": [10.0, 60.0],
}

DEFAULT_TESTS = [
    {
        "key": "mcp",
        "label": "1 · MCP lift",
        "fingers": list(FINGERS),
        "joint": "{f}_mcp",
        "posture": {"{f}_pip": 0.0, "{f}_abd": "neutral"},
        "from_deg": 0.0,
        "to_deg": 100.0,
        "from_preset": "zero",
        "to_preset": "rom_max",
        "setup": "Finger straight. Attach weight at the fingertip/phalange; lifts from rest to full ROM flex.",
    },
    {
        "key": "pip",
        "label": "2 · PIP lift",
        "fingers": list(FINGERS),
        "joint": "{f}_pip",
        "posture": {"{f}_mcp": 0.0, "{f}_abd": "neutral"},
        "from_deg": 0.0,
        "to_deg": 107.0,
        "from_preset": "zero",
        "to_preset": "rom_max",
        "setup": "Back stop behind the proximal phalanx. Attach weight at the distal phalange; lifts to full ROM flex.",
    },
    {
        "key": "thumb",
        "label": "3 · Thumb MCP lift",
        "fingers": ["thumb"],
        "joint": "thumb_mcp",
        "posture": {"thumb_dip": 0.0},
        "from_deg": 0.0,
        "to_deg": 100.0,
        "from_preset": "zero",
        "to_preset": "rom_max",
        "setup": "Orient hand so the thumb lifts against gravity. Thumb DIP stays straight. Attach weight at the thumb tip; the MCP lifts to full ROM flex.",
    },
    {
        "key": "thumb_dip",
        "label": "4 · Thumb DIP lift",
        "fingers": ["thumb"],
        "joint": "thumb_dip",
        "posture": {"thumb_mcp": 0.0},
        "from_deg": 0.0,
        "to_deg": 100.0,
        "from_preset": "zero",
        "to_preset": "rom_max",
        "setup": "Back stop behind the thumb's proximal phalanx; thumb MCP stays straight. Attach weight at the thumb tip; the DIP lifts to full ROM flex.",
    },
    {
        "key": "wrist",
        "label": "5 · Wrist lift",
        "fingers": ["hand"],
        "joint": "wrist",
        "posture": {},
        "from_deg": -60.0,
        "to_deg": 35.0,
        "from_preset": "rom_min",
        "to_preset": "rom_max",
        "setup": "Mount the hand so the wrist turns against gravity. Hang the weight from the palm or the fingers and enter the lever from the wrist axis to the string. The wrist lifts from rest to target; swap the two if that lowers the weight instead.",
    },
    {
        "key": "carry",
        "label": "6 · Bar carry",
        "fingers": ["hand"],
        "no_weight": True,
        "reading_unit": "g",
        "until_release": True,
        "motion": {
            "index_mcp": [15.0, 75.0],
            "index_pip": [15.0, 95.0],
            "middle_mcp": [15.0, 75.0],
            "middle_pip": [15.0, 95.0],
            "ring_mcp": [15.0, 75.0],
            "ring_pip": [15.0, 95.0],
            "pinky_mcp": [15.0, 75.0],
            "pinky_pip": [15.0, 95.0],
            **CARRY_THUMB_MOTION,
        },
        "posture": {
            "index_abd": "neutral",
            "middle_abd": "neutral",
            "ring_abd": "neutral",
            "pinky_abd": "neutral",
        },
        "from_deg": 15.0,
        "to_deg": 85.0,
        "setup": "Hand points down. Grip & Hold hooks four fingers around the empty bar, wraps the thumb around it from the other side, and holds until you press Open. Add weight without jerks until the bar slips, press Open, then enter the weight it slipped at. Catch the bar: the hand also opens by itself after 10 min or at 65 °C.",
    },
    {
        "key": "crush",
        "label": "7 · Crush",
        "fingers": ["hand"],
        "no_weight": True,
        "motion": {
            "thumb_cmc": [-10.0, -18.0],
            "thumb_abd": [40.0, -12.0],
            "thumb_mcp": [5.0, 50.0],
            "thumb_dip": [10.0, 80.0],
            **{f"{f}_{j}": [10.0, deg] for f in FINGERS for j, deg in (("mcp", 95.0), ("pip", 105.0))},
        },
        "posture": {f"{f}_abd": "neutral" for f in FINGERS},
        "from_deg": 10.0,
        "to_deg": 100.0,
        "setup": "Go to rest, put the can or bottle in the palm, then Squeeze: the hand closes to a fist as far as the current allows. No weight; judge whether the object gave way. Never run it empty-handed.",
    },
    {
        "key": "pinch",
        "label": "8 · Pinch check",
        "fingers": ["index"],
        "no_weight": True,
        "reading_unit": "g",
        "motion": _pinch_motion(),
        "posture": {
            "{f}_abd": "neutral",
            **{f"{o}_{j}": deg for o in FINGERS for j, deg in (("mcp", 0.0), ("pip", 10.0))},
        },
        "from_deg": 12.0,
        "to_deg": 50.0,
        "setup": "Check for the calculated pinch. Thumb and index close on the scale with both pads flat on it and hold; the other fingers stay open. Read the scale during the hold and enter the grams.",
    },
]

MANUAL_TESTS = [
    {"key": "squeeze", "label": "Force gauge · Squeeze", "unit": "N"},
]


def default_plan() -> dict:
    return {
        "tests": json.loads(json.dumps(DEFAULT_TESTS)),
        "currents_ma": [300, 1000],
        "hold_s": 5.0,
        "dwell_s": 0.5,
        "speed_deg_s": 25.0,
        # Joint axis to weight string (mm), and optional joint axis to fingertip (mm), per "test:finger".
        "levers_mm": {},
        "tip_levers_mm": {},
    }


_FINGER_ABD_POSTURE_KEYS = frozenset(
    {"{f}_abd", "index_abd", "middle_abd", "ring_abd", "pinky_abd"}
)


def _normalize_plan(plan: dict) -> dict:
    """Fill missing defaults, add default tests an older plan lacks (in the
    default order, with the defaults' label, setup and result kind), drop the cylinder
    grasp and cards at currents outside the plan's list, turn a whole-hand pinch into the
    thumb-index check, wrap the thumb around the bar in a bar carry that lacks it, and upgrade
    legacy hardcoded 0° finger-abduction posture entries to 'neutral'."""
    defaults = default_plan()
    for k, v in defaults.items():
        if k not in plan:
            plan[k] = v
    plan.pop("extra_cards", None)
    plan["tests"] = [
        t for t in plan.get("tests", [])
        if t.get("key") != "cylinder"
        and not (t.get("key") == "pinch" and t.get("fingers") == ["hand"])
    ]
    existing_keys = {t.get("key") for t in plan.get("tests", [])}
    for dt in DEFAULT_TESTS:
        if dt["key"] not in existing_keys:
            plan["tests"].append(json.loads(json.dumps(dt)))
    order = {dt["key"]: i for i, dt in enumerate(DEFAULT_TESTS)}
    fixed = {
        dt["key"]: {k: dt[k] for k in ("label", "setup", "no_weight", "reading_unit", "until_release") if k in dt}
        for dt in DEFAULT_TESTS
    }
    plan["tests"].sort(key=lambda t: order.get(t.get("key"), len(order)))
    for t in plan.get("tests", []):
        t.update(fixed.get(t.get("key"), {}))
        if t.get("key") == "pinch":
            t["fingers"] = ["index"]
        motion = t.get("motion") or {}
        thumb = {j: v for j, v in motion.items() if j.startswith("thumb_")}
        if t.get("key") == "carry" and (not thumb or thumb == CARRY_THUMB_BESIDE):
            motion.update(json.loads(json.dumps(CARRY_THUMB_MOTION)))
            t["posture"] = {
                j: v for j, v in (t.get("posture") or {}).items() if not j.startswith("thumb_")
            }
        posture = t.get("posture")
        if isinstance(posture, dict):
            for pk in list(posture.keys()):
                if pk in _FINGER_ABD_POSTURE_KEYS and posture[pk] in (0, 0.0):
                    posture[pk] = "neutral"
    return plan


# ----- where campaigns live ---------------------------------------------------------


def strength_root(settings) -> str:
    return os.path.join(os.path.dirname(os.path.abspath(settings.config_path)), "strength")


def _campaign_dir(settings, campaign_id: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_-]+", campaign_id or ""):
        raise ValueError("no such campaign")
    path = os.path.join(strength_root(settings), campaign_id)
    if not os.path.isfile(os.path.join(path, "campaign.json")):
        raise ValueError("no such campaign")
    return path


_lock = threading.Lock()


def _write_json(path: str, data) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=1)
    os.replace(tmp, path)


def _now() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def list_campaigns(settings) -> list[dict]:
    root = strength_root(settings)
    out = []
    if os.path.isdir(root):
        for name in sorted(os.listdir(root)):
            path = os.path.join(root, name, "campaign.json")
            if os.path.isfile(path):
                try:
                    with open(path) as f:
                        c = json.load(f)
                    out.append({"id": c["id"], "name": c["name"], "created": c["created"],
                                "hand": c.get("hand")})
                except (OSError, ValueError, KeyError):
                    logger.warning("unreadable strength campaign %s", path)
    return sorted(out, key=lambda c: c["created"], reverse=True)


def create_campaign(settings, body: dict, hand: dict | None) -> dict:
    name = str(body.get("name") or "").strip() or f"Strength {datetime.now():%Y-%m-%d}"
    slug = re.sub(r"[^A-Za-z0-9]+", "-", name).strip("-").lower()[:40] or "strength"
    campaign_id = f"{datetime.now():%Y%m%d-%H%M%S}-{slug}"
    path = os.path.join(strength_root(settings), campaign_id)
    os.makedirs(os.path.join(path, "traces"), exist_ok=True)
    campaign = {"id": campaign_id, "name": name, "created": _now(), "hand": hand,
                "plan": default_plan(), "manual": {}, "marked": {}, "notes": ""}
    _write_json(os.path.join(path, "campaign.json"), campaign)
    return campaign


def load_campaign(settings, campaign_id: str) -> dict:
    with open(os.path.join(_campaign_dir(settings, campaign_id), "campaign.json")) as f:
        campaign = json.load(f)
    campaign["plan"] = _normalize_plan(campaign.get("plan") or {})
    campaign.setdefault("manual", {})
    campaign.setdefault("marked", {})
    campaign.setdefault("notes", "")
    return campaign


def update_campaign(settings, campaign_id: str, body: dict) -> dict:
    """Merge ``name``, ``notes``, ``plan`` (keys present replace), ``manual``
    entries and ``marked`` cards (null removes) into the campaign."""
    with _lock:
        campaign = load_campaign(settings, campaign_id)
        if "name" in body:
            campaign["name"] = str(body["name"] or campaign["name"])
        if "notes" in body:
            campaign["notes"] = str(body["notes"] or "")
        if isinstance(body.get("plan"), dict):
            plan = campaign["plan"]
            for key, value in body["plan"].items():
                plan[key] = value
            _check_plan(plan)
        for field in ("manual", "marked"):
            if isinstance(body.get(field), dict):
                for key, value in body[field].items():
                    if value is None:
                        campaign[field].pop(key, None)
                    else:
                        campaign[field][key] = value
        _write_json(os.path.join(_campaign_dir(settings, campaign_id), "campaign.json"), campaign)
        return campaign


def _check_plan(plan: dict) -> None:
    currents = list(plan.get("currents_ma") or [])
    if not currents:
        raise ValueError("at least one current_ma is required")
    for ma in currents:
        if not 50 <= float(ma) <= MAX_CURRENT_MA:
            raise ValueError(f"currents are 50..{MAX_CURRENT_MA} mA")
    if not 0.5 <= float(plan.get("hold_s", 5.0)) <= 60:
        raise ValueError("hold_s must be 0.5..60 s")
    if not 0.0 <= float(plan.get("dwell_s", 0.5)) <= 30:
        raise ValueError("dwell_s must be 0..30 s")
    if not 2 <= float(plan.get("speed_deg_s", 25.0)) <= 180:
        raise ValueError("speed_deg_s must be 2..180 °/s")


def read_attempts(settings, campaign_id: str) -> list[dict]:
    path = os.path.join(_campaign_dir(settings, campaign_id), "attempts.jsonl")
    out: list[dict] = []
    if os.path.isfile(path):
        with open(path) as f:
            for line in f:
                line = line.strip()
                if line:
                    try:
                        out.append(json.loads(line))
                    except ValueError:
                        logger.warning("skipped a broken attempt line in %s", path)
    return out


def _append_attempt(settings, campaign_id: str, attempt: dict) -> None:
    with _lock:
        path = os.path.join(_campaign_dir(settings, campaign_id), "attempts.jsonl")
        with open(path, "a") as f:
            f.write(json.dumps(attempt) + "\n")


def _trace_hold_s(settings, campaign_id: str, name: str | None) -> float | None:
    """Seconds between the first and last hold sample of an attempt's trace."""
    try:
        with open(trace_path(settings, campaign_id, name or "")) as f:
            times = [float(r["t_s"]) for r in csv.DictReader(f) if r.get("phase") == "hold"]
    except (OSError, ValueError, KeyError):
        return None
    return round(times[-1] - times[0], 1) if times else None


def update_attempt(settings, campaign_id: str, attempt_id: str, body: dict) -> dict:
    """Record or update the operator's verdict (``verdict`` or ``override``:
    pass / fail / null) or scale reading (``measured_g``: grams or null, kept
    with its force in newtons), annotate (``note``), or exclude (``excluded``)."""
    with _lock:
        attempts = read_attempts(settings, campaign_id)
        found = None
        for a in attempts:
            if a["id"] == attempt_id:
                found = a
                if "verdict" in body:
                    if body["verdict"] not in (None, "pass", "fail"):
                        raise ValueError("verdict must be pass, fail or null")
                    a["verdict"] = body["verdict"]
                    a["override"] = body["verdict"]
                    a["confirmed"] = body["verdict"] is not None
                if "override" in body:
                    if body["override"] not in (None, "pass", "fail"):
                        raise ValueError("override must be pass, fail or null")
                    a["override"] = body["override"]
                    if body["override"] is not None:
                        a["confirmed"] = True
                if "measured_g" in body:
                    grams = body["measured_g"]
                    if grams is not None:
                        try:
                            grams = float(grams)
                        except (TypeError, ValueError):
                            raise ValueError("measured_g must be a scale reading in grams")
                        if not 0 <= grams <= 50000:
                            raise ValueError("measured_g must be 0..50000 g")
                    a["measured_g"] = grams
                    a["measured_n"] = None if grams is None else round(grams / 1000.0 * G, 3)
                if "heat_fail" in body:
                    a["heat_fail"] = bool(body["heat_fail"])
                    if a["heat_fail"] and a.get("held_s") is None:
                        a["held_s"] = _trace_hold_s(settings, campaign_id, a.get("trace"))
                if "note" in body:
                    a["note"] = str(body["note"] or "")
                if "excluded" in body:
                    a["excluded"] = bool(body["excluded"])
                if "confirmed" in body:
                    a["confirmed"] = bool(body["confirmed"])
                if "repeated" in body:
                    a["repeated"] = bool(body["repeated"])
        if found is None:
            raise ValueError("no such attempt")
        path = os.path.join(_campaign_dir(settings, campaign_id), "attempts.jsonl")
        tmp = path + ".tmp"
        with open(tmp, "w") as f:
            for a in attempts:
                f.write(json.dumps(a) + "\n")
        os.replace(tmp, path)
        return found


def trace_path(settings, campaign_id: str, name: str) -> str:
    if name != os.path.basename(name) or not name.endswith(".csv"):
        raise ValueError("no such trace")
    path = os.path.join(_campaign_dir(settings, campaign_id), "traces", name)
    if not os.path.isfile(path):
        raise ValueError("no such trace")
    return path


# ----- cards ------------------------------------------------------------------------


def card_key(test: str, finger: str, current_ma: float) -> str:
    return f"{test}:{finger}:{int(round(float(current_ma)))}"


def cards_of(plan: dict) -> list[dict]:
    out = []
    for test in plan["tests"]:
        for finger in test["fingers"]:
            for ma in plan["currents_ma"]:
                out.append({"test": test["key"], "finger": finger, "current_ma": int(ma)})
    for card in out:
        card["key"] = card_key(card["test"], card["finger"], card["current_ma"])
    return out


def verdict_of(attempt: dict) -> str | None:
    """Operator's effective verdict for an attempt ('pass', 'fail', or None if unjudged/excluded)."""
    if attempt.get("excluded"):
        return None
    v = attempt.get("override") if attempt.get("override") is not None else attempt.get("verdict")
    return v if v in ("pass", "fail") else None


def summarize(campaign: dict, attempts: list[dict]) -> dict[str, dict]:
    """Per card: attempt counts, heaviest passed weight, lightest failed weight
    above it, unjudged count, last tried weight, and force/torque. A card
    whose test takes a reading (scale reading or slip weight) reports the highest one."""
    plan = campaign["plan"]
    out: dict[str, dict] = {}
    tests_by_key = {t["key"]: t for t in plan["tests"]}
    for card in cards_of(plan):
        all_mine = [a for a in attempts if a.get("card") == card["key"]]
        active = [a for a in all_mine if not a.get("excluded")]
        passes = [a for a in active if verdict_of(a) == "pass"]
        fails = [a for a in active if verdict_of(a) == "fail"]
        unjudged = sum(1 for a in active if verdict_of(a) is None)

        best_pass = max(passes, key=lambda a: float(a["weight_g"])) if passes else None
        max_pass = float(best_pass["weight_g"]) if best_pass is not None else None
        fails_above = [
            float(a["weight_g"]) for a in fails
            if max_pass is None or float(a["weight_g"]) > max_pass
        ]
        min_fail = min(fails_above) if fails_above else None
        last_weight_g = float(active[-1]["weight_g"]) if active else None

        marked = campaign.get("marked", {}).get(card["key"])
        pair_key = f"{card['test']}:{card['finger']}"
        lever = plan.get("levers_mm", {}).get(pair_key)
        tip_lever = plan.get("tip_levers_mm", {}).get(pair_key)
        test_def = tests_by_key.get(card["test"]) or {}
        is_multi = bool(test_def.get("motion"))
        no_weight = bool(test_def.get("no_weight"))
        reading_unit = test_def.get("reading_unit")
        # Without a weight or a reading the card's result is the verdict itself: passed once, or only failed.
        result = None
        if no_weight:
            max_pass = min_fail = last_weight_g = None
            if reading_unit:
                read = [a for a in active if a.get("measured_n") is not None]
                unjudged = len(active) - len(read)
                best_pass = max(read, key=lambda a: float(a["measured_n"])) if read else None
            else:
                result = "pass" if passes else "fail" if fails else None

        weight_force_n = max_pass / 1000.0 * G if max_pass is not None else None
        torque = (
            weight_force_n * float(lever) / 1000.0
            if (not is_multi and weight_force_n is not None and lever not in (None, "", 0))
            else None
        )
        # If both attachment lever and fingertip lever are given, derive fingertip N from torque / tip_lever;
        # otherwise force_n is the direct weight force (m * g).
        if torque is not None and tip_lever not in (None, "", 0):
            force_n = torque / (float(tip_lever) / 1000.0)
        else:
            force_n = weight_force_n
        if reading_unit and best_pass is not None:
            force_n = float(best_pass["measured_n"])
        # The best reading is a weight that was held until a hot motor ended the hold.
        heat_limited = bool(reading_unit and best_pass and best_pass.get("heat_fail"))
        state = (
            "skipped" if marked == "skipped"
            else "done" if marked == "done"
            else "part" if all_mine
            else "todo"
        )
        out[card["key"]] = {
            **card,
            "state": state,
            "is_multi": is_multi,
            "no_weight": no_weight,
            "reading_unit": reading_unit,
            "until_release": bool(test_def.get("until_release")),
            "reading_g": best_pass.get("measured_g") if reading_unit and best_pass else None,
            "heat_limited": heat_limited,
            "heat_after_s": best_pass.get("held_s") if heat_limited else None,
            "result": result,
            "attempts": len(all_mine),
            "unjudged": unjudged,
            "max_pass_g": max_pass,
            "min_fail_g": min_fail,
            "last_weight_g": last_weight_g,
            "best_current_ma": best_pass.get("hold_current_ma") if best_pass else None,
            "best_peak_current_ma": best_pass.get("peak_current_ma") if best_pass else None,
            "best_temp_c": (
                best_pass.get("end_temp_c") or best_pass.get("start_temp_c")
                if best_pass else None
            ),
            "weight_force_n": None if weight_force_n is None else round(weight_force_n, 3),
            "force_n": None if force_n is None else round(force_n, 3),
            "torque_nm": None if torque is None else round(torque, 4),
            "lever_mm": lever,
            "tip_lever_mm": tip_lever,
        }
    return out


def campaign_view(settings, campaign_id: str) -> dict:
    campaign = load_campaign(settings, campaign_id)
    attempts = read_attempts(settings, campaign_id)
    cards = summarize(campaign, attempts)
    return {
        "campaign": campaign,
        "attempts": attempts,
        "cards": cards,
        "pinch_calc": pinch_estimates(campaign, cards, attempts),
        "manual_tests": MANUAL_TESTS,
    }


def summary_csv(settings, campaign_id: str) -> str:
    view = campaign_view(settings, campaign_id)
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow([
        "test", "finger", "current_limit_mA", "state", "attempts",
        "max_lifted_g", "lightest_failed_g", "hold_current_mA", "peak_current_mA",
        "motor_temp_C", "weight_force_N", "fingertip_or_net_force_N",
        "lever_mm", "tip_lever_mm", "joint_torque_Nm", "result", "reading_g",
        "heat_fail_after_s",
    ])
    for card in view["cards"].values():
        w.writerow([
            card["test"], card["finger"], card["current_ma"], card["state"],
            card["attempts"], card["max_pass_g"], card["min_fail_g"],
            card["best_current_ma"], card["best_peak_current_ma"], card["best_temp_c"],
            card["weight_force_n"], card["force_n"],
            card["lever_mm"], card["tip_lever_mm"], card["torque_nm"],
            {"pass": "crushed", "fail": "not crushed"}.get(card["result"], ""),
            card["reading_g"],
            (card["heat_after_s"] if card["heat_after_s"] is not None else "yes")
            if card["heat_limited"] else "",
        ])
    for row in view["pinch_calc"]:
        scaled = row["scaled_n"] is not None
        force = row["scaled_n"] if scaled else row["pinch_n"]
        if force is not None:
            w.writerow([
                "pinch_estimate", row["finger"], row["current_ma"],
                "scaled to index check" if scaled else "calculated", "",
                "", "", "", "", "", "", force, "", "", "", "", "", "",
            ])
    for test in MANUAL_TESTS:
        entry = view["campaign"]["manual"].get(test["key"]) or {}
        if entry.get("value") is not None or entry.get("note"):
            w.writerow([
                test["key"], "hand", entry.get("current_ma"), "manual", "",
                "", "", "", "", "", "",
                entry.get("value") if test["unit"] == "N" else None, "", "", "", "", "", "",
            ])
    return buf.getvalue()


# ----- test motion resolution -------------------------------------------------------

ANGLE_PRESETS = ("custom", "rom_min", "rom_max", "zero", "neutral")
POSE_MODES = ("rest", "target", "rom_min", "rom_max", "zero", "neutral")


def _clamp_rom(val: float, rom: tuple[float, float] | list[float]) -> float:
    return max(float(rom[0]), min(float(rom[1]), float(val)))


def _preset_angle(
    preset: str | None,
    custom_val: float,
    rom: tuple[float, float] | list[float],
    neutral_val: float,
) -> float:
    if preset == "rom_min":
        return float(rom[0])
    if preset == "rom_max":
        return float(rom[1])
    if preset == "zero":
        return _clamp_rom(0.0, rom)
    if preset == "neutral":
        return _clamp_rom(neutral_val, rom)
    return float(custom_val)


def _finger_joints(finger: str, config, also: tuple | list = ()) -> list[str]:
    """All joints belonging to ``finger`` (or every joint on the hand for
    ``hand``), plus the joints in ``also`` that a grasp with this finger moves."""
    if finger == "hand":
        return list(config.joint_ids)
    prefix = f"{finger}_"
    matched = [j for j in config.joint_ids if j.startswith(prefix) or j in also]
    return matched if matched else list(config.joint_ids)


def _resolve_card_motion(
    test: dict, finger: str, config, params: dict, end_margin: float = 0.0
) -> tuple[dict[str, tuple[float, float]], dict[str, float], dict[str, int], str]:
    """Resolve ``(motion, posture, motors_by_joint, primary_joint)`` for a card.

    ``motion`` maps each active joint to ``(from_deg, to_deg)``.
    ``motors_by_joint`` maps each active joint to its positive physical bus ID.
    ``end_margin`` narrows a single-joint test's range at both ends.
    """
    from orca_ui.hand.service import ServiceError

    roms = config.joint_roms_dict
    neutral_map = getattr(config, "neutral_position", None) or {}
    joint_set = set(config.joint_ids)
    from_preset = params.get("from_preset", test.get("from_preset"))
    to_preset = params.get("to_preset", test.get("to_preset"))
    if from_preset is not None and from_preset not in ANGLE_PRESETS:
        raise ServiceError(f"unknown from_preset {from_preset}")
    if to_preset is not None and to_preset not in ANGLE_PRESETS:
        raise ServiceError(f"unknown to_preset {to_preset}")

    variant = (test.get("by_finger") or {}).get(finger) or {}
    raw_posture: dict[str, float | str] = {}
    for k, v in {**(test.get("posture") or {}), **(variant.get("posture") or {})}.items():
        jk = k.replace("{f}", finger)
        raw_posture[jk] = "neutral" if v == "neutral" else float(v)

    def _posture_deg(j_name: str, val: float | str) -> float:
        target_val = float(neutral_map.get(j_name, 0.0)) if val == "neutral" else float(val)
        return _clamp_rom(target_val, roms[j_name])

    if test.get("motion"):
        raw_motion = {
            k.replace("{f}", finger): (float(v[0]), float(v[1]))
            for k, v in (variant.get("motion") or test["motion"]).items()
        }
        # Allow whole-hand presets to run on partial hands by filtering to available joints.
        motion: dict[str, tuple[float, float]] = {}
        for j, (lo_c, hi_c) in raw_motion.items():
            if j in joint_set:
                rom = roms[j]
                n_val = float(neutral_map.get(j, 0.0))
                lo = _preset_angle(from_preset, lo_c, rom, n_val)
                hi = _preset_angle(to_preset, hi_c, rom, n_val)
                motion[j] = (_clamp_rom(lo, rom), _clamp_rom(hi, rom))
        if not motion:
            raise ServiceError(f"this hand has none of the joints for {test['key']}")
        posture = {
            j: _posture_deg(j, v)
            for j, v in raw_posture.items()
            if j in joint_set and j not in motion
        }
        primary = next(iter(motion))
    else:
        joint = str(test["joint"]).replace("{f}", finger)
        if joint not in joint_set:
            raise ServiceError(f"this hand has no joint {joint}")
        unknown = [j for j in raw_posture if j not in joint_set]
        if unknown:
            raise ServiceError(f"this hand has no joint {', '.join(unknown)}")
        rom = (float(roms[joint][0]) + end_margin, float(roms[joint][1]) - end_margin)
        n_val = float(neutral_map.get(joint, 0.0))
        lo_raw = float(params.get("from_deg", test["from_deg"]))
        hi_raw = float(params.get("to_deg", test["to_deg"]))
        lo = _preset_angle(
            from_preset if "from_deg" not in params else None, lo_raw, rom, n_val
        )
        hi = _preset_angle(
            to_preset if "to_deg" not in params else None, hi_raw, rom, n_val
        )
        if not (rom[0] <= lo <= rom[1] and rom[0] <= hi <= rom[1]):
            raise ServiceError(
                f"{joint}: {lo:g}..{hi:g}° is outside its range {rom[0]:g}..{rom[1]:g}°"
                + (f" ({end_margin:g}° off each end stop: this motor has no current limit)"
                   if end_margin else "")
            )
        motion = {joint: (lo, hi)}
        posture = {j: _posture_deg(j, v) for j, v in raw_posture.items()}
        primary = joint

    motors: dict[str, int] = {}
    for j in motion:
        raw_m = config.joint_to_motor_map.get(j)
        if raw_m is None:
            raise ServiceError(f"{j} has no motor")
        motors[j] = abs(int(raw_m))

    return motion, posture, motors, primary


# ----- one lift / grasp attempt -----------------------------------------------------


class StrengthLiftOperation(Operation):
    """One attempt on one card: move to rest posture, raise the tested motor(s)
    to the card's current ceiling, drive from rest to target, hold while
    streaming & recording position/current/temperature (until hold_s elapses or
    the operator sends 'pass' / 'fail' / 'lower'), lower gently, restore base
    current on all motors, and append the attempt."""

    kind = "strength_lift"
    control_source = ControlSource.OPERATION

    def __init__(self, params: dict):
        super().__init__(params)
        self._end_hold_event = threading.Event()
        self._user_verdict: str | None = None

    def handle_input(self, value: str) -> bool:
        cmd = value.strip().lower()
        if cmd in ("pass", "fail"):
            self._user_verdict = cmd
            self._end_hold_event.set()
            return True
        if cmd == "lower":
            self._end_hold_event.set()
            return True
        return False

    @classmethod
    def validate(cls, service, params: dict) -> dict:
        from orca_ui.hand.service import ServiceError

        session = service.session
        if session is None or not session.caps.motors:
            raise ServiceError("no hand connected", status_code=503)
        if not service.supervisor.status().torque_enabled:
            raise ServiceError("torque is off — enable it first", status_code=409)
        if not getattr(session.hand, "calibrated", False):
            raise ServiceError("calibrate the hand first", status_code=409)
        try:
            campaign = load_campaign(service.settings, str(params.get("campaign")))
        except (OSError, ValueError):
            raise ServiceError("no such campaign", status_code=404)
        plan = campaign["plan"]
        cards = {c["key"]: c for c in cards_of(plan)}
        card = cards.get(str(params.get("card")))
        if card is None:
            raise ServiceError("no such card in this campaign")
        test = next((t for t in plan["tests"] if t["key"] == card["test"]), None)
        if test is None:
            raise ServiceError("no such test in this campaign")

        config = session.hand.config
        end_margin = 0.0
        if not test.get("motion"):
            raw_m = config.joint_to_motor_map.get(str(test["joint"]).replace("{f}", card["finger"]))
            if raw_m is not None and not service.motor_has_current_limit(abs(int(raw_m))):
                end_margin = UNCAPPED_END_MARGIN_DEG
        motion, posture, motors, primary = _resolve_card_motion(
            test, card["finger"], config, params, end_margin
        )

        pose_only = params.get("pose_only") or ("rest" if params.get("rest_only") else None)
        if pose_only is not None and pose_only not in POSE_MODES:
            raise ServiceError(f"pose_only must be one of {', '.join(POSE_MODES)}")
        is_pose_move = pose_only is not None

        pose_targets: dict[str, float] | None = None
        if is_pose_move:
            roms = config.joint_roms_dict
            neutral_map = getattr(config, "neutral_position", None) or {}
            # A single-joint test in the whole-hand column moves only its own joints.
            pose_joints = (
                _finger_joints(card["finger"], config, also=(*motion, *posture))
                if test.get("motion") or card["finger"] != "hand"
                else [*motion, *(j for j in posture if j not in motion)]
            )
            if pose_only == "rest":
                pose_targets = {**posture, **{j: motion[j][0] for j in motion}}
            elif pose_only == "target":
                pose_targets = {**posture, **{j: motion[j][1] for j in motion}}
            elif pose_only == "rom_min":
                pose_targets = {**posture, **{j: float(roms[j][0]) + end_margin for j in motion}}
            elif pose_only == "rom_max":
                pose_targets = {**posture, **{j: float(roms[j][1]) - end_margin for j in motion}}
            elif pose_only == "zero":
                pose_targets = {
                    j: _clamp_rom(
                        float(neutral_map.get(j, 0.0))
                        if j.endswith("_abd") and not j.startswith("thumb_")
                        else 0.0,
                        roms[j],
                    )
                    for j in pose_joints
                }
            elif pose_only == "neutral":
                pose_targets = {
                    j: _clamp_rom(float(neutral_map.get(j, 0.0)), roms[j])
                    for j in pose_joints
                }

        # A motor held off for heat does not move: refuse, so a lift that
        # could not happen is never recorded as a failed weight.
        off = service.motors_off_for_heat()
        for joint in (pose_targets if is_pose_move else [*motion, *posture]):
            raw_m = config.joint_to_motor_map.get(joint)
            if raw_m is not None and abs(int(raw_m)) in off:
                m = abs(int(raw_m))
                raise ServiceError(f"motor {m} ({joint}) {off[m]} — wait until it drives again",
                                   status_code=409)

        current = float(card["current_ma"])
        if not 50 <= current <= MAX_CURRENT_MA:
            raise ServiceError(f"current must be 50..{MAX_CURRENT_MA} mA")
        if current > HIGH_CURRENT_MA and not is_pose_move and not params.get("confirm_high_current"):
            raise ServiceError(
                f"{current:g} mA is above {HIGH_CURRENT_MA} mA — confirm the high current",
                status_code=409,
            )
        try:
            weight = (
                0.0 if test.get("no_weight")
                else float(params.get("weight_g", 0 if is_pose_move else None))
            )
        except (TypeError, ValueError):
            raise ServiceError("weight_g must be a number of grams")
        if not 0 <= weight <= 50000:
            raise ServiceError("weight_g must be 0..50000 g")

        repeat_of = params.get("repeat_of") or None
        if repeat_of is not None:
            earlier = next(
                (a for a in read_attempts(service.settings, campaign["id"]) if a["id"] == repeat_of),
                None,
            )
            if earlier is None or earlier.get("card") != card["key"]:
                raise ServiceError("the attempt to repeat is not on this card")

        base = service.max_current
        if base is None:
            raise ServiceError("the console's current ceiling is not known yet", status_code=409)

        until_release = bool(test.get("until_release"))
        hold_s = float(params.get("hold_s", plan.get("hold_s", 5.0)))
        if until_release:
            hold_s = RELEASE_HOLD_MAX_S
        elif not 0.5 <= hold_s <= 60.0:
            raise ServiceError("hold_s must be 0.5..60 s")

        dwell_s = float(params.get("dwell_s", plan.get("dwell_s", 0.5)))
        if not 0.0 <= dwell_s <= 30.0:
            raise ServiceError("dwell_s must be 0..30 s")

        try:
            reps = int(params.get("reps", 1))
        except (TypeError, ValueError):
            raise ServiceError("reps must be an integer")
        if not 1 <= reps <= 1000:
            raise ServiceError("reps must be 1..1000")
        if until_release:
            reps = 1

        lo_p, hi_p = motion[primary]
        return {
            "campaign": campaign["id"],
            "card": card["key"],
            "test": card["test"],
            "finger": card["finger"],
            "joint": primary,
            "motor": int(motors[primary]),
            "motion": {j: [lo, hi] for j, (lo, hi) in motion.items()},
            "motors": motors,
            "posture": posture,
            "from_deg": lo_p,
            "to_deg": hi_p,
            "current_ma": current,
            "current_limited": all(service.motor_has_current_limit(m) for m in motors.values()),
            "base_ma": float(base),
            "weight_g": weight,
            "no_weight": bool(test.get("no_weight")),
            "reading_unit": test.get("reading_unit"),
            "until_release": until_release,
            "hold_s": hold_s,
            "dwell_s": dwell_s,
            "reps": reps,
            "speed_deg_s": float(plan.get("speed_deg_s", 25.0)),
            "confirm_high_current": bool(params.get("confirm_high_current")),
            "rest_only": pose_only == "rest",
            "pose_only": pose_only,
            "pose_targets": pose_targets,
            "repeat_of": repeat_of,
        }

    def run(self, ctx: OpContext) -> dict:
        from orca_ui.hand.service import _bus_fence

        p = self.params
        service = ctx.service
        session = service.session
        hand = session.hand
        motion: dict[str, list[float]] = p["motion"]
        motors_map: dict[str, int] = {j: int(m) for j, m in p["motors"].items()}
        active_joints = list(motion.keys())
        active_motors = sorted(set(motors_map.values()))
        is_multi = len(active_joints) > 1
        primary_joint = p["joint"]
        primary_motor = p["motor"]

        started = datetime.now()
        attempt_id = f"{started:%Y%m%d-%H%M%S}-{uuid.uuid4().hex[:6]}"
        trace_name = f"{attempt_id}.csv"
        trace: list[tuple] = []
        t0 = time.monotonic()

        # Per-joint accumulators across lift & hold
        joint_start_deg: dict[str, float] = {}
        motor_start_deg: dict[str, float] = {}
        joint_reached_deg: dict[str, float] = {}
        joint_hold_samples: dict[str, list[float]] = {j: [] for j in active_joints}
        motor_hold_pos_samples: dict[int, list[float]] = {m: [] for m in active_motors}
        motor_hold_cur_samples: dict[int, list[float]] = {m: [] for m in active_motors}
        motor_peak_cur_ma: dict[int, float] = {m: 0.0 for m in active_motors}
        start_temps: dict[int, float] = {}
        end_temps: dict[int, float] = {}

        held_s: float | None = None
        heat_fail = False
        total_reps = int(p.get("reps", 1))
        current_rep = 0
        reps_completed = 0

        self._live = {
            "phase": "posture",
            "joint": primary_joint if not is_multi else f"{len(active_joints)} joints",
            "motor": primary_motor,
            "is_multi": is_multi,
            "rep": 0,
            "reps": total_reps,
            "target_deg": p["from_deg"],
            "angle_deg": None,
            "motor_deg": None,
            "live_current_ma": None,
            "peak_current_ma": 0.0,
            "temp_c": None,
            "hold_remaining_s": None,
            "current_ma": p["current_ma"],
            "weight_g": p["weight_g"],
        }

        def read_bus_snapshot() -> tuple[dict[str, float], dict[int, float], dict[int, float]]:
            """Return (joint_angles_deg, motor_positions_deg, motor_currents_ma) from one read."""
            measured = session.measured_joints() or {}
            try:
                with _bus_fence(hand):
                    est, raw = session.motor_state_snapshot()
            except Exception:
                logger.debug("strength: motor_state_snapshot failed", exc_info=True)
                est, raw = None, None
            joints_deg: dict[str, float] = {}
            source = measured if measured else (est or {})
            for j in active_joints:
                if j in source and source[j] is not None:
                    joints_deg[j] = float(source[j])
            pos_deg = {int(k): float(v) for k, v in ((raw or {}).get("positions") or {}).items()}
            cur_ma = {int(k): float(v) for k, v in ((raw or {}).get("currents") or {}).items()}
            return joints_deg, pos_deg, cur_ma

        def sample(targets: dict[str, float], phase: str, hold_rem: float | None = None) -> dict[str, float]:
            joints_deg, pos_deg, cur_ma = read_bus_snapshot()
            t_rel = round(time.monotonic() - t0, 3)

            if phase in ("lift", "hold"):
                for j in active_joints:
                    a = joints_deg.get(j)
                    if a is not None:
                        lo, hi = motion[j]
                        if j not in joint_reached_deg:
                            joint_reached_deg[j] = a
                        elif hi >= lo:
                            joint_reached_deg[j] = max(joint_reached_deg[j], a)
                        else:
                            joint_reached_deg[j] = min(joint_reached_deg[j], a)
                for m in active_motors:
                    if m in cur_ma:
                        motor_peak_cur_ma[m] = max(motor_peak_cur_ma[m], abs(cur_ma[m]))

            if phase == "hold":
                for j in active_joints:
                    if j in joints_deg:
                        joint_hold_samples[j].append(joints_deg[j])
                for m in active_motors:
                    if m in pos_deg:
                        motor_hold_pos_samples[m].append(pos_deg[m])
                    if m in cur_ma:
                        motor_hold_cur_samples[m].append(abs(cur_ma[m]))

            if not is_multi:
                tgt_val = round(targets[primary_joint], 2)
                ang_val = round(joints_deg[primary_joint], 2) if primary_joint in joints_deg else None
                mot_val = round(pos_deg[primary_motor], 2) if primary_motor in pos_deg else None
                cur_signed = round(cur_ma[primary_motor], 1) if primary_motor in cur_ma else None
                cur_abs = abs(cur_signed) if cur_signed is not None else None
                peak_val = round(motor_peak_cur_ma[primary_motor], 1)
                trace.append((t_rel, current_rep, phase, tgt_val, ang_val, mot_val, cur_signed))
            else:
                tgt_val = round(sum(targets[j] for j in active_joints) / len(active_joints), 2)
                ang_list = [joints_deg[j] for j in active_joints if j in joints_deg]
                ang_val = round(sum(ang_list) / len(ang_list), 2) if ang_list else None
                mot_val = round(pos_deg[primary_motor], 2) if primary_motor in pos_deg else None
                abs_curs = [abs(cur_ma[m]) for m in active_motors if m in cur_ma]
                cur_abs = round(sum(abs_curs), 1) if abs_curs else None
                peak_val = round(sum(motor_peak_cur_ma.values()), 1)
                row = [t_rel, current_rep, phase, tgt_val, ang_val, cur_abs]
                for j in active_joints:
                    row.append(round(joints_deg[j], 2) if j in joints_deg else None)
                    m = motors_map[j]
                    row.append(round(cur_ma[m], 1) if m in cur_ma else None)
                trace.append(tuple(row))

            self._live.update(
                phase=phase,
                rep=current_rep,
                reps=total_reps,
                target_deg=round(tgt_val, 1),
                angle_deg=None if ang_val is None else round(ang_val, 1),
                motor_deg=None if mot_val is None else round(mot_val, 1),
                live_current_ma=None if cur_abs is None else round(cur_abs, 1),
                peak_current_ma=peak_val,
                hold_remaining_s=None if hold_rem is None else round(max(0.0, hold_rem), 1),
            )
            ctx.set_extra(dict(self._live))
            return joints_deg

        def glide_multi(
            starts: dict[str, float],
            ends: dict[str, float],
            phase: str,
            check_stop: bool = True,
            stop_on_user_finish: bool = False,
        ) -> None:
            max_span = max((abs(ends[j] - starts[j]) for j in active_joints), default=0.0)
            n = max(1, int(max_span / p["speed_deg_s"] * SAMPLE_HZ))
            for i in range(1, n + 1):
                if check_stop:
                    ctx.check_stop()
                if stop_on_user_finish and self._end_hold_event.is_set():
                    break
                frac = i / n
                targets = {j: starts[j] + (ends[j] - starts[j]) * frac for j in active_joints}
                service.set_targets(targets, source=ControlSource.OPERATION)
                sample(targets, phase)
                if check_stop:
                    ctx.sleep(1.0 / SAMPLE_HZ)
                else:
                    time.sleep(1.0 / SAMPLE_HZ)

        def read_end_temps() -> None:
            try:
                with _bus_fence(hand):
                    raw_end_temps = hand.get_motor_temp(as_dict=True) or {}
                for m in active_motors:
                    if raw_end_temps.get(m) is not None:
                        end_temps[m] = float(raw_end_temps[m])
                if end_temps:
                    self._live["temp_c"] = max(end_temps.values())
            except Exception:
                logger.debug("strength: temperature read failed", exc_info=True)

        # Direct non-logged positioning move (rest, target, rom_min, rom_max, zero, neutral)
        if p["pose_only"]:
            pose_name = p["pose_only"]
            pose_targets: dict[str, float] = p["pose_targets"] or {}
            cur_pose = service.current_pose()
            starts = {j: float(cur_pose.get(j, val)) for j, val in pose_targets.items()}
            move_speed = max(p["speed_deg_s"], 45.0)
            max_span = max((abs(pose_targets[j] - starts[j]) for j in pose_targets), default=0.0)
            n = max(1, int(max_span / move_speed * SAMPLE_HZ))
            ctx.set_phase("posture", f"moving to {pose_name.replace('_', ' ')}")
            for i in range(1, n + 1):
                ctx.check_stop()
                frac = i / n
                step_t = {j: starts[j] + (pose_targets[j] - starts[j]) * frac for j in pose_targets}
                service.set_targets(step_t, source=ControlSource.OPERATION)
                joints_deg, _, cur_ma = read_bus_snapshot()
                ang = joints_deg.get(primary_joint)
                tgt = step_t.get(primary_joint, p["from_deg"])
                cur = abs(cur_ma[primary_motor]) if primary_motor in cur_ma else None
                self._live.update(
                    phase="posture",
                    target_deg=round(tgt, 1),
                    angle_deg=None if ang is None else round(ang, 1),
                    live_current_ma=None if cur is None else round(cur, 1),
                )
                ctx.set_extra(dict(self._live))
                ctx.sleep(1.0 / SAMPLE_HZ)
            ctx.sleep(0.15)
            self._live["phase"] = "rest"
            ctx.set_extra(dict(self._live))
            ctx.log(f"Moved to {pose_name.replace('_', ' ')}")
            return {"rest": True, "pose": pose_name, "card": p["card"]}

        # 1) Move to rest posture at the console's own current.
        from_targets = {j: motion[j][0] for j in active_joints}
        to_targets = {j: motion[j][1] for j in active_joints}
        label_rest = f"{primary_joint} to {p['from_deg']:g}°" if not is_multi else "hand to rest posture"
        ctx.set_phase("posture", label_rest)
        cur_pose = service.current_pose()
        if p["posture"]:
            service.set_targets(dict(p["posture"]), source=ControlSource.OPERATION)
        initial_starts = {j: float(cur_pose.get(j, from_targets[j])) for j in active_joints}
        glide_multi(initial_starts, from_targets, "posture")

        settle_s = min(0.6, max(0.15, p["hold_s"] * 0.25))
        end_settle = time.monotonic() + settle_s
        last_joints: dict[str, float] = {}
        while time.monotonic() < end_settle:
            ctx.check_stop()
            last_joints = sample(from_targets, "posture")
            ctx.sleep(1.0 / SAMPLE_HZ)

        # Snapshot start positions & temperatures right before raising current
        snap_j, snap_m, _ = read_bus_snapshot()
        for j in active_joints:
            if j in snap_j:
                joint_start_deg[j] = snap_j[j]
            elif j in last_joints:
                joint_start_deg[j] = last_joints[j]
        for m in active_motors:
            if m in snap_m:
                motor_start_deg[m] = snap_m[m]

        with _bus_fence(hand):
            raw_temps = hand.get_motor_temp(as_dict=True) or {}
        servo_gains_by_motor: dict[int, dict[str, int | None]] = {}
        try:
            with _bus_fence(hand):
                raw_gains = hand.get_servo_gains() or {}
            for m in active_motors:
                g_entry = raw_gains.get(m)
                if g_entry is not None:
                    servo_gains_by_motor[m] = {
                        "kp": g_entry.kp,
                        "ki": g_entry.ki,
                        "kd": g_entry.kd,
                    }
        except Exception:
            logger.debug("strength: servo gains read skipped", exc_info=True)
        for m in active_motors:
            t_val = raw_temps.get(m)
            if t_val is not None:
                start_temps[m] = float(t_val)
                if float(t_val) > MAX_START_TEMP_C:
                    raise RuntimeError(
                        f"motor {m} is at {float(t_val):.0f} °C — let it cool below "
                        f"{MAX_START_TEMP_C:.0f} °C first"
                    )
        max_start_temp = max(start_temps.values()) if start_temps else None
        self._live["temp_c"] = max_start_temp

        # 2) Raise tested motor(s) to the card's current, lift, and hold
        ids = [int(m) for m in hand.config.motor_ids]
        active_motor_set = set(active_motors)
        raised = [p["current_ma"] if m in active_motor_set else p["base_ma"] for m in ids]

        try:
            with _bus_fence(hand):
                hand.set_max_current(raised)
            motor_desc = f"motor {primary_motor}" if not is_multi else f"motors {','.join(map(str, active_motors))}"
            rep_note = f" × {total_reps} reps" if total_reps > 1 else ""
            load_note = (
                "weight added by hand" if p["until_release"]
                else "no weight" if p["no_weight"]
                else f"{p['weight_g']:g} g"
            )
            at = f"at {p['current_ma']:g} mA" if p["current_limited"] else "at full output (no current limit)"
            ctx.log(f"{p['card']}: {motor_desc} {at}, {load_note}{rep_note}")

            lift_detail = (
                f"{p['from_deg']:g}° → {p['to_deg']:g}°"
                if not is_multi else f"closing {len(active_joints)} joints"
            )
            already_at_rest = False
            for rep_idx in range(1, total_reps + 1):
                if self._end_hold_event.is_set():
                    break
                current_rep = rep_idx
                rep_prefix = f"rep {rep_idx}/{total_reps} · " if total_reps > 1 else ""

                ctx.set_phase("lift", f"{rep_prefix}{lift_detail}")
                cur_now = service.current_pose()
                lift_starts = {j: float(cur_now.get(j, from_targets[j])) for j in active_joints}
                glide_multi(lift_starts, to_targets, "lift", stop_on_user_finish=True)
                already_at_rest = False

                if self._end_hold_event.is_set():
                    break

                # Always hold so the operator can observe the lift and telemetry is captured
                ctx.set_phase(
                    "hold",
                    "holding until you press Open" if p["until_release"]
                    else f"{rep_prefix}holding {p['hold_s']:g} s",
                )
                hold_start = time.monotonic()
                hold_end = hold_start + p["hold_s"]
                next_temp_check = hold_start + TEMP_CHECK_S
                while True:
                    ctx.check_stop()
                    now = time.monotonic()
                    rem = hold_end - now
                    if self._end_hold_event.is_set():
                        break
                    if rem <= 0:
                        if p["until_release"]:
                            ctx.log(f"Opened by itself after {p['hold_s'] / 60:g} min")
                        break
                    if p["until_release"] and now >= next_temp_check:
                        next_temp_check = now + TEMP_CHECK_S
                        read_end_temps()
                        hot_m = next(
                            (m for m, t in end_temps.items() if t >= RELEASE_HOLD_MAX_TEMP_C), None
                        )
                        if hot_m is not None:
                            heat_fail = True
                            ctx.log(
                                f"Opened by itself: motor {hot_m} reached {end_temps[hot_m]:.0f} °C "
                                f"after {now - hold_start:.0f} s"
                            )
                            break
                    sample(to_targets, "hold", hold_rem=rem)
                    if self._end_hold_event.wait(timeout=min(1.0 / SAMPLE_HZ, max(0.005, rem))):
                        break
                held_s = round(time.monotonic() - hold_start, 1)

                reps_completed = rep_idx

                read_end_temps()

                if self._end_hold_event.is_set():
                    break

                if rep_idx < total_reps:
                    hot_m = next((m for m, t in end_temps.items() if t >= 70.0), None)
                    if hot_m is not None:
                        ctx.log(
                            f"Stopped after rep {rep_idx}/{total_reps}: motor {hot_m} reached "
                            f"{end_temps[hot_m]:.0f} °C"
                        )
                        break

                    ctx.set_phase("lower", f"{rep_prefix}lowering to rest")
                    cur_now = service.current_pose()
                    lower_starts = {j: float(cur_now.get(j, to_targets[j])) for j in active_joints}
                    glide_multi(lower_starts, from_targets, "lower", stop_on_user_finish=True)
                    already_at_rest = not self._end_hold_event.is_set()

                    if p["dwell_s"] > 0 and not self._end_hold_event.is_set():
                        ctx.set_phase("dwell", f"{rep_prefix}resting {p['dwell_s']:g} s")
                        dwell_end = time.monotonic() + p["dwell_s"]
                        while True:
                            ctx.check_stop()
                            rem_d = dwell_end - time.monotonic()
                            if rem_d <= 0 or self._end_hold_event.is_set():
                                break
                            sample(from_targets, "dwell")
                            if self._end_hold_event.wait(timeout=min(1.0 / SAMPLE_HZ, max(0.005, rem_d))):
                                break
        finally:
            # Lower gently at the raised current so the weight is never dropped,
            # then restore base_ma on every motor unconditionally.
            try:
                if not locals().get("already_at_rest", False):
                    ctx.set_phase("lower", "lowering to rest")
                    cur_now = service.current_pose()
                    lower_starts = {j: float(cur_now.get(j, to_targets[j])) for j in active_joints}
                    glide_multi(lower_starts, from_targets, "lower", check_stop=False)
            except Exception:
                logger.debug("strength: lowering skipped", exc_info=True)
            try:
                with _bus_fence(hand):
                    hand.set_max_current(p["base_ma"])
                ctx.log(f"current back at {p['base_ma']:g} mA on every motor")
            except Exception:
                logger.exception("strength: restoring the current ceiling failed")
                ctx.log(f"could not restore {p['base_ma']:g} mA — check max current before going on")
            self._write_trace(service.settings, trace_name, trace, active_joints, is_multi)

        # Summarize telemetry across active joint(s) and motor(s)
        def _mean(vals: list[float]) -> float | None:
            return round(sum(vals) / len(vals), 2) if vals else None

        if not is_multi:
            j = primary_joint
            m = primary_motor
            h_angles = joint_hold_samples[j]
            h_mpos = motor_hold_pos_samples[m]
            h_mcur = motor_hold_cur_samples[m]
            start_deg_val = round(joint_start_deg[j], 2) if j in joint_start_deg else None
            reached_val = round(joint_reached_deg[j], 2) if j in joint_reached_deg else None
            hold_min_val = round(min(h_angles), 2) if h_angles else None
            hold_mean_val = _mean(h_angles)
            motor_start_val = round(motor_start_deg[m], 2) if m in motor_start_deg else None
            motor_hold_val = _mean(h_mpos)
            hold_cur_val = round(sum(h_mcur) / len(h_mcur), 1) if h_mcur else None
            peak_cur_val = round(motor_peak_cur_ma[m], 1)
        else:
            starts_l = [joint_start_deg[j] for j in active_joints if j in joint_start_deg]
            reached_l = [joint_reached_deg[j] for j in active_joints if j in joint_reached_deg]
            hold_means = [_mean(joint_hold_samples[j]) for j in active_joints if joint_hold_samples[j]]
            hold_mins = [min(joint_hold_samples[j]) for j in active_joints if joint_hold_samples[j]]
            start_deg_val = _mean(starts_l)
            reached_val = _mean(reached_l)
            hold_mean_val = _mean([v for v in hold_means if v is not None])
            hold_min_val = round(min(hold_mins), 2) if hold_mins else None
            motor_start_val = round(motor_start_deg[primary_motor], 2) if primary_motor in motor_start_deg else None
            motor_hold_val = _mean(motor_hold_pos_samples[primary_motor])
            per_motor_hold = [
                sum(motor_hold_cur_samples[m]) / len(motor_hold_cur_samples[m])
                for m in active_motors if motor_hold_cur_samples[m]
            ]
            hold_cur_val = round(sum(per_motor_hold), 1) if per_motor_hold else None
            peak_cur_val = round(sum(motor_peak_cur_ma.values()), 1)

        max_end_temp = max(end_temps.values()) if end_temps else max_start_temp
        motors_summary = []
        for j in active_joints:
            m = motors_map[j]
            m_cur = motor_hold_cur_samples[m]
            j_hold = joint_hold_samples[j]
            motors_summary.append({
                "joint": j,
                "motor": m,
                "from_deg": round(motion[j][0], 1),
                "to_deg": round(motion[j][1], 1),
                "start_deg": round(joint_start_deg[j], 2) if j in joint_start_deg else None,
                "reached_deg": round(joint_reached_deg[j], 2) if j in joint_reached_deg else None,
                "hold_mean_deg": _mean(j_hold),
                "motor_hold_deg": _mean(motor_hold_pos_samples[m]),
                "hold_current_ma": round(sum(m_cur) / len(m_cur), 1) if m_cur else None,
                "peak_current_ma": round(motor_peak_cur_ma[m], 1),
                "start_temp_c": start_temps.get(m),
                "end_temp_c": end_temps.get(m, start_temps.get(m)),
                "servo_gains": servo_gains_by_motor.get(m),
            })

        verdict = self._user_verdict  # 'pass', 'fail', or None (awaiting operator click)
        attempt = {
            "id": attempt_id,
            "at": started.astimezone().isoformat(timespec="seconds"),
            "run_id": ctx.run_id,
            "card": p["card"],
            "test": p["test"],
            "finger": p["finger"],
            "joint": primary_joint if not is_multi else "hand",
            "motor": primary_motor,
            "is_multi": is_multi,
            "current_ma": p["current_ma"],
            "current_limited": p["current_limited"],
            "weight_g": p["weight_g"],
            "force_n": round(p["weight_g"] / 1000.0 * G, 3),
            "reps": total_reps,
            "reps_completed": reps_completed,
            "from_deg": p["from_deg"],
            "to_deg": p["to_deg"],
            "hold_s": p["hold_s"],
            "held_s": held_s,
            "heat_fail": heat_fail,
            "dwell_s": p["dwell_s"],
            "speed_deg_s": p["speed_deg_s"],
            "verdict": verdict,
            "override": verdict,
            "confirmed": verdict is not None,
            "measured_g": None,
            "measured_n": None,
            "start_deg": start_deg_val,
            "reached_deg": reached_val,
            "hold_min_deg": hold_min_val,
            "hold_mean_deg": hold_mean_val,
            "motor_start_deg": motor_start_val,
            "motor_hold_deg": motor_hold_val,
            "hold_current_ma": hold_cur_val,
            "peak_current_ma": peak_cur_val,
            "start_temp_c": max_start_temp,
            "end_temp_c": max_end_temp,
            "servo_gains": (
                servo_gains_by_motor.get(primary_motor)
                if not is_multi
                else {str(m): g for m, g in servo_gains_by_motor.items()} or None
            ),
            "motors_summary": motors_summary,
            "angle_source": "encoders" if session.measured_joints() else "motors",
            "note": "",
            "trace": trace_name,
            "repeat_of": p["repeat_of"],
        }
        if p["repeat_of"]:
            try:
                update_attempt(
                    service.settings, p["campaign"], p["repeat_of"],
                    {"excluded": True, "repeated": True},
                )
            except ValueError:
                logger.warning("strength: the repeated attempt %s is gone", p["repeat_of"])
        _append_attempt(service.settings, p["campaign"], attempt)

        if heat_fail:
            words = {None: f"failed due to heat after {held_s:.0f} s, enter the weight it held ({p['reading_unit']})"}
        elif p["until_release"]:
            words = {None: f"enter the weight it slipped at ({p['reading_unit']})"}
        elif p["reading_unit"]:
            words = {None: f"enter the scale reading ({p['reading_unit']})"}
        elif p["no_weight"]:
            words = {"pass": "CRUSHED", "fail": "NOT CRUSHED"}
        else:
            words = {"pass": "PASS (lifted)", "fail": "FAIL (not lifted)"}
        v_label = words.get(verdict, "awaiting your verdict")
        rep_summary = f" ({reps_completed}/{total_reps} reps)" if total_reps > 1 else ""
        ctx.log(
            ("hold" if p["until_release"] else "squeeze" if p["no_weight"] else f"{p['weight_g']:g} g")
            + f"{rep_summary} — {v_label}"
            + (f" · held {hold_mean_val:.1f}°" if hold_mean_val is not None else "")
            + (f" · {hold_cur_val:.0f} mA (peak {peak_cur_val:.0f} mA)" if hold_cur_val is not None else "")
            + (f" · {max_end_temp:.0f} °C" if max_end_temp is not None else "")
        )
        return {"attempt": attempt}

    def _write_trace(
        self, settings, name: str, trace: list[tuple], active_joints: list[str], is_multi: bool
    ) -> None:
        try:
            path = os.path.join(_campaign_dir(settings, self.params["campaign"]), "traces", name)
            with open(path, "w", newline="") as f:
                w = csv.writer(f)
                if not is_multi:
                    w.writerow(["t_s", "rep", "phase", "target_deg", "angle_deg", "motor_deg", "current_mA"])
                else:
                    header = ["t_s", "rep", "phase", "mean_target_deg", "mean_angle_deg", "total_current_mA"]
                    for j in active_joints:
                        header.extend([f"{j}_deg", f"{j}_mA"])
                    w.writerow(header)
                w.writerows(trace)
        except Exception:
            logger.exception("strength: trace not written")

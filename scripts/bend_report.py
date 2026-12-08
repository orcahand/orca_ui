"""Build the stand-alone analysis page of a bend campaign.

Reads a campaign folder of the bench's Bend tab (campaign.json and runs/) and
writes one self-contained HTML file that plots the friction a bend costs
against wrap angle and radius and fits the friction models to it. The page
needs neither the bench nor a network.

    python scripts/bend_report.py                 # newest campaign of the bench
    python scripts/bend_report.py CAMPAIGN_DIR    # that campaign
    python scripts/bend_report.py --out FILE      # write somewhere else
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import sys
from datetime import datetime

TEMPLATE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "bend_report.html")
BENCH_DIR = os.path.expanduser("~/.orca_ui/bench/orca-bench")
LIGHT_KG = 0.3  # below this the motor cannot feel the weight; such runs give its own drag
SPOOL_MM = 10.5


def bend_root() -> str:
    try:
        with open(os.path.join(BENCH_DIR, "bend.json")) as f:
            root = json.load(f).get("root")
        if root:
            return os.path.expanduser(root)
    except (OSError, ValueError):
        pass
    return os.path.join(BENCH_DIR, "bend")


def newest_campaign(root: str) -> str:
    best, best_time = None, -1.0
    for name in sorted(os.listdir(root)) if os.path.isdir(root) else []:
        folder = os.path.join(root, name)
        if name.startswith("_") or not os.path.isfile(os.path.join(folder, "campaign.json")):
            continue
        runs = os.path.join(folder, "runs")
        stamp = max((os.path.getmtime(os.path.join(runs, f)) for f in os.listdir(runs)), default=0.0) \
            if os.path.isdir(runs) else 0.0
        if stamp > best_time:
            best, best_time = folder, stamp
    if best is None:
        sys.exit(f"no campaign in {root}")
    return best


def number(text: str | None) -> float | None:
    try:
        return float(text) if text not in (None, "") else None
    except ValueError:
        return None


def cycle_rows(folder: str, files: list[str]) -> dict[str, list[dict]]:
    """The per-cycle rows of a run's CSVs, by motor id."""
    by_motor: dict[str, list[dict]] = {}
    for name in files:
        path = os.path.join(folder, name)
        if not os.path.isfile(path):
            continue
        with open(path, newline="") as f:
            for row in csv.DictReader(f):
                if row.get("event") == "cycle":
                    by_motor.setdefault(row["motor_id"], []).append(row)
    return by_motor


def lane_series(rows: list[dict]) -> dict:
    """What the motor took in each cycle: lifting, lowering and holding after either."""
    out = {"cycle": [], "up": [], "down": [], "top": [], "bot": [], "temp": []}
    for row in rows:
        cycle, up, top, bot = (number(row.get(k)) for k in ("cycle", "up_ma", "hold_top_ma", "hold_bottom_ma"))
        if cycle is None or up is None or top is None or bot is None:
            continue
        out["cycle"].append(int(cycle))
        out["up"].append(round(up, 2))
        out["down"].append(round(number(row.get("down_ma")) or 0.0, 2))
        out["top"].append(round(top, 2))
        out["bot"].append(round(bot, 2))
        out["temp"].append(number(row.get("temp_c")))
    return out


def load(campaign_dir: str) -> dict:
    with open(os.path.join(campaign_dir, "campaign.json")) as f:
        campaign = json.load(f)
    folder = os.path.join(campaign_dir, "runs")
    runs, drag = [], {}
    for name in sorted(os.listdir(folder)) if os.path.isdir(folder) else []:
        if not (name.startswith("bend-") and name.endswith(".json")):
            continue
        with open(os.path.join(folder, name)) as f:
            run = json.load(f)
        rows = cycle_rows(folder, run.get("files", []))
        lanes = []
        for lane in run.get("lanes", []):
            series = lane_series(rows.get(str(lane["motor_id"]), []))
            if lane["mass_kg"] < LIGHT_KG and len(series["cycle"]) >= 10:
                # Nothing to lift: what the motor takes is its own drag, either way round.
                turn = [(abs(u) + abs(d)) / 2 for u, d in zip(series["up"], series["down"])]
                drag.setdefault(lane["lane"], []).append(
                    {"ma": sum(turn) / len(turn), "speed": run["speed_deg_s"], "run": run["id"]})
            lanes.append({
                "lane": lane["lane"], "motor_id": lane["motor_id"], "mass_kg": lane["mass_kg"],
                "state": lane["state"], "lambda_ui": lane.get("lambda"), "why": lane.get("out_detail"),
                "tube": lane.get("tube", ""), "liner": lane.get("liner"), "tendon": lane.get("tendon", ""),
                "tube_length_mm": lane.get("tube_length_mm"), **series,
            })
        runs.append({
            "id": run["id"], "started": run["started"], "ended": run.get("ended"),
            "card": run["card"], "mass_kg": run["mass_kg"], "speed_deg_s": run["speed_deg_s"],
            "cycles_planned": run["cycles_planned"], "cycles_done": run["cycles_done"],
            "warmup_cycles": run["warmup_cycles"], "stop_reason": run.get("stop_reason"),
            "stop_detail": run.get("stop_detail"), "valid": bool(run.get("valid")),
            "ignored": bool(run.get("ignored")), "direction": run.get("direction"),
            "notes": run.get("notes", ""), "lanes": lanes,
        })
    return {
        "generated": datetime.now().isoformat(timespec="minutes"),
        "folder": campaign_dir,
        "campaign": {"id": os.path.basename(campaign_dir.rstrip(os.sep)), "name": campaign.get("name", ""),
                     "notes": campaign.get("notes", ""), "lanes": campaign.get("lanes", []),
                     "plan": campaign.get("plan", {})},
        "spool_mm": SPOOL_MM, "light_kg": LIGHT_KG,
        "drag": {key: {"ma": round(sum(d["ma"] for d in found) / len(found), 2),
                       "speeds": sorted({d["speed"] for d in found}), "runs": [d["run"] for d in found]}
                 for key, found in drag.items()},
        "runs": runs,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("campaign", nargs="?", help="campaign folder (default: the newest of the bench)")
    parser.add_argument("--out", help="where to write the page (default: analysis.html in the campaign folder)")
    args = parser.parse_args()

    campaign_dir = os.path.abspath(os.path.expanduser(args.campaign)) if args.campaign else newest_campaign(bend_root())
    data = load(campaign_dir)
    with open(TEMPLATE) as f:
        page = f.read()
    marker = "/*__DATA__*/null"
    if marker not in page:
        sys.exit(f"{TEMPLATE} has no {marker} to fill")
    blob = json.dumps(data, separators=(",", ":"), allow_nan=False).replace("</", "<\\/")
    out = os.path.abspath(os.path.expanduser(args.out)) if args.out else os.path.join(campaign_dir, "analysis.html")
    with open(out, "w") as f:
        f.write(page.replace(marker, blob))
    used = sum(1 for run in data["runs"] for lane in run["lanes"] if lane["cycle"])
    print(f"{out}\n{len(data['runs'])} runs, {used} lane results with cycles, {os.path.getsize(out) / 1024:.0f} kB")


if __name__ == "__main__":
    main()

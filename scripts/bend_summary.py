"""Review summary of a bend campaign: both lanes pooled, the friction a bend costs
against wrap angle, radius and weight, the friction models fitted to it, and what
limits the numbers. Writes a self-contained HTML page and prints its three-page
layout (measured and extrapolated charts, the model and findings, how to use the model) to PDF
with headless Chrome.

    uv run --no-project --with numpy --with scipy \\
        python scripts/bend_summary.py [CAMPAIGN_DIR] [--pdf FILE] [--html FILE] [--artifact FILE] [--no-pdf]

The measurand is the mean lift current over the first cycles of a run (motor
lifting the weight at constant speed), less the motor's no-load current. A
card's λ is the log ratio of that against the straight runs of the same lane
and weight; 1 − e^(−λ) is the share of the motor's pulling force (and power)
lost to friction in the bend.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import statistics as st
import sys
from datetime import datetime

import numpy as np
from scipy.optimize import least_squares

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bend_report as BR  # noqa: E402

G = 9.81
SPEED = 180.0
WIN = (1, 10)
WIN_LONG = (1, 50)
ANGLES = (30, 60, 90)
RADII = (10, 20, 30, 50)
WEIGHTS = (1.25, 2.5)
EXPLORER = {"d": 0.39, "sigma": 10.0, "EI": 350.0, "fmin": 0.35}
TEMPLATE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "bend_summary.html")


# ----------------------------------------------------------------- data

def lane_value(lane: dict, win: tuple[int, int]) -> float | None:
    c = np.array(lane["cycle"])
    m = (c >= win[0]) & (c <= win[1])
    return float(np.mean(np.array(lane["up"])[m])) if m.sum() >= 8 else None


def rise_of(lane: dict, i0: float) -> float | None:
    """Lift current above no-load, % change per 10 cycles over cycles 1-50."""
    c = np.array(lane["cycle"])
    m = (c >= 1) & (c <= 50)
    if m.sum() < 15:
        return None
    k, b = np.polyfit(c[m], np.array(lane["up"])[m], 1)
    return float(100 * 10 * k / (b + k - i0))


def collect(D: dict, win=WIN, use_drag=True) -> tuple[list[dict], list[dict], dict]:
    drag = {k: v["ma"] for k, v in D["drag"].items()}
    pts, excluded, seen = [], [], set()
    for run in sorted(D["runs"], key=lambda r: r["started"]):
        R = run["card"]["radius_mm"] or 0
        th = run["card"]["angle_deg"] if R else 0
        label = "straight" if R == 0 else f"R{R:g} · {th:g}°"
        reasons = {}
        for lane in run["lanes"]:
            top = lane["top"]
            if run["ignored"]:
                why = "marked “don’t count”"
            elif not run["valid"]:
                why = f"stopped after {run['cycles_done']} cycles"
            elif lane["mass_kg"] < D["light_kg"]:
                why = f"{lane['mass_kg'] * 1000:.0f} g: no-load reference for the motors' own current"
            elif run["speed_deg_s"] != SPEED:
                why = f"run at {run['speed_deg_s']:g}°/s (cards ran at {SPEED:g}°/s)"
            elif len(lane["cycle"]) < 10:
                why = "fewer than 10 cycles"
            elif st.median(top) < 10:
                why = "hold current ≈ 0 mA: no weight on the tendon"
            else:
                why = None
            if why:
                reasons.setdefault(why, []).append(lane["lane"])
                continue
            i0 = drag[lane["lane"]] if use_drag else 0.0
            I = lane_value(lane, win)
            if I is None or I - i0 <= 0:
                reasons.setdefault("no lift current in the cycles read", []).append(lane["lane"])
                continue
            W = lane["mass_kg"]
            key = (lane["lane"], R, th, W)
            kind = "straight" if R == 0 else ("repeat" if key in seen else "card")
            seen.add(key)
            temps = [t for t in lane["temp"] if t is not None]
            pts.append({
                "id": run["id"], "started": run["started"], "lane": lane["lane"], "W": W, "R": R, "th": th,
                "label": label, "kind": kind, "I": round(I, 2), "y": math.log(I - i0), "n": len(lane["cycle"]),
                "rise": rise_of(lane, i0), "t0": temps[0] if temps else None, "t1": temps[-1] if temps else None,
                "top": round(float(st.median(top)), 1),
            })
        for why, lanes in reasons.items():
            excluded.append({"id": run["id"], "started": run["started"], "label": label, "W": run["mass_kg"],
                             "lanes": "".join(lanes), "why": why})
    return pts, excluded, drag


# ----------------------------------------------------------------- models

def explorer(mu0, k, R, th, F, deform):
    """λ of a card for the load F hanging on its far end. The model's force is the tension going in on the
    motor side, so the bend is integrated from the load back up to the motor; with straightening, the tube
    straightens under that motor-side tension (found by iterating)."""
    out = np.zeros(len(R))
    p = EXPLORER
    for i, (r0, t0, f) in enumerate(zip(R, th, F)):
        if t0 <= 0:
            continue
        f_in = f
        for _ in range(3 if deform else 1):
            r, t = r0, t0
            if deform:
                L = r0 * t0
                beta = f_in * L * L / (math.pi ** 2 * p["EI"])
                left = t0 * (p["fmin"] + (1 - p["fmin"]) / (1 + beta))
                r, t = L / left, left
            steps, lam, ff = 80, 0.0, f
            dth = t / steps
            for _ in range(steps):
                q = ff / (r * p["d"]) / p["sigma"]
                mu = mu0 * (1 + k * min(12.0, q * q))
                ff *= math.exp(mu * dth)
                lam += mu * dth
            f_in = ff
        out[i] = lam
    return out


def model_defs():
    """name, short, formula, parameters (name, start, low, high), λ(q, X), group."""
    def per(values, keys, q):
        return np.select([np.isclose(values, k) for k in keys], list(q), 0.0)
    return [
        ("capstan", "Capstan", "λ = μθ", [("μ", 0.15, 0, 2)], lambda q, X: q[0] * X["th"], "physics"),
        ("radius", "Capstan + radius term", "λ = μθ(1 + R₀/R)", [("μ", 0.15, 0, 2), ("R₀ (mm)", 1.0, -9, 200)],
         lambda q, X: q[0] * X["th"] * (1 + q[1] / X["Rs"]), "physics"),
        ("explorer", "Friction Explorer, tube held", "μ = μ₀[1 + k·(p/σ)²], p = F/(R·d)",
         [("μ₀", 0.15, 0, 2), ("k", 0.3, 0, 20)], lambda q, X: explorer(q[0], q[1], X["R"], X["th"], X["F"], False),
         "physics"),
        ("straighten", "Friction Explorer, tube straightens", "θ_eff = θ[f + (1−f)/(1+β)], β = F·L²/(π²EI)",
         [("μ₀", 0.15, 0, 3), ("k", 0.3, 0, 20)], lambda q, X: explorer(q[0], q[1], X["R"], X["th"], X["F"], True),
         "physics"),
        ("dead", "Capstan with a dead angle", "λ = μ·max(0, θ − θ₀)", [("μ", 0.2, 0, 2), ("θ₀ (°)", 15, 0, 80)],
         lambda q, X: q[0] * np.maximum(0, X["th"] - math.radians(q[1])), "shape"),
        ("angle", "Free value per angle", "λ₃₀, λ₆₀, λ₉₀ fitted freely",
         [("λ₃₀", 0.05, -1, 2), ("λ₆₀", 0.1, -1, 2), ("λ₉₀", 0.2, -1, 2)],
         lambda q, X: per(X["deg"], ANGLES, q), "shape"),
        ("weight", "Capstan, μ per weight", "λ = μ_W θ", [("μ 1.25 kg", 0.15, 0, 2), ("μ 2.5 kg", 0.15, 0, 2)],
         lambda q, X: per(X["W"], WEIGHTS, q) * X["th"], "test"),
        ("perradius", "Capstan, μ per radius", "λ = μ_R θ",
         [(f"μ R{r}", 0.15, 0, 2) for r in RADII], lambda q, X: per(X["R"], RADII, q) * X["th"], "test"),
        ("lane", "Capstan, μ per lane", "λ = μ_lane θ", [("μ lane A", 0.15, 0, 2), ("μ lane B", 0.15, 0, 2)],
         lambda q, X: np.where(X["laneA"], q[0], q[1]) * X["th"], "test"),
    ]


def design(points):
    R = np.array([p["R"] for p in points], float)
    return {"R": R, "Rs": np.where(R > 0, R, 1.0), "th": np.radians([p["th"] for p in points]),
            "deg": np.array([p["th"] for p in points], float), "W": np.array([p["W"] for p in points]),
            "F": np.array([p["W"] * G for p in points]), "laneA": np.array([p["lane"] == "A" for p in points])}


def aicc(rss, n, k):
    return n * math.log(rss / n) + 2 * k + 2 * k * (k + 1) / max(1, n - k - 1)


def fit(f, params, points, zero=None):
    """Least squares. zero=None fits one zero line per lane·weight together with the model
    (straight runs and cards as data); otherwise λ = y − zero[lane, weight] of the cards is fitted."""
    groups = sorted({(p["lane"], p["W"]) for p in points})
    data = points if zero is None else [p for p in points if p["R"] > 0]
    X = design(data)
    y = np.array([p["y"] for p in data])
    if zero is None:
        Gm = np.array([[1.0 if (p["lane"], p["W"]) == g else 0.0 for g in groups] for p in data])
        nb = len(groups)
        y0 = np.array([np.mean([p["y"] for p in data if (p["lane"], p["W"]) == g and p["R"] == 0] or
                               [p["y"] for p in data if (p["lane"], p["W"]) == g]) for g in groups])
    else:
        y = y - np.array([zero[(p["lane"], p["W"])] for p in data])
        Gm, nb, y0 = np.zeros((len(data), 0)), 0, np.zeros(0)

    def res(x):
        return y - Gm @ x[:nb] - f(x[nb:], X)

    x0 = np.r_[y0, [s for _, s, _, _ in params]]
    lo = np.r_[[-np.inf] * nb, [a for _, _, a, _ in params]]
    hi = np.r_[[np.inf] * nb, [b for _, _, _, b in params]]
    r = least_squares(res, x0, bounds=(lo, hi), x_scale="jac")
    n, k = len(y), len(x0)
    rss = float(np.sum(r.fun ** 2))
    s2 = rss / max(1, n - k)
    try:
        se = np.sqrt(np.diag(np.linalg.pinv(r.jac.T @ r.jac) * s2))
    except np.linalg.LinAlgError:
        se = np.full(k, np.nan)
    tq = 2.0 if n - k > 20 else 2.1
    out = []
    for i, (name, _, a, b) in enumerate(params):
        v, e = float(r.x[nb + i]), float(se[nb + i])
        at_bound = abs(v - a) < 1e-6 * max(1, abs(a)) or abs(v - b) < 1e-6 * max(1, abs(b))
        out.append({"name": name, "value": v, "se": None if at_bound or not math.isfinite(e) else e,
                    "lo": None if at_bound else v - tq * e, "hi": None if at_bound else v + tq * e, "bound": at_bound})
    zeros = {f"{g[0]}|{g[1]:g}": float(r.x[i]) for i, g in enumerate(groups)} if zero is None else None
    return {"params": out, "rss": rss, "n": n, "k": k + 1, "aicc": aicc(rss, n, k + 1), "sd": math.sqrt(s2),
            "zeros": zeros, "x": r.x[nb:].tolist()}


def profile(f, params, points, idx, values):
    """How much worse the fit gets with parameter idx held at each value: n·ln(RSS/RSS_best), 3.84 = 95 %."""
    best = fit(f, params, points)
    out = []
    for v in values:
        fixed = [p if i != idx else (p[0], v, v - 1e-9, v + 1e-9) for i, p in enumerate(params)]
        r = fit(f, fixed, points)
        out.append({"v": float(v), "d": max(0.0, best["n"] * math.log(r["rss"] / best["rss"])),
                    "others": [q["value"] for i, q in enumerate(r["params"]) if i != idx]})
    return out


def profile_upper(f, params, points, idx, top, steps=60):
    """95 % upper bound of parameter idx from the profile of the residual sum of squares, to 0.005."""
    lo = params[idx][2]
    curve = profile(f, params, points, idx, np.linspace(lo, top, steps))
    hit = next((i for i, c in enumerate(curve) if c["d"] > 3.84), None)
    if hit is None:
        return None
    a, b = (curve[hit - 1]["v"] if hit else lo), curve[hit]["v"]
    while b - a > 0.005:
        m = (a + b) / 2
        a, b = (m, b) if profile(f, params, points, idx, [m])[0]["d"] <= 3.84 else (a, m)
    return math.ceil(b * 100 - 1e-9) / 100


# ----------------------------------------------------------------- analysis

def mean(xs):
    xs = [x for x in xs if x is not None]
    return sum(xs) / len(xs) if xs else None


def analyse(campaign_dir: str) -> dict:
    D = BR.load(campaign_dir)
    pts, excluded, drag = collect(D)
    main = [p for p in pts if p["kind"] in ("straight", "card")]
    groups = sorted({(p["lane"], p["W"]) for p in main})
    straights = {g: [p for p in main if p["R"] == 0 and (p["lane"], p["W"]) == g] for g in groups}
    zero = {g: mean([p["y"] for p in s]) for g, s in straights.items()}
    dev = [p["y"] - zero[(p["lane"], p["W"])] for s in straights.values() if len(s) > 1 for p in s]
    dof = sum(len(s) - 1 for s in straights.values() if len(s) > 1)
    zero_sd = math.sqrt(sum(d * d for d in dev) / dof) if dof else None
    for p in pts:
        z = zero.get((p["lane"], p["W"]))
        p["lam"] = None if z is None else p["y"] - z

    # Cells: first run of each card per lane, lanes pooled.
    cells = []
    for W in WEIGHTS:
        for th in ANGLES:
            for R in RADII:
                got = {p["lane"]: p for p in main if p["W"] == W and p["R"] == R and p["th"] == th}
                if not got:
                    continue
                lam = mean([p["lam"] for p in got.values()])
                rise = mean([p["rise"] for p in got.values()])
                cells.append({"W": W, "R": R, "th": th, "lam": lam, "loss": 100 * (1 - math.exp(-lam)),
                              "dN": W * G * (math.exp(lam) - 1), "rise": rise,
                              "lanes": {k: {"lam": v["lam"], "I": v["I"], "rise": v["rise"], "id": v["id"]}
                                        for k, v in sorted(got.items())},
                              "diff": (got["A"]["lam"] - got["B"]["lam"]) if len(got) == 2 else None})

    def summary(sel):
        lams = [c["lam"] for c in sel]
        lane_vals = [v["lam"] for c in sel for v in c["lanes"].values()]
        m = mean(lams)
        return {"lam": m, "loss": 100 * (1 - math.exp(-m)), "lo": min(lane_vals), "hi": max(lane_vals),
                "loss_lo": 100 * (1 - math.exp(-min(lane_vals))), "loss_hi": 100 * (1 - math.exp(-max(lane_vals))),
                "n": len(lane_vals)}

    by_angle = {f"{th}": summary([c for c in cells if c["th"] == th]) for th in ANGLES}
    by_angle_w = {f"{W:g}|{th}": summary([c for c in cells if c["th"] == th and c["W"] == W])
                  for W in WEIGHTS for th in ANGLES}
    for W in WEIGHTS:
        for th in ANGLES:
            s = by_angle_w[f"{W:g}|{th}"]
            s["dN"] = W * G * (math.exp(s["lam"]) - 1)
    by_radius = {f"{R}": summary([c for c in cells if c["R"] == R]) for R in RADII}

    # Models: zero line from the straight runs, and zero line fitted with the model.
    models = []
    for key, name, formula, params, f, group in model_defs():
        fixed = fit(f, params, main, zero=zero)
        free = fit(f, params, main)
        models.append({"key": key, "name": name, "formula": formula, "group": group,
                       "fixed": fixed, "free": free})
    ref = {m["key"]: m for m in models}
    best_free = min(m["free"]["aicc"] for m in models if m["group"] != "test" or True)
    for m in models:
        m["daicc"] = m["free"]["aicc"] - ref["capstan"]["free"]["aicc"]
        m["daicc_fixed"] = m["fixed"]["aicc"] - ref["capstan"]["fixed"]["aicc"]
    defs = {d[0]: d for d in model_defs()}
    k_upper = profile_upper(defs["explorer"][4], defs["explorer"][3], main, 1, 3.0)
    k_profile = profile(defs["explorer"][4], defs["explorer"][3], main, 1, np.round(np.arange(0, 0.8001, 0.01), 3))
    # Educated guess for k: every k ≥ 0 weighted by how well it fits, exp(−Δ/2), and averaged.
    w = np.array([math.exp(-q["d"] / 2) for q in k_profile])
    k_guess = round(float(np.dot(w, [q["v"] for q in k_profile]) / w.sum()), 2)
    # Model curves (zero line from the straight runs) for the charts.
    grid = [float(t) for t in range(0, 92, 2)]
    curves = {}
    for key in ("capstan", "dead", "straighten", "explorer", "radius"):
        x = ref[key]["fixed"]["x"]
        f = defs[key][4]
        curves[key] = {}
        for W in WEIGHTS:
            for R in RADII:
                X = design([{"R": R, "th": t, "W": W, "lane": "A"} for t in grid])
                curves[key][f"{W:g}|{R}"] = [round(float(v), 4) for v in f(x, X)]

    # Comparisons that do not lean on the zero line.
    def slope(W):
        a = [v["lam"] for c in cells if c["W"] == W and c["th"] == 90 for v in c["lanes"].values()]
        b = [v["lam"] for c in cells if c["W"] == W and c["th"] == 30 for v in c["lanes"].values()]
        s = (mean(a) - mean(b)) / math.radians(60)
        e = math.sqrt(st.variance(a) / len(a) + st.variance(b) / len(b)) / math.radians(60)
        return s, e
    s1, e1 = slope(1.25)
    s2, e2 = slope(2.5)
    steps = {f"{W:g}": [by_angle_w[f"{W:g}|60"]["lam"] - by_angle_w[f"{W:g}|30"]["lam"],
                        by_angle_w[f"{W:g}|90"]["lam"] - by_angle_w[f"{W:g}|60"]["lam"]] for W in WEIGHTS}

    # Current against weight on the straight runs: is current proportional to force?
    calib = {}
    for lane in sorted({p["lane"] for p in main}):
        row = {}
        for W in WEIGHTS:
            s = straights.get((lane, W), [])
            if s:
                row[f"{W:g}"] = {"I": mean([p["I"] for p in s]), "top": mean([p["top"] for p in s]), "n": len(s)}
        if len(row) == 2:
            a, b = row["1.25"], row["2.5"]
            i0 = drag[lane]
            row["ratio"] = (b["I"] - i0) / (a["I"] - i0)
            row["ratio_raw"] = b["I"] / a["I"]
            row["ratio_top"] = b["top"] / a["top"]
            row["p"] = math.log(row["ratio"]) / math.log(2)
        row["drag"] = i0 = drag[lane]
        calib[lane] = row
    p_mean = mean([c.get("p") for c in calib.values()])

    # How much the capstan μ moves with the analysis choices.
    sens = []
    cap = defs["capstan"]
    for label, win, use_drag in (("cycles 1–10, no-load current subtracted", WIN, True),
                                 ("cycles 1–50, no-load current subtracted", WIN_LONG, True),
                                 ("cycles 1–10, nothing subtracted", WIN, False)):
        P2, _, _ = collect(D, win, use_drag)
        P2 = [p for p in P2 if p["kind"] in ("straight", "card")]
        z2 = {g: mean([p["y"] for p in P2 if p["R"] == 0 and (p["lane"], p["W"]) == g]) for g in groups}
        a = fit(cap[4], cap[3], P2, zero=z2)["params"][0]
        b = fit(cap[4], cap[3], P2)["params"][0]
        sens.append({"label": label, "fixed": a["value"], "fixed_se": a["se"], "free": b["value"], "free_se": b["se"]})
    mu_free = ref["capstan"]["free"]["params"][0]["value"]
    sens.append({"label": f"as the first row, if current grows with force^{p_mean:.2f} as on the straight runs",
                 "fixed": sens[0]["fixed"] / p_mean, "fixed_se": None, "free": mu_free / p_mean, "free_se": None})

    # Repeats started soon after the first run of the card: does the rise carry over?
    carry = []
    for p in pts:
        if p["kind"] != "repeat":
            continue
        first = next(q for q in pts if q["kind"] == "card" and (q["lane"], q["R"], q["th"], q["W"]) ==
                     (p["lane"], p["R"], p["th"], p["W"]))
        run_first = next(r for r in D["runs"] if r["id"] == first["id"])
        gap = None
        if run_first.get("ended"):
            gap = (datetime.fromisoformat(p["started"]) - datetime.fromisoformat(run_first["ended"])).total_seconds() / 60
        carry.append({"id": p["id"], "lane": p["lane"], "W": p["W"], "R": p["R"], "th": p["th"],
                      "label": p["label"], "gap_min": gap, "step": 100 * (math.exp(p["y"] - first["y"]) - 1)})

    rise = {}
    for W in WEIGHTS:
        for th in (0,) + ANGLES:
            vals = [p["rise"] for p in main if p["W"] == W and p["th"] == th and p["rise"] is not None]
            if vals:
                rise[f"{W:g}|{th}"] = {"mean": mean(vals), "lo": min(vals), "hi": max(vals), "n": len(vals)}

    traces = []
    lanes_by_id = {(r["id"], l["lane"]): l for r in D["runs"] for l in r["lanes"]}
    for p in main:
        if p["W"] != 2.5 or p["th"] not in (0, 90):
            continue
        lane = lanes_by_id[(p["id"], p["lane"])]
        c = np.array(lane["cycle"])
        up = np.array(lane["up"]) - drag[p["lane"]]
        m = c <= 60
        base = float(np.mean(up[(c >= WIN[0]) & (c <= WIN[1])]))
        k = 5
        smooth = np.convolve(up[m] / base, np.ones(k) / k, mode="valid")
        traces.append({"id": p["id"], "lane": p["lane"], "label": p["label"], "th": p["th"],
                       "c": [int(v) for v in c[m][k - 1:]], "v": [round(100 * (v - 1), 2) for v in smooth]})

    extrap = extrapolate(models, main, p_mean, k_upper, k_guess)

    days = sorted({p["started"][:10] for p in pts})
    order = {}
    for th in ANGLES:
        ds = sorted({p["started"][:10] for p in main if p["th"] == th})
        order[f"{th}"] = ds
    runs_used = sorted({p["id"] for p in pts})
    lane_mu = {m["name"]: m["value"] for m in ref["lane"]["free"]["params"]}
    return {
        "generated": datetime.now().isoformat(timespec="minutes"),
        "campaign": {"id": os.path.basename(campaign_dir.rstrip(os.sep)), "name": D["campaign"]["name"],
                     "folder": campaign_dir.replace(os.path.expanduser("~"), "~"), "lanes": D["campaign"]["lanes"],
                     "plan": D["campaign"]["plan"]},
        "settings": {"win": WIN, "speed": SPEED, "spool_mm": BR.SPOOL_MM, "drag": drag, "explorer": EXPLORER},
        "span": {"first": min(p["started"] for p in pts), "last": max(p["started"] for p in pts), "days": days},
        "counts": {"runs": len(D["runs"]), "runs_used": len(runs_used), "lane_results": len(pts),
                   "cards": sum(1 for p in pts if p["kind"] == "card"),
                   "repeats": sum(1 for p in pts if p["kind"] == "repeat"),
                   "straights": sum(1 for p in pts if p["kind"] == "straight")},
        "zero": {f"{g[0]}|{g[1]:g}": {"y": zero[g], "I": mean([p["I"] for p in s]), "n": len(s),
                                      "runs": [{"id": p["id"], "started": p["started"], "I": p["I"], "lam": p["lam"]} for p in s]}
                 for g, s in straights.items()},
        "zero_sd": zero_sd,
        "points": pts, "excluded": excluded, "cells": cells,
        "by_angle": by_angle, "by_angle_w": by_angle_w, "by_radius": by_radius,
        "models": models, "curves": curves, "grid": grid, "k_upper": k_upper, "k_profile": k_profile, "k_guess": k_guess,
        "slopes": {"1.25": [s1, e1], "2.5": [s2, e2], "ratio": s2 / s1}, "steps": steps,
        "calib": calib, "p_mean": p_mean, "sens": sens, "carry": carry, "rise": rise, "order": order,
        "lane_mu": lane_mu, "traces": traces, "extrap": extrap,
    }


EXTRAP_N = 100.0


def extrapolate(models: list, main: list, p: float, k_up: float | None, k_guess: float) -> dict:
    """Friction force against load up to EXTRAP_N, from models fitted to the data (zero lines fitted too).
    fit: the Friction Explorer model at its best fit, with a band from μ₀ ± 95 %; dead: capstan with a dead
    angle; low: the fit read with current ∝ force^p; high: the Explorer refitted with k held at its 95 % bound."""
    ref = {m["key"]: m for m in models}
    defs = {d[0]: d for d in model_defs()}
    ex = ref["explorer"]["free"]["params"]
    mu0, k, mu_se = ex[0]["value"], ex[1]["value"], ex[0]["se"] or 0.0
    dead = [q["value"] for q in ref["dead"]["free"]["params"]]
    per_angle = {a: v["value"] for a, v in zip(ANGLES, ref["angle"]["free"]["params"])}
    high = None
    if k_up:
        name, start, lo_, hi_ = defs["explorer"][3][0]
        held = fit(defs["explorer"][4], [(name, start, lo_, hi_), ("k", k_up, k_up - 1e-9, k_up + 1e-9)], main)
        high = held["params"][0]["value"]
    name, start, lo_, hi_ = defs["explorer"][3][0]
    mu0_guess = fit(defs["explorer"][4], [(name, start, lo_, hi_), ("k", k_guess, k_guess - 1e-9, k_guess + 1e-9)], main)["params"][0]["value"]
    loads = [float(f) for f in np.arange(0, EXTRAP_N + 0.1, 2.5)]
    tested = [w * G for w in WEIGHTS]

    def curve(lam_of):
        return [f * (math.exp(lam_of(f)) - 1) if f > 0 else 0.0 for f in loads]

    def lam_e(m0, kk, R, th, f):
        return float(explorer(m0, kk, [R], [math.radians(th)], [f], False)[0])

    out = {"loads": loads, "tested": tested, "k": k_up, "mu0": mu0, "k_fit": k, "mu0_se": mu_se, "mu0_high": high,
           "k_guess": k_guess, "mu0_guess": mu0_guess, "dead": dead, "angles": {}}
    for th in ANGLES:
        row = {"lam": per_angle[th],
               "guess": curve(lambda f: lam_e(mu0_guess, k_guess, 10, th, f)),
               "guess50": curve(lambda f: lam_e(mu0_guess, k_guess, 50, th, f)),
               "fit": curve(lambda f: lam_e(mu0, k, 10, th, f)),
               "fit50": curve(lambda f: lam_e(mu0, k, 50, th, f)),
               "fit_lo": curve(lambda f: lam_e(max(0, mu0 - 2 * mu_se), k, 10, th, f)),
               "fit_hi": curve(lambda f: lam_e(mu0 + 2 * mu_se, k, 10, th, f)),
               "dead": curve(lambda f: dead[0] * max(0.0, math.radians(th - dead[1]))),
               "low": curve(lambda f: lam_e(mu0_guess, k_guess, 10, th, f) / p)}
        if high is not None:
            row["high10"] = curve(lambda f: lam_e(high, k_up, 10, th, f))
            row["high50"] = curve(lambda f: lam_e(high, k_up, 50, th, f))
        # The range the data allow: k anywhere from 0 to its 95 % bound, and μ₀ ± 95 %.
        row["band_lo"] = row["fit_lo"]
        row["band_hi"] = [max(a, b) for a, b in zip(row["fit_hi"], row.get("high10", row["fit_hi"]))]
        row["band_hi50"] = [max(a, b) for a, b in zip(curve(lambda f: lam_e(mu0 + 2 * mu_se, k, 50, th, f)),
                                                      row.get("high50", row["fit_hi"]))]
        out["angles"][f"{th}"] = row
    return out


# ----------------------------------------------------------------- shared text

def fmt(v, d=2):
    return "—" if v is None else f"{v:.{d}f}"


def pct(lam):
    return 100 * (1 - math.exp(-lam))


def rel(dN, load):
    """A friction force at a load as the share of the motor's pull it takes, %."""
    return 100 * dN / (load + dN)


def model(A, key):
    return next(m for m in A["models"] if m["key"] == key)


def param_text(p: dict) -> str:
    d = 0 if "(°)" in p["name"] else 1 if "(mm)" in p["name"] else 2
    return f"{p['name']} {p['value']:.{d}f}" + (f" ± {2 * p['se']:.{d}f}" if p["se"] else " (at limit)")


def texts(A) -> dict:
    """The findings, limits and next steps, worded once for both outputs."""
    ba, baw, z = A["by_angle"], A["by_angle_w"], A["zero_sd"]
    cap = model(A, "capstan")
    mu_free = cap["free"]["params"][0]
    mu_fixed = cap["fixed"]["params"][0]["value"]
    dead = model(A, "dead")
    mu_dead, th0 = dead["free"]["params"][0]["value"], dead["free"]["params"][1]
    rad = model(A, "perradius")["free"]["params"]
    rvals = [p["value"] for p in rad]
    lane = model(A, "lane")["free"]["params"]
    wt = model(A, "weight")["free"]["params"]
    expl = model(A, "explorer")
    strt = model(A, "straighten")
    rterm = model(A, "radius")
    sl = A["slopes"]
    cal = A["calib"]
    ratios = [c["ratio"] for c in cal.values() if "ratio" in c]
    tops = [c["ratio_top"] for c in cal.values() if "ratio_top" in c]
    lo_mu = min(min(s["fixed"], s["free"]) for s in A["sens"][:-1])
    hi_mu = max(max(s["fixed"], s["free"]) for s in A["sens"][:-1])
    z125 = {k: v for k, v in A["zero"].items() if k.endswith("|1.25")}
    day1 = {k: next((r for r in v["runs"] if r["id"].startswith("bend-20261202")), None) for k, v in z125.items()}
    day1_hi = [r["lam"] for r in day1.values() if r]
    rise90 = A["rise"].get("2.5|90", {})
    rise0 = A["rise"].get("2.5|0", {})
    carry = [c["step"] for c in A["carry"] if c["gap_min"] is not None and c["gap_min"] < 40 and c["W"] == 2.5]
    carry_long = [c["step"] for c in A["carry"] if c["gap_min"] is not None and c["gap_min"] >= 40]
    n25 = A["zero"].get("A|2.5", {}).get("n", 0)
    o = A["order"]

    def loss_range(th):
        s = ba[f"{th}"]
        return f"{s['loss']:.0f} %"

    angle = (f"Wrap angle sets the friction. Pooled over radii, weights and both lanes, friction in the bend takes "
             f"{loss_range(30)} of the motor's pulling force at 30°, {loss_range(60)} at 60° and {loss_range(90)} at 90° "
             f"(straight run = 0; the straight runs themselves scatter ±{100 * z:.0f} %). At 90° that is "
             f"{baw['1.25|90']['dN']:.1f} N of friction on top of the 12.3 N weight at 1.25 kg, and {baw['2.5|90']['dN']:.1f} N on top of 24.5 N at 2.5 kg.")
    shape = (f"Friction grows faster than the angle: the 60→90° step is about {A['steps']['1.25'][1] / A['steps']['1.25'][0]:.1f}× "
             f"(1.25 kg) and {A['steps']['2.5'][1] / A['steps']['2.5'][0]:.1f}× (2.5 kg) the 30→60° step, where a capstan "
             f"gives equal steps. A capstan with about {th0['value']:.0f}° of wrap that costs nothing fits better "
             f"(ΔAICc {dead['daicc']:+.1f}).")
    radius = (f"Radius 10–50 mm has no effect we can resolve: μ per radius {min(rvals):.2f}–{max(rvals):.2f} "
              f"(±{2 * rad[0]['se']:.2f} each, ΔAICc {model(A, 'perradius')['daicc']:+.1f} against one μ). "
              f"R10 is lowest in both lanes, the opposite of what the radius and pressure models predict: the radius "
              f"term fits to R₀ = {rterm['free']['params'][1]['value']:+.0f} mm (ΔAICc {rterm['daicc']:+.1f}), "
              f"the pressure term to k = {expl['free']['params'][1]['value']:.2f} (anything up to {A['k_upper']:.2f} fits within 95 %).")
    weight = (f"Friction force grows in proportion to the load. The friction per radian of wrap between 30° and 90° (λ slope) is "
              f"{sl['1.25'][0]:.2f} ± {sl['1.25'][1]:.2f} /rad at 1.25 kg and {sl['2.5'][0]:.2f} ± {sl['2.5'][1]:.2f} /rad "
              f"at 2.5 kg (ratio {sl['ratio']:.2f}); this comparison does not depend on the straight runs. "
              f"No sign of a pressure-dependent μ: the Explorer's pressure coefficient k is somewhere between 0 and "
              f"{A['k_upper']:.2f} (95 %); the data lean, not significantly, towards friction falling with load.")
    straighten = (f"The tube does not straighten under load: the Explorer model with straightening predicts far less "
                  f"friction at large radii and at 2.5 kg and fits much worse (ΔAICc {strt['daicc']:+.0f}).")
    lanes = (f"The two lanes differ more than any card does: lane A μ = {lane[0]['value']:.2f}, lane B "
             f"{lane[1]['value']:.2f} (±{2 * lane[0]['se']:.2f}), {lane[0]['value'] / lane[1]['value']:.1f}× apart "
             f"(ΔAICc {model(A, 'lane')['daicc']:+.1f}). Pooling averages over this tube-to-tube spread.")
    rise = (f"At 2.5 kg friction is not steady: on 90° cards the lift current rises {rise90.get('mean', 0):.1f} % per 10 cycles "
            f"({rise0.get('mean', 0):.1f} % on the straight run); a repeat started within 40 min begins "
            f"{mean(carry) or 0:+.0f} % higher. Each card is therefore read over cycles {A['settings']['win'][0]}–"
            f"{A['settings']['win'][1]} of its first run.")
    mu = (f"One friction coefficient for the bench: μ = {mu_free['value']:.2f} ± {2 * mu_free['se']:.2f} (capstan, zero line "
          f"fitted with the model), {mu_fixed:.2f} with the straight runs as zero line, {lo_mu:.2f}–{hi_mu:.2f} over the "
          f"other analysis choices (cycles read, no-load current); about {mu_free['value'] / A['p_mean']:.2f} if the current overstates force "
          f"as the straight runs suggest.")

    limits = [
        (f"<b>Current is not force.</b> On the straight runs, doubling the weight raises the lift current above no-load "
         f"{min(ratios):.1f}–{max(ratios):.1f}× (hold current {min(tops):.1f}–{max(tops):.1f}×). If that excess is in the "
         f"motor, every λ and μ here is up to {A['p_mean']:.1f}× too high. Forces in N are scaled from the known weight."),
        (f"<b>The zero line is weak.</b> Straight runs of one lane and weight differ by ±{100 * z:.0f} % between days; the "
         f"first-day runs read {min(day1_hi) * 100:+.0f} to {max(day1_hi) * 100:+.0f} % against the mean. "
         f"2.5 kg has {n25} straight run per lane, from day 1: the closing straight run at 2.5 kg is missing."),
        (f"<b>Order is confounded with the factors.</b> 30° and 60° ran on {', '.join(f'{datetime.fromisoformat(d):%-d %b}' for d in o['30'])}, "
         f"90° on {', '.join(f'{datetime.fromisoformat(d):%-d %b}' for d in o['90'])}; within each angle R10 ran first and R50 last. A drift "
         "over the day or between days looks like an angle or radius effect. One run per card and lane."),
        ("<b>Hold currents carry no friction reading.</b> The gearbox holds the weight by itself when lowering (≈ 0 mA), and "
         "hold currents after lifting drift by 20 % between days on the straight run."),
        ("<b>Two tubes only.</b> The lanes are two samples of one tube build; the path of the tube on each card was not "
         "checked (contact over the full arc, straight entry and exit)."),
        ("<b>Lane A overheats.</b> It rests to cool at 62 °C in most 2.5 kg runs and stops short of 100 cycles; cycles 1–10 "
         "are unaffected."),
    ]
    steps = [
        "<b>Run the 2.5 kg straight run now</b> (two runs) and rerun this report: it fixes the 2.5 kg zero line, which "
        "today rests on one day-1 run.",
        "<b>Measure force, not current.</b> A load cell in the motor-side tendon, or straight runs at 5–6 weights "
        "(0.5–3 kg) as a calibration, turns current ratios into force ratios and settles μ.",
        "<b>Keep a live reference.</b> Run the straight path on one lane while the other runs the card, and swap lanes "
        "halfway; or put a straight run after every third card. Day-to-day drift then cancels.",
        "<b>Randomise and repeat.</b> Shuffle the card order over angles and radii, two runs per card on different days.",
        "<b>Swap the tubes between lanes</b> on two or three cards: if the 1.6× difference follows the tube, it is the "
        "tube build; if it stays, it is the motor or the routing.",
        "<b>Pin the shape at small angles:</b> add 15° and 45° cards (and 120° if the bench allows) to tell a dead angle "
        "from a zero-line offset.",
        f"<b>Test at the load the design needs:</b> a 90° card at R 10 and R 50 mm with 5–10 kg. At {EXTRAP_N:.0f} N the "
        "spool sees about 1.4 N·m with friction, more than this XC430 bench is built for: a smaller spool or a stronger motor.",
        "<b>Measure the pressure coefficient k:</b> the cards so far never press the tendon hard enough to show it. "
        "A 90° card at R 3–5 mm with the 2.5 kg weight, or a load ladder (1–5 kg) on the R 10 card, separates k = 0 "
        "from k = 0.24 by 12 points of force lost or more.",
        "<b>Control heat at 2.5 kg:</b> rest ≥ 40 min between heavy runs or cool actively, log the tube temperature, and "
        "keep reading the first 10 cycles.",
    ]
    E = A["extrap"]
    ex = E["angles"]
    last = lambda key, th: rel(ex[f"{th}"][key][-1], EXTRAP_N)  # noqa: E731
    extrap = (f"Extrapolated to {EXTRAP_N:.0f} N (4× the heaviest test) with the Friction Explorer model fitted to all runs. "
              f"The tested loads are too low to measure its pressure coefficient: any k from 0 to {E['k']:.2f} fits within 95 %. "
              f"The model (k = {E['k_guess']:.2f} as an educated guess, μ₀ = {E['mu0_guess']:.3f}) gives, at {EXTRAP_N:.0f} N and R 10 mm, "
              f"{last('guess', 90):.0f} % of the motor force lost at 90°, {last('guess', 60):.0f} % at 60°, {last('guess', 30):.0f} % at 30° "
              f"(R 50: {last('guess50', 90):.0f} / {last('guess50', 60):.0f} / {last('guess50', 30):.0f} %). Over the whole range of k, "
              f"90° at R 10 mm lies between {last('band_lo', 90):.0f} and {last('band_hi', 90):.0f} %.")
    return {"findings": [angle, shape, radius, weight, straighten, lanes, rise], "extrap": extrap, "mu": mu, "limits": limits,
            "steps": steps}


# ----------------------------------------------------------------- PDF

C_RADIUS = {10: "#257de0", 20: "#f47230", 30: "#00b894", 50: "#f2a600"}
C_ANGLE = {30: "#7fb1ec", 60: "#257de0", 90: "#0e3d7e"}
INK, INK2, GRID = "#191919", "#666666", "#e7e7e7"


SUB_DIGITS = str.maketrans("₀₁₂₃₄₅₆₇₈₉", "0123456789")


CHROME = ("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "google-chrome", "chromium")


def print_pdf(A: dict, path: str) -> str:
    """The page's print layout (three A4 portrait pages) printed to PDF by headless Chrome."""
    import shutil
    import subprocess
    import tempfile
    chrome = next((c for c in CHROME if os.path.exists(c) or shutil.which(c)), None)
    if chrome is None:
        raise SystemExit("no Chrome found to print the PDF")
    with tempfile.TemporaryDirectory() as tmp:
        page = build_html(A, os.path.join(tmp, "print.html"), standalone=True, print_mode=True)
        subprocess.run([chrome, "--headless=new", "--disable-gpu", "--no-pdf-header-footer", f"--user-data-dir={tmp}/profile",
                        "--virtual-time-budget=8000", "--window-size=710,1400", f"--print-to-pdf={path}", "file://" + page],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return path


def build_html(A: dict, path: str, standalone: bool, print_mode: bool = False) -> str:
    with open(TEMPLATE) as f:
        page = f.read()
    data = dict(A, texts=texts(A))
    blob = json.dumps(data, separators=(",", ":"), allow_nan=False, default=float).replace("</", "<\\/")
    page = page.replace("/*__DATA__*/null", blob).replace("/*__PRINT__*/false", "true" if print_mode else "false")
    if standalone:
        page = ('<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n'
                '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n'
                + page + "\n</html>\n")
    with open(path, "w") as f:
        f.write(page)
    return path


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("campaign", nargs="?", help="campaign folder (default: the newest of the bench)")
    ap.add_argument("--pdf", help="PDF path (default: ~/Downloads/bend-<campaign>.pdf)")
    ap.add_argument("--html", help="HTML path (default: summary.html in the campaign folder)")
    ap.add_argument("--artifact", help="also write the page without its document head, for publishing")
    ap.add_argument("--no-pdf", action="store_true", help="skip the PDF")
    ap.add_argument("--print", action="store_true", help="print the numbers instead of writing files")
    a = ap.parse_args()
    folder = os.path.abspath(os.path.expanduser(a.campaign)) if a.campaign else BR.newest_campaign(BR.bend_root())
    A = analyse(folder)
    if a.print:
        T = texts(A)
        for t in T["findings"] + [T["mu"]] + T["limits"]:
            print("-", t.replace("<b>", "").replace("</b>", ""))
        for m in A["models"]:
            print(f"{m['name']:38} ΔAICc {m['daicc']:+6.1f}  sd {m['free']['sd']:.3f}  "
                  + ", ".join(f"{p['name']} {p['value']:.3f}" for p in m["free"]["params"]))
        for s in A["sens"]:
            print(f"{s['label']:70} fixed {s['fixed']:.3f}  free {s['free']:.3f}")
        return
    pdf = os.path.expanduser(a.pdf) if a.pdf else os.path.expanduser(f"~/Downloads/bend-{A['campaign']['id']}.pdf")
    html = os.path.expanduser(a.html) if a.html else os.path.join(folder, "summary.html")
    if not a.no_pdf:
        print(print_pdf(A, pdf))
    print(build_html(A, html, standalone=True))
    if a.artifact:
        print(build_html(A, os.path.expanduser(a.artifact), standalone=False))


if __name__ == "__main__":
    main()

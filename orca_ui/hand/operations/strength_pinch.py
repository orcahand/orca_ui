"""Pinch force calculated from a strength campaign's joint torques.

A scale between thumb and finger reads very differently with its angle and
position, so the thumb-to-finger pinch is derived instead: with the pads
squarely opposed, a digit pushes at its tip with at most ``torque / moment arm``
on each of its two flexion joints, and the pinch is the weaker of finger and
thumb. Torques are the campaign's MCP / PIP and Thumb MCP / DIP results at one
current; a thumb joint not measured yet is assumed as strong as the fingers'
average MCP (for its MCP) or PIP (for its DIP). Moment arms come from the hand
model's segment geometry at the pinch pose taught on the thumb-index card,
applied to every finger.

The absolute level of that calculation depends on where on the pad the force
acts and in which direction, so each row also carries the calculation scaled to
the measured thumb-index check: the median scale reading times the finger's
calculated force relative to the index.
"""

from __future__ import annotations

import logging
import math
import os
import statistics
import xml.etree.ElementTree as ET
from functools import lru_cache

import numpy as np

logger = logging.getLogger(__name__)

HAND_V2_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(__file__))), "models", "hand_v2"
)
FINGERS = ("index", "middle", "ring")
# Per digit: the campaign test and the model joint of its two flexion joints, distal last.
FINGER_JOINTS = (("mcp", "{f}_mcp"), ("pip", "{f}_pip"))
THUMB_JOINTS = (("thumb", "thumb_mcp"), ("thumb_dip", "thumb_dip"))
ALL_FINGERS = ("index", "middle", "ring", "pinky")
# A thumb joint without a result counts as strong as the fingers' average on this test.
THUMB_STAND_IN = {"thumb": "mcp", "thumb_dip": "pip"}


def _rot(axis: np.ndarray, angle: float) -> np.ndarray:
    x, y, z = axis / np.linalg.norm(axis)
    c, s = math.cos(angle), math.sin(angle)
    k = 1 - c
    return np.array([
        [c + x * x * k, x * y * k - z * s, x * z * k + y * s],
        [y * x * k + z * s, c + y * y * k, y * z * k - x * s],
        [z * x * k - y * s, z * y * k + x * s, c + z * z * k],
    ])


@lru_cache(maxsize=2)
def _joints(side: str) -> dict[str, dict]:
    """The model's joints keyed by child link."""
    root = ET.parse(os.path.join(HAND_V2_DIR, side, "hand.urdf")).getroot()
    out = {}
    for j in root.findall("joint"):
        origin, axis = j.find("origin"), j.find("axis")
        r, p, y = (float(v) for v in origin.get("rpy").split())
        frame = np.eye(4)
        frame[:3, :3] = (
            _rot(np.array([0, 0, 1.0]), y) @ _rot(np.array([0, 1.0, 0]), p) @ _rot(np.array([1.0, 0, 0]), r)
        )
        frame[:3, 3] = [float(v) for v in origin.get("xyz").split()]
        out[j.find("child").get("link")] = {
            "name": j.get("name"),
            "parent": j.find("parent").get("link"),
            "frame": frame,
            "axis": (
                np.array([float(v) for v in axis.get("xyz").split()])
                if j.get("type") == "revolute" and axis is not None else None
            ),
        }
    return out


def _tip_mm(side: str, digit: str, pose_deg: dict[str, float]) -> np.ndarray:
    joints = _joints(side)
    link, chain = f"{digit}_fingertip", []
    while link in joints:
        chain.append(joints[link])
        link = joints[link]["parent"]
    pose = np.eye(4)
    for j in reversed(chain):
        pose = pose @ j["frame"]
        if j["axis"] is not None:
            turn = np.eye(4)
            turn[:3, :3] = _rot(j["axis"], math.radians(pose_deg.get(j["name"], 0.0)))
            pose = pose @ turn
    return pose[:3, 3] * 1000.0


def tip_arms_mm(side: str, digit: str, joints: tuple[str, str], pose_deg: dict[str, float]) -> dict[str, float]:
    """Moment arm about each of ``joints`` (proximal, distal) of a tip force
    normal to the line from the distal joint to the tip."""
    def sweep(joint: str) -> np.ndarray:
        step = 0.5
        hi = {**pose_deg, joint: pose_deg.get(joint, 0.0) + step}
        lo = {**pose_deg, joint: pose_deg.get(joint, 0.0) - step}
        return (_tip_mm(side, digit, hi) - _tip_mm(side, digit, lo)) / math.radians(2 * step)

    proximal, distal = joints
    distal_sweep = sweep(distal)
    arm_distal = float(np.linalg.norm(distal_sweep))
    return {proximal: abs(float(sweep(proximal) @ (distal_sweep / arm_distal))), distal: arm_distal}


def _torque(cards: dict, test: str, digit: str, current_ma: int) -> float | None:
    return (cards.get(f"{test}:{digit}:{current_ma}") or {}).get("torque_nm")


def _thumb_torques(cards: dict, current_ma: int) -> tuple[dict[str, float | None], bool]:
    """Thumb joint torques, and whether any is the stand-in for a joint not measured yet."""
    torques, assumed = {}, False
    for test, joint in THUMB_JOINTS:
        torque = _torque(cards, test, "thumb", current_ma)
        if torque is None:
            stand_in = [
                t for f in ALL_FINGERS
                if (t := _torque(cards, THUMB_STAND_IN[test], f, current_ma)) is not None
            ]
            torque = sum(stand_in) / len(stand_in) if stand_in else None
            assumed = assumed or torque is not None
        torques[joint] = torque
    return torques, assumed


def _side_force(torques: dict[str, float | None], arms: dict[str, float]) -> dict:
    """Largest tip force the digit's joint torques allow, and the joint that limits it."""
    forces = {}
    for joint, torque in torques.items():
        if torque is None or arms[joint] < 1.0:
            return {"force_n": None, "limit": None, "missing": joint}
        forces[joint] = torque / (arms[joint] / 1000.0)
    limit = min(forces, key=forces.get)
    return {"force_n": round(forces[limit], 2), "limit": limit, "missing": None}


def _scale_to_check(rows: list[dict], attempts: list[dict]) -> None:
    """Add the measured thumb-index check and each finger's force scaled to it."""
    for ma in {r["current_ma"] for r in rows}:
        mine = [r for r in rows if r["current_ma"] == ma]
        readings = [
            float(a["measured_n"]) for a in attempts
            if a.get("card") == f"pinch:index:{ma}" and not a.get("excluded")
            and a.get("measured_n") is not None
        ]
        check = round(statistics.median(readings), 2) if readings else None
        # Compare fingers on the full pinch where every row has it, else on the finger side.
        key = "pinch_n" if all(r["pinch_n"] is not None for r in mine) else "finger_n"
        index = next((r[key] for r in mine if r["finger"] == "index"), None)
        for r in mine:
            usable = check is not None and index and r[key] is not None
            r["check_n"] = check
            r["check_count"] = len(readings)
            r["scaled_n"] = round(check * r[key] / index, 2) if usable else None


def pinch_estimates(campaign: dict, cards: dict, attempts: list[dict]) -> list[dict]:
    """One row per finger and current: finger-side and thumb-side tip force, the
    calculated pinch (the weaker side, ``None`` where a joint torque is missing),
    the measured thumb-index check and the finger's force scaled to that check."""
    plan = campaign["plan"]
    test = next((t for t in plan["tests"] if t["key"] == "pinch"), None)
    if test is None:
        return []
    side = "left" if "left" in str((campaign.get("hand") or {}).get("model") or "") else "right"
    taught = (test.get("by_finger", {}).get("index") or {}).get("motion") or test.get("motion") or {}
    closed = {j: float(v[1]) for j, v in taught.items()}
    out = []
    try:
        thumb_joints = tuple(j for _, j in THUMB_JOINTS)
        thumb_arms = tip_arms_mm(side, "thumb", thumb_joints, closed)
        for finger in FINGERS:
            pose = {j.replace("{f}", finger): v for j, v in closed.items()}
            tests = tuple((t, j.replace("{f}", finger)) for t, j in FINGER_JOINTS)
            arms = tip_arms_mm(side, finger, tuple(j for _, j in tests), pose)
            for ma in plan["currents_ma"]:
                finger_side = _side_force(
                    {j: _torque(cards, t, finger, int(ma)) for t, j in tests}, arms
                )
                thumb_torques, thumb_assumed = _thumb_torques(cards, int(ma))
                thumb_side = _side_force(thumb_torques, thumb_arms)
                sides = [s["force_n"] for s in (finger_side, thumb_side)]
                out.append({
                    "finger": finger,
                    "current_ma": int(ma),
                    "finger_n": finger_side["force_n"],
                    "finger_limit": finger_side["limit"],
                    "thumb_n": thumb_side["force_n"],
                    "thumb_limit": thumb_side["limit"],
                    "thumb_assumed": thumb_assumed,
                    "missing": [s["missing"] for s in (finger_side, thumb_side) if s["missing"]],
                    "pinch_n": None if None in sides else min(sides),
                    "arms_mm": {j: round(a, 1) for j, a in {**arms, **thumb_arms}.items()},
                })
    except (OSError, ET.ParseError, KeyError, ValueError):
        logger.warning("strength: pinch estimate unavailable", exc_info=True)
        return []
    _scale_to_check(out, attempts)
    return out

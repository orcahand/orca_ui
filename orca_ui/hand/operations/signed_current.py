"""Goal Current with a sign, for the benches that drive a motor in current mode.

orca_core takes Goal Current as a limit and refuses negative values. In
current-control mode the register is the drive itself and its sign is the
direction, so the load and thermal benches write it here: non-negative values
go through orca_core unchanged, negative ones straight to the Dynamixel
register, clamped to the same per-motor ceiling orca_core applies.
"""

from __future__ import annotations

from typing import Sequence

import numpy as np


def write_goal_current(client, motor_ids: Sequence[int], currents_ma: Sequence[float]) -> None:
    ids = [int(m) for m in motor_ids]
    values = [float(v) for v in currents_ma]
    if len(ids) != len(values):
        raise ValueError("motor_ids and currents must have the same length")
    if any(not np.isfinite(v) for v in values):
        raise ValueError("currents must be finite")
    if all(v >= 0 for v in values):
        client.write_desired_current(ids, np.asarray(values, dtype=float))
        return

    clamped = []
    for mid, value in zip(ids, values):
        ceiling = client._current_ceiling_ma(mid)
        if ceiling is None:
            raise ValueError(f"motor {mid} has no current control")
        clamped.append(max(-float(ceiling), min(float(ceiling), value)))

    if hasattr(client, "_cur"):
        # orca_core's mock keeps the goal current in mA per motor.
        for mid, value in zip(ids, clamped):
            if mid in client._cur:
                client._cur[mid] = value
        return

    from orca_core.hardware.dynamixel_client import (
        ADDR_GOAL_CURRENT,
        LEN_GOAL_CURRENT,
        DynamixelClient,
    )

    if not isinstance(client, DynamixelClient):
        raise ValueError("a negative goal current is only written to Dynamixel motors")
    raw = [int(round(v / client.current_scale_ma)) & 0xFFFF for v in clamped]
    client.sync_write(ids, raw, ADDR_GOAL_CURRENT, LEN_GOAL_CURRENT)

"""Tactile zero-offset capture, persistence, and restore.

The zero is a unit of its own (orca_core.hand_units): per-taxel offsets under
``sensor_offsets``, the resultant's under ``resultant_offsets`` and per-taxel
noise gates under ``taxel_noise_gates``, in the hand's ``touch_zero.yaml`` in
its own folder, with when it was measured and when it was chosen (the zero it
replaces kept as ``touch_zero.previous.yaml``; ``calibration.yaml`` keeps a copy
of the zero in force for an older orca_core). Resultant
offsets are a *separate* baseline: the sensor reports the resultant on the
same single-byte-per-axis scale as one taxel, not as the sum of its taxels, so
it cannot be derived from ``sensor_offsets``. At connect the zero in force is
applied: this computer's or the board's, whichever was chosen later (clearing
the zero is a choice too). A zero an older version kept in ``calibration.yaml``
is read as an undated one and moved to ``touch_zero.yaml`` on the next write.
"""

from __future__ import annotations

import logging

from orca_core import calibration_store, hand_units

from orca_ui.hand.hand_store import NoHandFolder

logger = logging.getLogger(__name__)


ZERO_KEYS = hand_units.TOUCH_ZERO_KEYS


def _calibration_path(session) -> str | None:
    """The hand's calibration file (the zero is kept beside it); None before the hand knows its folder."""
    return getattr(session.hand.config, "calibration_path", None) or None


def zero_in_force(session) -> dict:
    """The zero in force for the session's hand (``{}``: none)."""
    in_force = getattr(session.hand, "touch_zero_in_force", None)
    if in_force is not None:
        return in_force()["zero"]
    return hand_units.read_touch_zero(_calibration_path(session))[0]


def apply_saved_offsets(session) -> None:
    """Restore the zero in force onto a freshly connected session."""
    client = session.tactile_client
    if client is None:
        return
    data = zero_in_force(session)
    offsets = data.get("sensor_offsets")
    resultants = data.get("resultant_offsets")
    gates = data.get("taxel_noise_gates")
    if not offsets and not resultants:
        return
    try:
        if offsets:
            client.set_taxel_offsets(offsets)
        if resultants:
            client.set_resultant_offsets(resultants)
        # Gates measure the dither left over *after* these offsets, so they
        # only mean anything paired with the run that produced them.
        if gates and offsets:
            client.set_taxel_noise_gates(gates)
        logger.info(
            "restored the tactile zero in force (taxels=%s, resultant=%s, noise gates=%s)",
            bool(offsets), bool(resultants), bool(gates and offsets),
        )
    except Exception:
        logger.exception("failed to apply saved sensor offsets")


def _check_writable(path: str) -> None:
    """A zero file a newer orca_core wrote is left as it is (raises NewerCalibrationError)."""
    calibration_store.check_writable(hand_units.touch_zero_path(path))


def capture_and_persist(session, num_samples: int = 100) -> dict:
    """Capture the current readings as the zero baseline and persist them."""
    client = session.tactile_client
    if client is None:
        raise RuntimeError("no tactile sensor connected")
    path = _calibration_path(session)
    if not path:
        raise NoHandFolder(
            "this hand's folder is not known yet, so a zero could not be kept: "
            "connect it with its motors powered once, then zero again")
    _check_writable(path)
    offsets = client.capture_taxel_offsets(num_samples=num_samples)
    # The resultant is ``None`` on a taxels-only stream, kept as such so a
    # reconnect doesn't restore a baseline from a different zeroing run.
    _keep(session, path, {"sensor_offsets": offsets,
                          "resultant_offsets": client.resultant_offsets,
                          "taxel_noise_gates": client.taxel_noise_gates})
    return offsets


def _keep(session, path: str, zero: dict | None) -> None:
    """Make ``zero`` (None: cleared) the hand's, chosen now: through the hand, which
    knows the board's version it must win over, else straight to its file."""
    keep = getattr(session.hand, "keep_touch_zero", None)
    if keep is not None:
        keep(zero)
    else:
        hand_units.write_touch_zero(path, zero, how=hand_units.HOW_MEASURED if zero else hand_units.HOW_CLEARED)


def clear_offsets(session) -> None:
    """Drop the zero, from the stream and as the hand's (a cleared zero, chosen
    now), so a reconnect brings back neither this computer's nor the board's."""
    client = session.tactile_client
    if client is None:
        raise RuntimeError("no tactile sensor connected")
    path = _calibration_path(session)
    if path:
        _check_writable(path)
    client.clear_taxel_offsets()
    if path:
        _keep(session, path, None)

"""Pinning the console to one board — two consoles, two hands, one machine.

The pin's contract is ownership: a pinned supervisor probes and opens only
the pinned board's ports. The dangerous failure is silent fallback — the
pinned board is unplugged or held, a global probe finds the *other*
console's hand, and this console connects to (or hands an operation) a hand
it does not own.
"""

from orca_ui.hand import supervisor as supervisor_mod

from test_model_detection import build


def test_a_pinned_board_never_falls_back_to_another_hand(monkeypatch):
    sup, _ = build("orcahand-right")
    sup.select_board("/dev/cu.usbmodemPINNED")
    assert sup.status().board_pinned == "/dev/cu.usbmodemPINNED"

    # The pinned board is gone; every machine-global probe is a trap.
    monkeypatch.setattr(supervisor_mod, "detect_pinned_board",
                        lambda pin: None)

    def forbidden(*args, **kwargs):
        raise AssertionError("machine-global probe while a board is pinned")

    monkeypatch.setattr(supervisor_mod, "run_detection", forbidden)
    monkeypatch.setattr(supervisor_mod, "probe_hardware", forbidden)
    monkeypatch.setattr("orca_ui.hand.detection.auto_detect_port", forbidden)

    # Connect ladder: wait for the pinned board, never take another hand.
    delay = sup._try_connect()
    assert sup.session is None
    assert delay > 0

    # Maintenance lease probe: an operation gets the pinned hand or nothing.
    presence = sup._probe_hardware()
    assert presence.motor_port is None
    assert presence.sensing.tactile is None
    assert presence.sensing.encoder is None


def test_the_console_keeps_off_the_bus_while_the_board_runs_alone(monkeypatch):
    """A board running its stored program owns the motor bus: one byte of
    bus traffic from here would end the run, so nothing may probe or connect
    and no operation may take the port."""
    import pytest

    sup, _ = build("orcahand-right")
    running = {"port": "/dev/cu.usbmodemRUN", "fw": 4, "capable": True,
               "state": "active", "motors": []}
    monkeypatch.setattr(supervisor_mod.boardrun, "survey", lambda ports: running)

    def forbidden(*args, **kwargs):
        raise AssertionError("bus access while the board runs alone")

    for name in ("run_detection", "detect_pinned_board", "probe_hardware", "connect_session"):
        monkeypatch.setattr(supervisor_mod, name, forbidden)

    assert sup._try_connect() == supervisor_mod.BOARD_RUN_POLL_S
    status = sup.status()
    assert sup.session is None
    assert status.state.value == "disconnected"
    assert status.as_dict()["board_run"]["state"] == "active"
    with pytest.raises(RuntimeError):
        sup.enter_maintenance("bus_scan")

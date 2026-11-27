"""Suite-wide fixtures."""

import pytest

from orca_ui.hand.operations import player


TEST_RIG_BOARD = "TESTRIGBOARD0001"   # the tests' rig board (the tracked turntable.yaml pins none)


def pytest_configure(config):
    config.addinivalue_line("markers", "no_rig: the test's ORCA_HOME has no rig folder")


@pytest.fixture(autouse=True)
def _orca_home_in_tmp(tmp_path_factory, monkeypatch, request):
    """No test reads or writes the real home folder: HOME (~/.orca_ui) and
    ORCA_HOME (the console's own state and orca_core's hand store) are
    scratch folders. Mock hands get a folder of their own per test (orca_core
    keeps one per process). ORCA_HOME has one rig, TEST_RIG_BOARD's, its
    rig.yaml pinning that board as a rig's own rig.yaml does (a test marked
    `no_rig`: none)."""
    from orca_core import hand_store

    home = tmp_path_factory.mktemp("orca-home")
    monkeypatch.setenv("HOME", str(tmp_path_factory.mktemp("home")))
    monkeypatch.setenv("ORCA_HOME", str(home))
    monkeypatch.setattr(hand_store, "_mock_root", tmp_path_factory.mktemp("mock-hands"))
    if request.node.get_closest_marker("no_rig") is None:
        folder = home / "rigs" / TEST_RIG_BOARD
        folder.mkdir(parents=True)
        (folder / "rig.yaml").write_text(f"turntable:\n  board:\n    usb_serial: {TEST_RIG_BOARD}\n")


@pytest.fixture(autouse=True, scope="session")
def _brisk_playback_pacing():
    """Scale the player's human-watchable pacing down 4x.

    Nothing asserts on the speed itself; test_playback derives its frame
    counts from these constants. 4x keeps the shortest phase the suite polls
    for (the approach glide, about 0.2 s at 20 ms polls) observable; faster
    and those tests pass without seeing it.
    """
    player.WAYPOINT_SPEED_DEG_S = 240.0    # 60
    player.MIN_SEGMENT_S = 0.08            # 0.3
    yield

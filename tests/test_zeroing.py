"""The tactile zero is a unit of its own, in the hand's touch_zero.yaml beside its
calibration: writing or resetting it never touches the motor calibration, and the
one in force at connect is this computer's or the board's, whichever was chosen later."""

import os
from types import SimpleNamespace

import pytest
import yaml

from orca_core import calibration_store
from orca_core import hand_store as core_store
from orca_ui.hand import zeroing

CALIBRATION = {"calibrated_at": "2026-11-16T10:00:00Z", "sequence": 2,
               "motor_limits_dict": {1: [0.0, 1.0]}}


class _Tactile:
    resultant_offsets = {"thumb": [0.1, 0.2, 0.3]}
    taxel_noise_gates = {"thumb": [0.5]}
    cleared = False

    def capture_taxel_offsets(self, num_samples):
        return {"thumb": [[1.0, 2.0, 3.0]]}

    def clear_taxel_offsets(self):
        self.cleared = True


def _session(path):
    return SimpleNamespace(tactile_client=_Tactile(),
                           hand=SimpleNamespace(config=SimpleNamespace(calibration_path=str(path))))


def _read(path):
    with open(path, encoding="utf-8") as f:
        return yaml.safe_load(f)


def _zero_file(path):
    return path.parent / "touch_zero.yaml"


def test_a_zero_is_its_own_dated_file_and_leaves_the_calibration_alone(tmp_path):
    path = tmp_path / "calibration.yaml"
    core_store.write_doc(path, CALIBRATION)
    zeroing.capture_and_persist(_session(path), num_samples=5)
    calibration = _read(path)
    assert {k: calibration[k] for k in CALIBRATION} == CALIBRATION
    assert calibration["sensor_offsets"] == {"thumb": [[1.0, 2.0, 3.0]]}, "the copy an older orca_core reads"
    doc = _read(_zero_file(path))
    assert doc["schema"] == core_store.SCHEMA
    assert doc["sensor_offsets"] == {"thumb": [[1.0, 2.0, 3.0]]}
    assert doc["resultant_offsets"] == {"thumb": [0.1, 0.2, 0.3]}
    assert doc["chosen"] == {"at": doc["measured_at"], "measured_at": doc["measured_at"], "how": "measured"}


def test_an_old_calibration_s_zero_moves_out_when_the_hand_is_zeroed_again(tmp_path):
    path = tmp_path / "calibration.yaml"
    core_store.write_doc(path, {**CALIBRATION, "sensor_offsets": {"thumb": [[9.0, 9.0, 9.0]]}})
    assert zeroing.zero_in_force(_session(path)) == {"sensor_offsets": {"thumb": [[9.0, 9.0, 9.0]]}}
    zeroing.capture_and_persist(_session(path), num_samples=5)
    assert {k: _read(path)[k] for k in CALIBRATION} == CALIBRATION
    assert zeroing.zero_in_force(_session(path))["sensor_offsets"] == {"thumb": [[1.0, 2.0, 3.0]]}
    previous = _read(path.parent / "touch_zero.previous.yaml")
    assert previous["sensor_offsets"] == {"thumb": [[9.0, 9.0, 9.0]]}, "the zero it replaced is kept"


def test_a_write_that_fails_leaves_the_files_whole(tmp_path, monkeypatch):
    path = tmp_path / "calibration.yaml"
    core_store.write_doc(path, CALIBRATION)
    before = path.read_text(encoding="utf-8")

    def fail(*args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(os, "replace", fail)
    with pytest.raises(OSError):
        zeroing.capture_and_persist(_session(path), num_samples=5)
    assert path.read_text(encoding="utf-8") == before and not _zero_file(path).exists()


def test_reset_is_a_cleared_zero_chosen_now_and_keeps_the_calibration(tmp_path):
    path = tmp_path / "calibration.yaml"
    core_store.write_doc(path, CALIBRATION)
    session = _session(path)
    zeroing.capture_and_persist(session, num_samples=5)
    zeroing.clear_offsets(session)
    doc = _read(_zero_file(path))
    assert session.tactile_client.cleared
    assert not set(zeroing.ZERO_KEYS) & set(doc) and doc["chosen"]["how"] == "cleared"
    assert zeroing.zero_in_force(session) == {}
    assert {k: _read(path)[k] for k in CALIBRATION} == CALIBRATION


def test_a_zero_file_from_a_newer_orca_core_is_left_as_it_is(tmp_path):
    path = tmp_path / "calibration.yaml"
    core_store.write_doc(path, CALIBRATION)
    _zero_file(path).write_text(yaml.safe_dump({"schema": core_store.SCHEMA + 1, "sensor_offsets": {}}),
                                encoding="utf-8")
    before = _zero_file(path).read_text(encoding="utf-8")
    session = _session(path)
    with pytest.raises(calibration_store.NewerCalibrationError):
        zeroing.capture_and_persist(session, num_samples=5)
    with pytest.raises(calibration_store.NewerCalibrationError):
        zeroing.clear_offsets(session)
    assert _zero_file(path).read_text(encoding="utf-8") == before
    assert not session.tactile_client.cleared

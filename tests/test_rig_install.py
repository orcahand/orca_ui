"""Where the console finds the rig code (orca_ui.api.visual_calibration.experiment_dir): a checkout
named by ORCA_VISUAL_CALIBRATION, else the experiment of the orca_core checkout imported, else the
packages an installed orca_core ships, else an orca_core checkout beside this one. Nothing here
imports the rig code."""
from importlib.machinery import ModuleSpec
from pathlib import Path

import pytest

from orca_ui.api import visual_calibration as vc


def _package(folder: Path) -> ModuleSpec:
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "__init__.py").write_text("")
    return ModuleSpec(folder.name, None, origin=str(folder / "__init__.py"))


@pytest.fixture
def specs(monkeypatch):
    """find_spec as experiment_dir sees it: {module name: spec}, None for any other."""
    found: dict = {}
    monkeypatch.delenv("ORCA_VISUAL_CALIBRATION", raising=False)
    monkeypatch.setattr(vc.importlib.util, "find_spec", lambda name: found.get(name))
    return found


def test_the_env_names_the_experiment_first(tmp_path, specs, monkeypatch):
    specs["visual_calibration"] = _package(tmp_path / "site-packages" / "visual_calibration")
    monkeypatch.setenv("ORCA_VISUAL_CALIBRATION", str(tmp_path / "checkout"))
    assert vc.experiment_dir() == tmp_path / "checkout"


def test_an_installed_orca_core_brings_it(tmp_path, specs):
    site = tmp_path / "site-packages"
    specs["orca_core"] = _package(site / "orca_core")
    specs["visual_calibration"] = _package(site / "visual_calibration")
    assert vc.experiment_dir() == site


def test_a_local_orca_core_checkout_brings_its_own_over_an_installed_one(tmp_path, specs):
    """./dev local imports orca_core from a checkout while a release's rig code sits in site-packages:
    the rig code is the checkout's, of the orca_core in use."""
    checkout = tmp_path / "orca_core"
    specs["orca_core"] = _package(checkout / "orca_core")
    _package(checkout / "experiments" / "visual_calibration" / "visual_calibration")
    specs["visual_calibration"] = _package(tmp_path / "site-packages" / "visual_calibration")
    assert vc.experiment_dir() == checkout / "experiments" / "visual_calibration"


def test_without_either_the_checkout_beside_this_one(specs):
    beside = Path(vc.__file__).resolve().parents[3] / "orca_core" / "experiments" / "visual_calibration"
    assert vc.experiment_dir() == beside

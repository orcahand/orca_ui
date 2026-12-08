"""Long-running hand operations (calibrate, tension, wizard, replay, record).

One :class:`OperationManager` per app runs at most one exclusive operation at
a time, publishes ``operation.state`` / ``operation.log``, and supports
stop / e-stop / awaiting-input. Real vs simulated (mock) implementations are
selected at registration time in :func:`build_operation_manager`.
"""

from __future__ import annotations

from orca_ui.hand.operations.base import OpContext, Operation
from orca_ui.hand.operations.events import (
    OperationSnapshot,
    OperationStopped,
    OpState,
)
from orca_ui.hand.operations.manager import OperationManager


def build_operation_manager(service, settings, publish_topic) -> OperationManager:
    """Construct the manager and register the operation set.

    Operation registration grows with the milestones (M3: replay/record/demo,
    M6: wizard); mock mode substitutes simulated maintenance ops that emit
    the identical event stream but still take the real maintenance lease.
    """
    manager = OperationManager(service, settings, publish_topic=publish_topic)
    if settings.mock:
        from orca_ui.hand.operations.chain import (
            SimulatedConfigureChainOperation,
        )
        from orca_ui.hand.operations.simulated import (
            SimulatedCalibrateOperation,
            SimulatedTensionOperation,
        )
        from orca_ui.hand.operations.reid import SimulatedReprogramIdsOperation
        from orca_ui.hand.operations.scan import SimulatedBusScanOperation
        from orca_ui.hand.operations.wizard import SimulatedWizardOperation
        manager.register(SimulatedCalibrateOperation)
        manager.register(SimulatedTensionOperation)
        manager.register(SimulatedWizardOperation)
        manager.register(SimulatedConfigureChainOperation)
        manager.register(SimulatedBusScanOperation)
        manager.register(SimulatedReprogramIdsOperation)
    else:
        from orca_ui.hand.operations.boardrun import BoardRunOperation
        from orca_ui.hand.operations.calibrate import CalibrateOperation
        from orca_ui.hand.operations.chain import ConfigureChainOperation
        from orca_ui.hand.operations.reid import ReprogramIdsOperation
        from orca_ui.hand.operations.scan import BusScanOperation
        from orca_ui.hand.operations.tension import TensionOperation
        from orca_ui.hand.operations.wizard import WizardOperation
        manager.register(CalibrateOperation)
        manager.register(TensionOperation)
        manager.register(WizardOperation)
        manager.register(ConfigureChainOperation)
        manager.register(BusScanOperation)
        manager.register(ReprogramIdsOperation)
        manager.register(BoardRunOperation)
    # In-session ops run for real in mock mode too (the mock stack is the
    # production stack over in-memory links).
    from orca_ui.hand.operations.bench import MotorCycleOperation
    from orca_ui.hand.operations.fingers import FingerControlOperation
    from orca_ui.hand.operations.player import DemoOperation, ReplayOperation
    from orca_ui.hand.operations.record import RecordOperation
    from orca_ui.hand.operations.stress import StressTestOperation
    from orca_ui.hand.operations.pairs import PairDiscoveryOperation
    from orca_ui.hand.operations.load import MotorLoadOperation
    from orca_ui.hand.operations.noload import MotorNoLoadOperation
    from orca_ui.hand.operations.hang import MotorHangOperation
    from orca_ui.hand.operations.bend import MotorBendOperation
    from orca_ui.hand.operations.thermal import ThermalTestOperation
    manager.register(ReplayOperation)
    manager.register(DemoOperation)
    manager.register(RecordOperation)
    manager.register(StressTestOperation)
    manager.register(MotorCycleOperation)
    manager.register(ThermalTestOperation)
    manager.register(MotorLoadOperation)
    manager.register(MotorNoLoadOperation)
    manager.register(MotorHangOperation)
    manager.register(MotorBendOperation)
    manager.register(PairDiscoveryOperation)
    manager.register(FingerControlOperation)
    return manager


__all__ = [
    "OpContext",
    "Operation",
    "OperationManager",
    "OperationSnapshot",
    "OperationStopped",
    "OpState",
    "build_operation_manager",
]

# Rig hand measurement: handover

The handover for testing the rig's hand measurement (setup, what changed, the test, what to report)
lives with the rig code: `experiments/visual_calibration/HANDOVER.md` in orca_core, branch
`internal/rig-calibration`.

The console must run on that orca_core with its `rig` extra installed (OpenCV, torch, transformers
and the rest the rig needs). `./dev local <orca_core checkout>` alone is not enough: it brings
orca_core's own dependencies, not its extras. orca_core's `experiments/visual_calibration/` has the
scripts for it:

- `setup_rig.sh`: sets this computer up for the rig.
- `rig-console.sh`: starts the console on that orca_core.

Setup › Visual calibration opens with "Check this computer" (orca_core's rig doctor). A dependency
the console's Python lacks is named at the top of the page, with its fix.

The hand steps, per hand: "Mount the hand" (park, swap the tower for the hand), "Connect the hand",
then one button, "Calibrate, measure, write, check" (`/api/visual-calibration/hand-chain`,
`orca_ui/hand/hand_chain.py`): the console's calibrate operation, the hand run, the board_write
operation and the camera check (`run_hand --check`), in that order, then a window with the results.
A failed step ends the chain, saying which and why; Stop and E-STOP end it with its running step.
Each step keeps its own button after it (Calibrate, Measure, Results, Write to board, Check with the
cameras), for running one again. Write to board refuses ranges that a successful run of the hand did
not record (`service.board_write_guard`), and replaces newer ranges on the board only after the
operator confirms (`replace_newer`).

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

Setup › Rig & hands opens on the rig when its calibration is due (or never made, or its last check
warned), else on the hand. "Check this computer" (orca_core's rig doctor) is in the Debug steps
drawer, with every step on its own. A dependency the console's Python lacks is named at the top of
the page, with its fix.

The hand, per hand: a list to go down (park the plate, the tower off, the hand mounted with its
thumb side toward camera A, slack in the cables, the hand connected; the console ticks the first and
the last, the assembler the three between, and Start waits for all five), then one button, "Start
measuring" (`/api/visual-calibration/hand-chain`, `orca_ui/hand/hand_chain.py`): the console's
calibrate operation, the hand run, the board_write operation and the camera check (`run_hand
--check`), in that order, then the verdict on the page.
A failed step ends the chain, saying which and why; Stop and E-STOP end it with its running step (a
board write already writing is left to end, about a second, and the verdict says what it did; one
still starting is stopped before it lets go of the port, writing nothing), and one pressed while the
button is starting refuses the start. Every step works on the hand the chain
was started for: another hand connected ends the chain, torque off, and its board is not written.
The motor calibration must calibrate every finger joint. The verdict at the end is one of five:
PASSED (every joint measured, the board written, the check passed), SET ASIDE (joints not
measured), BOARD NOT WRITTEN (the write was skipped: no firmware checkout, a plain adapter, a board
firmware before 4; it says how to fix it), FAILED (a step failed, named with why) and STOPPED (Stop or
E-STOP). The check needs all 6 poses solved well (a pose that is not is taken
again, up to twice) and the measurement's ranges in force. Each step keeps its own page in the Debug
steps drawer (Calibrate, Measure, Results, Write to board, Check with the cameras), for running one
again; a FAILED verdict opens the step that failed. Write
to board refuses ranges that a successful run of the hand did not record (`service.board_write_guard`),
and replaces newer ranges on the board only after the operator confirms (`replace_newer`); the line
under it says whether what the board held was read at connect, is the copy last read (with its
date), or could not be read. Only this write carries a hand's measured ranges to its board:
`scripts/calibrate.py` keeps the board's. "Newer" ranges are ones chosen later (orca_core.hand_units):
every write puts each unit's dates on the board, and ranges written over newer ones are chosen now.

Per unit (motor calibration, touch zero, joint ranges) the version chosen later is in force at
connect: this computer's file or the hand's board, a tie to this computer, nothing copied from the
board (a fresh `ORCA_HOME` runs on the board's). The hand menu says per unit which one is in force
with its dates and offers "use the board's" / "use this computer's" (chosen now; the hand
reconnects); a banner says when a unit is in force from the board while this computer has its own
(`/api/hand/unit-choice`, `/api/hand/board-in-force/acknowledge`). Calibrate, Zero, Reset Zero and
restore previous calibration each choose what they put in force. The touch zero is kept in
`touch_zero.yaml` (the one it replaces as `touch_zero.previous.yaml`); `calibration.yaml` keeps a copy
of the zero in force for orca_core 0.14. A zero 0.14 writes there (or its Reset Zero) is dated by that
file, wins or loses like any other, and moves into `touch_zero.yaml` at the next connect, keeping that
date. A board whose store cannot be read at connect is known by the copy last read
(`board.bin`), for every unit; the banner's OK holds for the board versions it showed.

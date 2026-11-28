// The steps of visual calibration (orca_core experiments/visual_calibration/README.md),
// in the order they are done. Phase rig: the calibration object instead of the
// hand; the motor turns the plate through every stop twice, 1a for the camera
// (lens, tile poses), 1b for the rotation (camera pose, axis, stop angles).
// Phase hand: the hand on the same connector. For the assemblers (Measure joint ranges), per
// hand: mount it on the plate, connect it, calibrate its motor stops, measure (the rig's hand run),
// write to the hand's board, check with the cameras. The Rig & hands page's one button chains
// them; each step here runs one on its own. The study's hand steps are research extras.

import type { RigInfo, SessionKind } from './api'

export type Phase = 'rig' | 'hand'
export type StepId =
  | 'mount'
  | 'camera'
  | 'light'
  | 'lens'
  | 'rotation'
  | 'swap'
  | 'hand-board'
  | 'hand-calibrate'
  | 'hand-measure'
  | 'hand-results'
  | 'hand-write'
  | 'hand-verify'
  | 'hand-capture'
  | 'hand-check'
  | 'hand-pose'
  | 'hand-control'
export type Art = 'mount' | 'camera' | 'light' | 'swap'
export type Figure = 'tower' | 'hand' // MountFigures: the parked plate from above

export interface StepDef {
  id: StepId
  phase: Phase
  title: string
  tag?: string // the step's name in orca_core (1a, 1b)
  copy: (rig: RigInfo | null) => string
  items?: (rig: RigInfo | null) => string[] // numbered, in the order they are done
  art?: Art
  figure?: Figure
  live?: boolean // the camera image belongs on this step
  overlay?: boolean // the model overlay starts on (it can be switched on wherever the camera shows)
  sweep?: SessionKind // the motor turns the plate through the stops into a session of this kind
  solve?: boolean
  research?: boolean // a research extra of the hand study: shown only with --research-ui
}

const park = (rig: RigInfo | null) => `${rig?.swap_angle ?? 180}°`
const turned = (rig: RigInfo | null) => (rig?.mounting ? ((Math.round(rig.mounting.yaw) % 360) + 360) % 360 : 0)

export const STEPS: StepDef[] = [
  {
    id: 'mount',
    phase: 'rig',
    title: 'Mount the tower',
    copy: (rig) =>
      `The calibration tower goes on the hand connector the same way every time: on the parked plate, the side marked “0 → camera” facing camera A. A tower seated another way is found by the calibration and named in its result${turned(rig) ? ` (the last calibration found it turned ${turned(rig)}°)` : ''}.`,
    items: (rig) => [
      `Park the plate at ${park(rig)}: Park the plate on Rig & hands (or Park for the swap on Mount the hand) turns it there and lets go.`,
      'Take the hand off if one is on: undo the four radial M3, lift it straight up off the two rods.',
      `Keep the plate at ${park(rig)}. Put the tower on the two rods, upright, with the side marked “0 → camera” facing CAMERA A (the low camera); side 1 then faces camera B. Slide it fully down, flat, then the four radial M3.`,
      'No cable on the plate or across its turn, nothing between the tower and the cameras.',
    ],
    art: 'mount',
    figure: 'tower',
    live: true,
    overlay: true,
  },
  {
    id: 'camera',
    phase: 'rig',
    title: 'Set up the cameras',
    copy: () =>
      'Two cameras, as the rig config names them: camera A low and almost level, camera B high, looking down about 45°. The console owns them: the view here is its preview, every photo is taken by both. With the tower on the plate, Check cameras locks focus and exposure to the rig config and proves which camera is which. It refuses missing cameras, and swapped ones: then “python -m visual_calibration.sweep --assign-cameras --swap” (in orca_core’s experiments/visual_calibration) trades A and B in the rig config, and Check cameras again. From here on, don’t touch the cameras.',
    art: 'camera',
    live: true,
  },
  {
    id: 'light',
    phase: 'rig',
    title: 'Light the tiles',
    copy: () => 'Even light, no glare on the tiles. Every tile the camera finds turns green.',
    art: 'light',
    live: true,
  },
  {
    id: 'lens',
    phase: 'rig',
    title: 'Calibrate the camera',
    tag: '1a',
    copy: () =>
      'The motor finds its hard stop, then turns the plate through every stop and a photo is taken at each. Solve finds the lens. Good is under 1.0 px; over 1.6 px it is not saved.',
    live: true,
    sweep: 'camera',
    solve: true,
  },
  {
    id: 'rotation',
    phase: 'rig',
    title: 'Calibrate the rotation',
    tag: '1b',
    copy: () =>
      'The same sweep again. Solve finds where the camera is, the turning axis and the true angle of every stop, starting from the camera step. Then save it to the rig.',
    live: true,
    sweep: 'rotation',
    solve: true,
  },
  {
    id: 'swap',
    phase: 'hand',
    title: 'Mount the hand',
    copy: () => 'The rig is calibrated; from here on the camera stays exactly where it is.',
    items: (rig) => [
      'Close any camera app that sets the cameras’ focus and exposure (Logi Tune for Logitech cameras). Don’t touch the cameras.',
      `Press “Park for the swap”: the plate turns to ${rig?.swap_angle ?? 180}° (the connector’s two rods side by side, facing you) and the torque is released. The plate then turns freely by hand; its angle is kept.`,
      'Take the tower off: undo the four radial M3, lift it straight up off the two rods.',
      `Keep the plate parked at ${park(rig)} (don’t turn it) and put the hand on the same two rods, upright: the THUMB AND INDEX SIDE FACES CAMERA A (the low camera), the little-finger side away. The palm can’t face camera A. Thumb side away from camera A means it is the wrong way round (lift it off, turn it 180°). The overlay shows how it should sit. Then the four radial M3.`,
      'Route the hand’s cables with slack for the plate’s full 320°: turn the plate by hand from end to end once and check nothing pulls or catches.',
    ],
    figure: 'hand',
    live: true,
    overlay: true,
  },
  {
    id: 'hand-board',
    phase: 'hand',
    title: 'Connect the hand',
    copy: () => 'The hand on the plate, connected to this console. The turntable’s board answers as a hand too; the console must take the hand’s board, never the turntable’s.',
    items: () => [
      'Plug in the hand’s board (USB and power).',
      'Pick it below. The turntable’s board is marked and cannot be picked.',
      'Wait until it shows connected, then go on.',
    ],
  },
  {
    id: 'hand-calibrate',
    phase: 'hand',
    title: 'Calibrate the motor stops',
    copy: () =>
      'On its own: orca_core’s normal calibration (Setup › Calibrate), with the hand on the plate: the motors drive every joint to its stops. Keep clear while it runs. Start measuring (Rig & hands) always does this first.',
  },
  {
    id: 'hand-pose',
    phase: 'hand',
    title: 'Estimate the hand pose (camera only)',
    research: true,
    copy: () =>
      'The hand’s mount and joint angles from the camera image alone: nothing needs to be connected, and the motor does not move. Drawn over the camera: the CAD hand (URDF) at the estimate, following the plate; the View panel adds the CAD hand at zero to compare.',
    items: (rig) => [
      'Auto-solve: estimates frame after frame (slower with the joints on); click again to stop. Move a finger by hand and the drawn hand follows.',
      'The table lists every joint with its uncertainty. Poor: this view can’t tell (seen palm-on, a bent finger and an over-stretched one look alike). The panel names a better plate angle for those.',
      `More views: turn the plate (by hand, or a move on the rig steps) to another angle, press “Keep view”, turn back. Every kept view joins the fit; the hand must not move in between. The plate angle comes from the turntable's read-back when it is connected, else ${rig?.swap_angle ?? 180}° is assumed.`,
      'Switch “solve joints” off to fit only the mount, with the joints from the connected hand (or zero).',
      'Freeze saves the frame and the estimate; Reset starts again from the CAD.',
    ],
    live: true,
    overlay: true,
  },
  {
    id: 'hand-measure',
    phase: 'hand',
    title: 'Measure joint ranges',
    copy: () =>
      'On its own: about 35 minutes (the short protocol). The hand takes 58 poses for the fit (each joint at its low end, two thirds and high end, and 6 random poses) and the 26 held-out poses that score it (the same in every run), and at each pose the plate turns through its 5 stops while both cameras photograph the hand. A bad photo is left out of its pose, not the pose. The hand and the plate never move together. Keep clear of the rig; E-STOP ends the run.',
    items: () => [
      'The hand on the rig, cables free for the plate’s full turn, the tower off.',
      'Measure: both cameras are checked first (focus, exposure, which is which); the run starts only if they pass.',
      'Keep orca-ui running: if it quits or crashes the run ends too (the next start cleans up anything left and turns the torque off); closing this page does not end it. Stop ends it now; it can’t be resumed here, Measure starts a new one.',
    ],
  },
  {
    id: 'hand-results',
    phase: 'hand',
    title: 'Results',
    copy: () =>
      'Per joint the range in force before and the one written, and the hand’s accuracy on the 26 held-out poses with the board’s ranges and with the ones written (RMS, with how many poses and a 95 % range). A joint whose fit is clearly worse than the board’s (in 95 % of resamples, by 0.2° or more) keeps the board’s range. The run is not accepted with fewer than 20 held-out poses scored or a held-out RMS above 3.5° (a warning above 3.0°, and for a joint above its own level). Once the run succeeded, the ranges written are the hand’s joint_ranges.yaml on this computer and in force here; a run that did not succeed leaves the hand’s ranges as they were.',
  },
  {
    id: 'hand-write',
    phase: 'hand',
    title: 'Write to board',
    copy: () =>
      'On its own: the hand’s calibration and its measured ranges onto its own board, so they go with the hand, then read back to confirm. Only the ranges of a successful measurement of this hand are written.',
  },
  {
    id: 'hand-verify',
    phase: 'hand',
    title: 'Check with the cameras',
    copy: () =>
      'On its own: about 8 minutes. The hand takes 12 of the held-out poses with the ranges now in force (after Write to board, the board’s), and the cameras photograph each. Per joint, the RMS must be within the measurement’s own RMS on the same 12 poses plus a margin; a joint over it is checked once more on new photos and fails only twice. A joint the cameras could not measure is named, not failed. 10 of the 12 poses must be solved well (one that is not is taken again once). It also fails when the ranges in force are not the measurement’s.',
  },
  {
    id: 'hand-capture',
    phase: 'hand',
    title: 'Capture the hand',
    research: true,
    copy: () => 'One photo per stop, the same stops and the same approach (from the hard-stop side) as the rig calibration.',
    items: () => [
      'Put the hand at zero (every joint at 0°) and leave it there for the whole sweep.',
      'Run sweep: the cameras are checked first (focus and exposure set, which camera is which; the sweep stops if they can’t be), then the motor homes and turns through every stop, a photo from each camera at each.',
      'The photos stay in a hand session.',
    ],
    live: true,
    overlay: true,
    sweep: 'hand',
  },
  {
    id: 'hand-check',
    phase: 'hand',
    title: 'Check the overlay',
    research: true,
    copy: () => 'The hand’s CAD drawn where the calibrated rig puts it, posed by the hand’s joint angles. The automatic hand fit (its mount and joints from the photos) is not built yet: this is a check by eye.',
    items: () => [
      'Step through the stops with “Next stop”.',
      'Tower and forearm first: they should sit on the real parts at every stop.',
      'Off by the same amount at every stop: the hand sits on the connector another way round, or the CAD mount is off. Off differently at each stop: the hand rocks on the rods (not seated).',
      'Then the fingers at zero: one finger off on its own is that finger’s joint zero.',
      'Note what is off and at which stop.',
    ],
    live: true,
    overlay: true,
  },
  {
    id: 'hand-control',
    phase: 'hand',
    title: 'Accurate control (sandbox)',
    research: true,
    copy: () => 'Move the hand to the joint angles you want, through the hand study’s lookup table or straight through orca_core’s linear map, and see on the camera whether it really gets there. The CAD hand is drawn at the angles you ask for.',
    items: () => [
      'Torque on. The hand ramps slowly to every new target; leaving this step turns the torque off.',
      'Move the sliders: with “lookup table” on, the CAD outline and the real fingers should stay together.',
      'Touch tests: the hand opens, zeroes the fingertip sensors, then closes thumb onto the finger. Both pads must feel it. Run each finger with “std” and with “LUT” to compare.',
    ],
    live: true,
    overlay: true,
  },
]

/** The steps without the research extras: what is on offer unless the console runs with --research-ui. */
export const ASSEMBLER_STEPS: StepDef[] = STEPS.filter((s) => !s.research)

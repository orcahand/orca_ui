export interface ServoPidPreset {
  key: string
  label: string
  shortLabel: string
  kp: number
  ki: number
  kd: number
  title: string
}

// Tuned for Dynamixel XC330-T288-T in Current-based Position Control (Mode 5,
// 16-bit registers 0..16383; factory RAM defaults are Kp=900, Ki=0, Kd=0).
export const DXL_SERVO_PID_PRESETS: ServoPidPreset[] = [
  {
    key: 'no_overshoot',
    label: 'No-overshoot · Low SS Error (1600 / 450 / 2400)',
    shortLabel: 'No-overshoot (1600/450/2400)',
    kp: 1600,
    ki: 450,
    kd: 2400,
    title:
      'Recommended: ~1.8× factory P stiffness (64 mA/°), strong Kd=2400 velocity damping to prevent overshoot, and gentle Ki=450 integral action to eliminate steady-state droop up to Goal Current.',
  },
  {
    key: 'heavy_load',
    label: 'Stiff · Heavy Load (2200 / 750 / 3200)',
    shortLabel: 'Heavy load (2200/750/3200)',
    kp: 2200,
    ki: 750,
    kd: 3200,
    title:
      'Stiffer tracking (~88 mA/°) with matched heavier Kd=3200 damping and faster Ki=750 convergence for heavy (>700 g) lifts without overshoot.',
  },
  {
    key: 'factory',
    label: 'Factory (900 / 0 / 0)',
    shortLabel: 'Factory (900/0/0)',
    kp: 900,
    ki: 0,
    kd: 0,
    title:
      'Stock XC330 factory RAM defaults (pure P at ~36 mA/°, no integral or derivative damping).',
  },
]

// Feetech HLS position loop (8-bit registers 0..254; the finger and wrist
// motors power up with Kp=32, Ki=0, Kd=32).
export const FEETECH_SERVO_PID_PRESETS: ServoPidPreset[] = [
  {
    key: 'no_overshoot',
    label: 'No-overshoot · Low SS Error (32 / 4 / 48)',
    shortLabel: 'No-overshoot (32/4/48)',
    kp: 32,
    ki: 4,
    kd: 48,
    title:
      'Factory stiffness with a small Ki=4 to pull out the steady-state droop under load and more damping (Kd=48) against overshoot.',
  },
  {
    key: 'heavy_load',
    label: 'Stiff · Heavy Load (48 / 8 / 64)',
    shortLabel: 'Heavy load (48/8/64)',
    kp: 48,
    ki: 8,
    kd: 64,
    title:
      '1.5× factory stiffness, faster Ki=8 convergence and matched heavier Kd=64 damping for heavy lifts.',
  },
  {
    key: 'factory',
    label: 'Factory (32 / 0 / 32)',
    shortLabel: 'Factory (32/0/32)',
    kp: 32,
    ki: 0,
    kd: 32,
    title: 'What the HLS servos power up with (PD, no integral).',
  },
]

// One-byte gain registers mean a Feetech hand, two-byte ones a Dynamixel hand.
export const servoPidPresetsFor = (gainMax: number): ServoPidPreset[] =>
  gainMax <= 254 ? FEETECH_SERVO_PID_PRESETS : DXL_SERVO_PID_PRESETS

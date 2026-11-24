// Datasheet torque per amp for the motors a load bench couples, from the
// ROBOTIS e-Manual stall figures (stall torque / stall current at each
// rated voltage). Torque = Kt × current is a linear fit through the origin:
// near stall it is the datasheet's own ratio, at low current it reads high,
// and the XC330 measures current at its supply input, not at the windings.

export interface StallPoint {
  volts: number
  torqueNm: number
  currentA: number
  noLoadRpm: number
}

export interface MotorSpec {
  model: string
  gear: string
  stall: StallPoint[] // ascending voltage
  noCurrentControl?: boolean
  url: string
}

export const MOTOR_SPECS: MotorSpec[] = [
  {
    model: 'XC330-T288-T',
    gear: '288.35:1',
    stall: [
      { volts: 9.0, torqueNm: 0.76, currentA: 0.61, noLoadRpm: 52 },
      { volts: 11.1, torqueNm: 0.92, currentA: 0.8, noLoadRpm: 65 },
      { volts: 12.0, torqueNm: 1.0, currentA: 0.88, noLoadRpm: 71 },
    ],
    url: 'https://emanual.robotis.com/docs/en/dxl/x/xc330-t288/',
  },
  {
    model: 'XC330-T181-T',
    gear: '180.62:1',
    stall: [
      { volts: 9.0, torqueNm: 0.65, currentA: 0.61, noLoadRpm: 83 },
      { volts: 11.1, torqueNm: 0.76, currentA: 0.8, noLoadRpm: 104 },
      { volts: 12.0, torqueNm: 0.8, currentA: 0.88, noLoadRpm: 113 },
    ],
    url: 'https://emanual.robotis.com/docs/en/dxl/x/xc330-t181/',
  },
  {
    model: 'XC330-M288-T',
    gear: '288.35:1',
    stall: [
      { volts: 3.7, torqueNm: 0.69, currentA: 1.34, noLoadRpm: 59 },
      { volts: 5.0, torqueNm: 0.93, currentA: 1.8, noLoadRpm: 81 },
      { volts: 6.0, torqueNm: 1.1, currentA: 2.15, noLoadRpm: 97 },
    ],
    url: 'https://emanual.robotis.com/docs/en/dxl/x/xc330-m288/',
  },
  {
    model: 'XC430-T240BB-T',
    gear: '245.22:1',
    stall: [
      { volts: 9.0, torqueNm: 1.4, currentA: 1.1, noLoadRpm: 52 },
      { volts: 11.1, torqueNm: 1.7, currentA: 1.3, noLoadRpm: 65 },
      { volts: 12.0, torqueNm: 1.9, currentA: 1.4, noLoadRpm: 70 },
    ],
    // No current control: only PWM, and Present Load (0.1 %) for a reading.
    noCurrentControl: true,
    url: 'https://emanual.robotis.com/docs/en/dxl/x/xc430-t240bb/',
  },
]

export const DEFAULT_DUT_MODEL = 'XC330-T288-T'
export const DEFAULT_LOAD_MODEL = 'XC330-T288-T'
export const DEFAULT_SUPPLY_V = 12.0

export function specOf(model: string | null | undefined): MotorSpec | null {
  if (!model) return null
  return MOTOR_SPECS.find((s) => s.model === model || model.startsWith(s.model.replace(/-T$/, ''))) ?? null
}

function interp(spec: MotorSpec, volts: number, value: (p: StallPoint) => number): number {
  const pts = spec.stall
  if (volts <= pts[0].volts) return value(pts[0])
  for (let i = 1; i < pts.length; i++) {
    if (volts <= pts[i].volts) {
      const f = (volts - pts[i - 1].volts) / (pts[i].volts - pts[i - 1].volts)
      return value(pts[i - 1]) + f * (value(pts[i]) - value(pts[i - 1]))
    }
  }
  return value(pts[pts.length - 1])
}

/** N·m per A at the supply voltage: interpolated between the datasheet's
 *  voltages, held at the nearest end outside them. */
export function ktAt(spec: MotorSpec, volts: number): number {
  return interp(spec, volts, (p) => p.torqueNm / p.currentA)
}

export function stallNmAt(spec: MotorSpec, volts: number): number {
  return interp(spec, volts, (p) => p.torqueNm)
}

/** No-load output speed in °/s. */
export function noLoadDegSAt(spec: MotorSpec, volts: number): number {
  return interp(spec, volts, (p) => p.noLoadRpm * 6)
}

export const PWM_FULL = 885

// Colour ramps for the loss maps, one set per theme. Sequential is a single
// teal that starts at the card surface and steps evenly in OKLab lightness:
// more loss is darker on paper, brighter on the dark ground. Diverging runs
// from the console's blue over a neutral to its red. Both are interpolated in
// OKLab, so equal steps in value read as equal steps in colour.

import type { ThemeName } from '../../theme/palette'

const STOPS: Record<ThemeName, { seq: string[]; div: string[] }> = {
  light: {
    seq: ['#f2f8f8', '#bde0e3', '#8ac7cf', '#52adbc', '#2391a4', '#197386', '#115668', '#083c4a'],
    div: ['#1d4ed8', '#f0efeb', '#b3261e'],
  },
  dark: {
    seq: ['#1a2a35', '#1c445a', '#18617e', '#1d7f9e', '#279ebd', '#40bed8', '#6edcef', '#b3f6fd'],
    div: ['#60a5fa', '#363844', '#f87171'],
  },
}

type Triple = [number, number, number]

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const toSrgb = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055)

function hexToOklab(hex: string): Triple {
  const [r, g, b] = [1, 3, 5].map((i) => toLinear(parseInt(hex.slice(i, i + 2), 16) / 255))
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ]
}

function oklabToRgb([L, a, b]: Triple): Triple {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]
  return linear.map((c) => Math.round(255 * Math.min(1, Math.max(0, toSrgb(Math.max(0, c)))))) as Triple
}

/** 256 RGB triples along the stops. */
export type Lut = Uint8ClampedArray

function buildLut(stops: string[]): Lut {
  const labs = stops.map(hexToOklab)
  const lut = new Uint8ClampedArray(256 * 3)
  for (let i = 0; i < 256; i++) {
    const t = (i / 255) * (labs.length - 1)
    const k = Math.min(labs.length - 2, Math.floor(t))
    const f = t - k
    lut.set(oklabToRgb(labs[k].map((v, n) => v + (labs[k + 1][n] - v) * f) as Triple), i * 3)
  }
  return lut
}

export interface Ramps {
  seq: Lut
  div: Lut
}

const built: Partial<Record<ThemeName, Ramps>> = {}

export function rampsFor(theme: ThemeName): Ramps {
  return (built[theme] ??= { seq: buildLut(STOPS[theme].seq), div: buildLut(STOPS[theme].div) })
}

/** Index of the LUT entry for a value between lo and hi, clamped. */
export function lutIndex(value: number, lo: number, hi: number): number {
  return Math.round(Math.max(0, Math.min(1, (value - lo) / (hi - lo))) * 255) * 3
}

export function lutColor(lut: Lut, value: number, lo: number, hi: number): string {
  const i = lutIndex(value, lo, hi)
  return `rgb(${lut[i]} ${lut[i + 1]} ${lut[i + 2]})`
}

/** The ramp as a CSS gradient, sampled densely enough to match the canvas. */
export function lutGradient(lut: Lut): string {
  const samples = Array.from({ length: 17 }, (_, n) => {
    const i = Math.round((n / 16) * 255) * 3
    return `rgb(${lut[i]} ${lut[i + 1]} ${lut[i + 2]})`
  })
  return `linear-gradient(90deg, ${samples.join(', ')})`
}

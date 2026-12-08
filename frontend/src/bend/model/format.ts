// Number formats shared by the explorer's tiles, legends, tooltips and table.

import type { MeasuredPoint } from './frictionModel'

/** A value at about three significant digits, trailing zeros dropped. */
export function fmtN(v: number): string {
  if (!Number.isFinite(v)) return '–'
  const a = Math.abs(v)
  const s = a >= 100 ? v.toFixed(0) : a >= 10 ? v.toFixed(1) : a >= 1 ? v.toFixed(2) : a >= 0.01 ? v.toFixed(3) : v.toPrecision(2)
  return s.includes('.') && !s.includes('e') ? s.replace(/0+$/, '').replace(/\.$/, '') : s
}

export const pct = (v: number) => `${v.toFixed(1)} %`

export const signed = (v: number) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}`

export const signedPp = (v: number) => `${signed(v)} pp`

export const bendLabel = (pt: MeasuredPoint) => `R${fmtN(pt.radiusMm)}·${fmtN(pt.angleDeg)}°`

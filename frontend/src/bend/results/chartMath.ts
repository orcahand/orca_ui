// Scales, ticks, the session time axis, formats and colour maths for the
// results charts. No DOM, no React.

export const scale = (d0: number, d1: number, r0: number, r1: number) => (v: number) =>
  r0 + ((v - d0) / (d1 - d0 || 1)) * (r1 - r0)

function tickStep(span: number, target: number): number {
  const mag = 10 ** Math.floor(Math.log10(span / target))
  return [1, 2, 5, 10].map((m) => m * mag).find((step) => span / step <= target + 1e-9) ?? 10 * mag
}

export function ticks(min: number, max: number, target = 5): number[] {
  const step = tickStep(max - min || 1, target)
  const out: number[] = []
  for (let v = Math.ceil(min / step - 1e-9) * step; v <= max + step * 1e-9; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v)
  return out
}

/** The first tick at or above the value, so the top gridline closes the plot. */
export function niceMax(value: number, target = 5): number {
  if (!(value > 0)) return 1
  const step = tickStep(value, target)
  return Math.ceil(value / step - 1e-9) * step
}

/** A domain widened to whole tick steps, with its ticks. */
export function niceDomain(low: number, high: number, target = 5): { min: number; max: number; ticks: number[] } {
  const step = tickStep(high - low || 1, target)
  const min = Math.floor(low / step + 1e-9) * step
  const max = Math.ceil(high / step - 1e-9) * step
  return { min, max: max > min ? max : min + step, ticks: ticks(min, max > min ? max : min + step, target + 1) }
}

const MINUTE_MS = 60_000
const TIME_STEPS_MIN = [5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10080]

/** Ticks on round local times. */
export function timeTicks(min: number, max: number, target = 6): number[] {
  const step = (TIME_STEPS_MIN.find((m) => (max - min) / (m * MINUTE_MS) <= target) ?? 20160) * MINUTE_MS
  const zone = new Date(min).getTimezoneOffset() * MINUTE_MS
  const out: number[] = []
  for (let t = Math.ceil((min - zone) / step) * step + zone; t <= max; t += step) out.push(t)
  return out
}

export interface Session {
  start: number // ms, the span drawn
  end: number
  x0: number
  x1: number
  gapH: number // hours since the session before
}

/**
 * A time axis that skips the idle hours: runs closer than `gapMs` form a
 * session, every session is drawn at the same px per hour, and the breaks
 * between them shrink to `gapPx` at most.
 */
export function sessions(times: number[], x0: number, x1: number, gapMs = 3 * 3_600_000, gapPx = 34): Session[] {
  const spans: { first: number; last: number }[] = []
  for (const t of [...times].sort((a, b) => a - b)) {
    const open = spans[spans.length - 1]
    if (open && t - open.last <= gapMs) open.last = t
    else spans.push({ first: t, last: t })
  }
  const gap = Math.min(gapPx, (0.4 * (x1 - x0)) / Math.max(1, spans.length - 1))
  const room = x1 - x0 - gap * (spans.length - 1)
  const least = Math.min(90, room / spans.length)
  const pad = 10 * MINUTE_MS
  const length = (i: number) => spans[i].last - spans[i].first + 2 * pad
  // Sessions too short for `least` px get exactly that; the others share the rest at one rate.
  const floored = new Set<number>()
  let rate = 0
  for (;;) {
    const free = spans.map((_, i) => i).filter((i) => !floored.has(i))
    if (free.length === 0) break
    rate = (room - least * floored.size) / free.reduce((sum, i) => sum + length(i), 0)
    const short = free.filter((i) => rate * length(i) < least - 1e-6)
    if (short.length === 0) break
    for (const i of short) floored.add(i)
  }
  if (floored.size === spans.length) rate = room / spans.length / (2 * pad)
  let cursor = x0
  return spans.map((span, i) => {
    const width = floored.size === spans.length ? room / spans.length : floored.has(i) ? least : rate * length(i)
    const half = width / rate / 2
    const mid = (span.first + span.last) / 2
    const out = { start: mid - half, end: mid + half, x0: cursor, x1: cursor + width, gapH: i ? (span.first - spans[i - 1].last) / 3_600_000 : 0 }
    cursor += width + gap
    return out
  })
}

/** Where a time falls on a sessions axis; between sessions it lands in the break. */
export function sessionX(list: Session[], t: number): number {
  for (let i = 0; i < list.length; i++) {
    const s = list[i]
    if (t <= s.end || i === list.length - 1) {
      if (t >= s.start || i === 0) return s.x0 + ((t - s.start) / (s.end - s.start)) * (s.x1 - s.x0)
      const before = list[i - 1]
      return before.x1 + ((t - before.end) / (s.start - before.end)) * (s.x0 - before.x1)
    }
  }
  return list[0]?.x0 ?? 0
}

export const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
export const dayOf = (t: number) => new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' })
export const signed = (v: number, digits: number) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(digits)}`
export const hours = (h: number) => (h < 1 ? `${Math.round(h * 60)} min` : h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} d`)

export const SHAPES = ['circle', 'square', 'triangle', 'diamond', 'down', 'cross'] as const
export type Shape = (typeof SHAPES)[number]
export const shapeAt = (index: number): Shape => SHAPES[((index % SHAPES.length) + SHAPES.length) % SHAPES.length]

export interface Spot {
  x: number
  y: number
}

/** The spot closest to the pointer, within reach — the pointer never has to land on a mark. */
export function nearest<T extends Spot>(spots: T[], x: number, y: number, reach = 32): T | null {
  let best: T | null = null
  let bestD = reach * reach
  for (const spot of spots) {
    const d = (spot.x - x) ** 2 + (spot.y - y) ** 2
    if (d <= bestD) {
      best = spot
      bestD = d
    }
  }
  return best
}

export function mixHex(a: string, b: string, t: number): [number, number, number] {
  const parse = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
  const [ca, cb] = [parse(a), parse(b)]
  return [0, 1, 2].map((i) => ca[i] + (cb[i] - ca[i]) * t) as [number, number, number]
}

export const rgb = (c: [number, number, number]) => `rgb(${c.map(Math.round).join(' ')})`

export function luminance(c: [number, number, number]): number {
  const [r, g, b] = c.map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

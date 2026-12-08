// Live per-motor readouts at display rate, without React re-rendering on
// every 10 Hz sample: components register a callback that mutates DOM refs.
// Also keeps the short history the bench charts draw from, the Load mode's
// goal current sampled in lockstep, and an hour of motor temperatures.

import { useEffect, useRef } from 'react'
import type { LatestFrames } from '../state/streamStore'
import { subscribeFrames } from '../state/streamStore'
import { RingBuffer } from '../state/ringBuffer'

export const HISTORY_S = 30
// motors.state arrives at 10 Hz: room for the longest chart window (120 s).
const HISTORY_CAPACITY = 2048

export const benchHistory = {
  time: new RingBuffer(HISTORY_CAPACITY, Float64Array), // epoch seconds
  positions: new Map<string, RingBuffer>(),
  currents: new Map<string, RingBuffer>(),
  // What a load run publishes, sampled in lockstep: the load's Goal
  // Current, and in closed control the DUT's target and achieved effort.
  loadGoal: new RingBuffer(HISTORY_CAPACITY),
  dutTarget: new RingBuffer(HISTORY_CAPACITY),
  dutEffort: new RingBuffer(HISTORY_CAPACITY),
}

// Temperatures move over minutes: one sample every TEMP_EVERY_S, an hour back.
export const TEMP_EVERY_S = 2
const TEMP_CAPACITY = 3600 / TEMP_EVERY_S

export const tempHistory = {
  time: new RingBuffer(TEMP_CAPACITY, Float64Array), // epoch seconds
  temps: new Map<string, RingBuffer>(),
}

const liveLoad = { goal: NaN, target: NaN, effort: NaN }
const num = (v: number | null | undefined) => (v === null || v === undefined ? NaN : v)

/** What the next samples record; NaN where no load run publishes it. */
export function setLiveLoad(live: { goal?: number | null; target?: number | null; effort?: number | null } | null): void {
  liveLoad.goal = num(live?.goal)
  liveLoad.target = num(live?.target)
  liveLoad.effort = num(live?.effort)
}

function ring(map: Map<string, RingBuffer>, id: string, capacity = HISTORY_CAPACITY): RingBuffer {
  let buffer = map.get(id)
  if (!buffer) {
    buffer = new RingBuffer(capacity)
    map.set(id, buffer)
  }
  return buffer
}

let lastRecorded = 0
let lastTemp = 0
let recorderInstalled = false

// One recorder for the page, installed on first use: every new motors.state
// sample lands in the rings exactly once, however many components listen.
function installRecorder(): void {
  if (recorderInstalled) return
  recorderInstalled = true
  subscribeFrames((frames) => {
    const t = frames.motors.tState
    if (!t || t === lastRecorded) return
    lastRecorded = t
    benchHistory.time.push(t / 1000)
    benchHistory.loadGoal.push(liveLoad.goal)
    benchHistory.dutTarget.push(liveLoad.target)
    benchHistory.dutEffort.push(liveLoad.effort)
    const ids = new Set([
      ...benchHistory.positions.keys(),
      ...Object.keys(frames.motors.positions),
    ])
    for (const id of ids) {
      ring(benchHistory.positions, id).push(frames.motors.positions[id] ?? NaN)
      ring(benchHistory.currents, id).push(frames.motors.currents[id] ?? NaN)
    }
    if (t / 1000 - lastTemp < TEMP_EVERY_S) return
    lastTemp = t / 1000
    tempHistory.time.push(lastTemp)
    for (const id of new Set([...tempHistory.temps.keys(), ...Object.keys(frames.motors.temps)])) {
      ring(tempHistory.temps, id, TEMP_CAPACITY).push(frames.motors.temps[id] ?? NaN)
    }
  })
}

/** The last `windowS` seconds of the given rings, aligned on the shared
 *  time ring and anchored to the wall clock (so the trace scrolls instead of
 *  shimmering with sample jitter): [x, ...one column per ring]. */
export function windowColumns(
  rings: ({ snapshot(): Float64Array } | undefined)[],
  windowS: number = HISTORY_S,
  timeRing: RingBuffer = benchHistory.time,
): (number | null)[][] | null {
  const time = timeRing.snapshot()
  if (time.length < 2) return null
  const nowS = Date.now() / 1000
  let first = 0
  while (first < time.length && time[first] - nowS < -windowS) first += 1
  const xs: number[] = []
  for (let i = first; i < time.length; i++) xs.push(time[i] - nowS)
  const data: (number | null)[][] = [xs]
  for (const ring of rings) {
    const values = ring ? ring.snapshot() : new Float64Array(0)
    // Rings are pushed in lockstep with time; a motor that joined late
    // is shorter at the front.
    const offset = values.length - time.length
    const column: (number | null)[] = []
    for (let i = first; i < time.length; i++) {
      const v = values[i + offset]
      column.push(v === undefined || Number.isNaN(v) ? null : v)
    }
    data.push(column)
  }
  return data
}

export function useMotorLive(callback: (frames: LatestFrames) => void): void {
  const ref = useRef(callback)
  ref.current = callback
  useEffect(() => {
    installRecorder()
    return subscribeFrames((frames) => ref.current(frames))
  }, [])
}

export function formatDeg(value: number | null | undefined, digits = 1): string {
  return value === null || value === undefined || Number.isNaN(value)
    ? '—'
    : `${value.toFixed(digits)}°`
}

export function formatMa(value: number | null | undefined): string {
  return value === null || value === undefined || Number.isNaN(value)
    ? '—'
    : `${Math.round(value)} mA`
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—'
  const s = Math.max(0, Math.round(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`
  if (m > 0) return `${m}m ${String(r).padStart(2, '0')}s`
  return `${r}s`
}

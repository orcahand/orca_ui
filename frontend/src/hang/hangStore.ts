// The hanging-weight page's settings: a tube test or a motor calibration,
// which motors sit this run out (every motor on the bench lifts by default),
// which stations have a PTFE liner in their tube, the angle between each
// motor and its bearing,
// the weight each one lifts, the stroke speed, and how long to run (cycles or
// hours). Kept in localStorage, so last night's setup comes back.

import { create } from 'zustand'
import type { HangRunType } from '../api/types'

const KEY = 'orca-ui.bench.hang'

export type RunBy = 'cycles' | 'hours'

export interface HangSettings {
  runType: HangRunType
  skipped: number[]
  ptfe: number[]
  angles: Record<string, number>
  massKg: number
  speedDegS: number
  runBy: RunBy
  cycles: number
  durationH: number
}

export const DEFAULT_HANG: HangSettings = {
  runType: 'tube',
  skipped: [],
  ptfe: [],
  angles: {},
  massKg: 1.0,
  speedDegS: 180,
  runBy: 'hours',
  cycles: 1000,
  durationH: 12,
}

function load(): HangSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    const s = { ...DEFAULT_HANG }
    for (const k of Object.keys(DEFAULT_HANG) as (keyof HangSettings)[]) if (k in saved) Object.assign(s, { [k]: saved[k] })
    return s
  } catch {
    return DEFAULT_HANG
  }
}

interface HangState {
  s: HangSettings
  patch(p: Partial<HangSettings>): void
}

export const useHangStore = create<HangState>((set, get) => ({
  s: load(),
  patch: (p) => {
    const s = { ...get().s, ...p }
    set({ s })
    try {
      localStorage.setItem(KEY, JSON.stringify(s))
    } catch {
      /* storage disabled: settings just do not persist */
    }
  },
}))

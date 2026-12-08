// The friction model as the operator has dialled it in, and how the explorer
// shows it: absolute or relative units, the tensions compared, the map ranges
// and colour scales, the pinned point. Kept in localStorage, so the model
// survives a reload and other panels can predict with it.
//
// The model itself is always the absolute parameter set. In relative mode the
// stiffness number Γ stands in for EI at the nominal tension; changing one
// rewrites the other, so both modes describe the same tube.

import { create } from 'zustand'
import { DEFAULT_MODEL, type ModelParams, referenceRadius, stiffnessNumber } from './frictionModel'

const KEY = 'orca-ui.bench.bend.model'

export type UnitsMode = 'abs' | 'rel'

export interface ModelView {
  mode: UnitsMode
  forceN: number // nominal tension
  forceLoN: number // the two tensions map 3 compares
  forceHiN: number
  gamma: number // Γ at the nominal tension, relative mode
  phiLo: number // compared tensions as multiples of the nominal one, relative mode
  phiHi: number
  radiusMinMm: number
  radiusMaxMm: number
  rhoMin: number // map range in ρ = R/R*, relative mode
  rhoMax: number
  angleMinDeg: number
  angleMaxDeg: number
  lossMaxPct: number // top of the loss colour scale
  isoPct: number // loss level traced on map 3
  deltaMaxPp: number // ± range of map 3's colour scale
  pin: { x: number; angleDeg: number } // x in mm, or in ρ in relative mode
}

export type ViewKey = Exclude<keyof ModelView, 'mode' | 'pin'>
export type ModelKey = keyof ModelParams | ViewKey

export const DEFAULT_VIEW: ModelView = {
  mode: 'abs',
  forceN: 20,
  forceLoN: 5,
  forceHiN: 50,
  gamma: stiffnessNumber(DEFAULT_MODEL, 20),
  phiLo: 0.25,
  phiHi: 2.5,
  radiusMinMm: 5,
  radiusMaxMm: 60,
  rhoMin: 1,
  rhoMax: 12,
  angleMinDeg: 0,
  angleMaxDeg: 120,
  lossMaxPct: 30,
  isoPct: 5,
  deltaMaxPp: 10,
  pin: { x: 10, angleDeg: 90 },
}

/** The range each control offers. A fit, or Γ ↔ EI, may leave a value outside it. */
export const LIMITS: Record<ModelKey, [number, number]> = {
  d: [0.1, 2],
  sigma: [1, 40],
  EI: [10, 5000],
  mu0: [0, 0.3],
  k: [0, 2],
  fmin: [0, 1],
  forceN: [1, 100],
  forceLoN: [0.5, 100],
  forceHiN: [1, 200],
  gamma: [0.001, 10],
  phiLo: [0.05, 1],
  phiHi: [1, 10],
  radiusMinMm: [0.5, 30],
  radiusMaxMm: [5, 150],
  rhoMin: [0.05, 5],
  rhoMax: [1, 30],
  angleMinDeg: [0, 90],
  angleMaxDeg: [30, 360],
  lossMaxPct: [5, 100],
  isoPct: [1, 60],
  deltaMaxPp: [1, 50],
}

const PARAM_KEYS = Object.keys(DEFAULT_MODEL) as (keyof ModelParams)[]
const VIEW_KEYS = (Object.keys(DEFAULT_VIEW) as (keyof ModelView)[]).filter((k): k is ViewKey => k !== 'mode' && k !== 'pin')

const isParamKey = (key: ModelKey): key is keyof ModelParams => key in DEFAULT_MODEL

export const valueOf = (s: { params: ModelParams; view: ModelView }, key: ModelKey): number =>
  isParamKey(key) ? s.params[key] : s.view[key]

const limited = (key: ModelKey, v: number) => Math.min(LIMITS[key][1], Math.max(LIMITS[key][0], v))

// A stored number is kept when it could have been set here: positive where the control starts above zero.
const usable = (key: ModelKey, v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && (LIMITS[key][0] > 0 ? v > 0 : v >= 0)

/** The same view in the other units: ranges, compared tensions and the pin carried over. */
function inMode(params: ModelParams, view: ModelView, mode: UnitsMode): ModelView {
  if (mode === view.mode) return view
  const rs = referenceRadius(params, view.forceN)
  if (mode === 'abs') return { ...view, mode, pin: { ...view.pin, x: view.pin.x * rs } }
  return {
    ...view,
    mode,
    gamma: stiffnessNumber(params, view.forceN),
    rhoMin: limited('rhoMin', +(view.radiusMinMm / rs).toFixed(2)),
    rhoMax: limited('rhoMax', +(view.radiusMaxMm / rs).toFixed(1)),
    phiLo: limited('phiLo', view.forceLoN / view.forceN),
    phiHi: limited('phiHi', view.forceHiN / view.forceN),
    pin: { ...view.pin, x: view.pin.x / rs },
  }
}

function load(): { params: ModelParams; view: ModelView } {
  const params = { ...DEFAULT_MODEL }
  const view = { ...DEFAULT_VIEW }
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    for (const k of PARAM_KEYS) if (usable(k, saved.params?.[k])) params[k] = saved.params[k]
    for (const k of VIEW_KEYS) if (usable(k, saved.view?.[k])) view[k] = saved.view[k]
    if (saved.view?.mode === 'abs' || saved.view?.mode === 'rel') view.mode = saved.view.mode
    const pin = saved.view?.pin
    if (Number.isFinite(pin?.x) && Number.isFinite(pin?.angleDeg)) view.pin = { x: pin.x, angleDeg: pin.angleDeg }
  } catch {
    /* unreadable storage: the defaults stand */
  }
  return { params, view }
}

interface BendModelState {
  params: ModelParams
  view: ModelView
  /** μ₀ and k as they were before the last fit, until it is undone or the model reset. */
  fitUndo: Pick<ModelParams, 'mu0' | 'k'> | null
  setValue(key: ModelKey, value: number): void
  setMode(mode: UnitsMode): void
  setPin(pin: ModelView['pin']): void
  applyFit(params: ModelParams): void
  undoFit(): void
  reset(): void
}

export const useBendModelStore = create<BendModelState>((set, get) => {
  const commit = (next: Partial<Pick<BendModelState, 'params' | 'view' | 'fitUndo'>>) => {
    set(next)
    const { params, view } = get()
    try {
      localStorage.setItem(KEY, JSON.stringify({ params, view }))
    } catch {
      /* storage disabled: the model just does not persist */
    }
  }
  return {
    ...load(),
    fitUndo: null,

    setValue: (key, value) => {
      const { params, view } = get()
      if (isParamKey(key)) commit({ params: { ...params, [key]: value } })
      else if (key === 'gamma') {
        const rs = referenceRadius(params, view.forceN)
        const EI = (view.forceN * rs * rs) / (Math.PI ** 2 * value)
        commit({ view: { ...view, gamma: value }, params: { ...params, EI } })
      } else commit({ view: { ...view, [key]: value } })
    },

    setMode: (mode) => {
      const { params, view } = get()
      if (mode !== view.mode) commit({ view: inMode(params, view, mode) })
    },

    setPin: (pin) => commit({ view: { ...get().view, pin } }),

    applyFit: (next) => {
      const { mu0, k } = get().params
      commit({ params: next, fitUndo: { mu0, k } })
    },

    undoFit: () => {
      const { params, fitUndo } = get()
      if (fitUndo) commit({ params: { ...params, ...fitUndo }, fitUndo: null })
    },

    reset: () =>
      commit({
        params: { ...DEFAULT_MODEL },
        view: inMode(DEFAULT_MODEL, DEFAULT_VIEW, get().view.mode),
        fitUndo: null,
      }),
  }
})

/** The model as currently dialled in, for predictions outside the explorer. */
export function currentModelParams(): ModelParams {
  return useBendModelStore.getState().params
}

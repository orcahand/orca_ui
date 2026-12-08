// Friction of a cord pulled through a bent Bowden tube. Capstan friction whose
// coefficient rises with the line pressure on the liner, integrated along the
// bend:  dF/dθ = −μ_eff·F,  μ_eff = μ₀·[1 + k·min(12, (p/σ)²)],  p = F/(R·d).
// Under load the tube may straighten: with arc length L = R₀·θ₀ and
// β = F·L²/(π²·EI), the angle left is θ₀·[f_min + (1 − f_min)/(1 + β)] at
// radius L/θ_eff.
//
// In relative units (ρ = R/R*, R* = F/(σ·d), Γ = F·R*²/(π²·EI)) the loss
// depends only on ρ, θ₀, Γ and the three shape numbers, so one evaluation
// covers every force; φ scales the force against the one R* and Γ were taken at.

export interface ModelParams {
  d: number // cord diameter, mm
  sigma: number // liner reference pressure, N/mm²
  EI: number // tube bending stiffness, N·mm²
  mu0: number // base friction coefficient
  k: number // plowing gain
  fmin: number // share of the wrap angle a fully straightened tube keeps
}

export const DEFAULT_MODEL: ModelParams = { d: 0.39, sigma: 10, EI: 350, mu0: 0.193, k: 0.11, fmin: 0.35 }

export type FrictionShape = Pick<ModelParams, 'mu0' | 'k' | 'fmin'>

export interface MeasuredPoint {
  radiusMm: number
  angleDeg: number
  forceN: number
  lossPct: number
  label?: string
  color?: string // a literal colour (hex, rgb()); the canvas cannot resolve a CSS variable
}

const STEPS = 80
const PRESSURE_CAP = 12
export const toRad = (deg: number) => (deg * Math.PI) / 180
export const toDeg = (rad: number) => (rad * 180) / Math.PI

/** R*: the bend radius at which the cord presses on the liner at exactly sigma, mm. */
export const referenceRadius = (p: Pick<ModelParams, 'd' | 'sigma'>, forceN: number) => forceN / (p.sigma * p.d)

/** Γ: how easily the tube straightens under forceN. */
export function stiffnessNumber(p: Pick<ModelParams, 'd' | 'sigma' | 'EI'>, forceN: number): number {
  const rs = referenceRadius(p, forceN)
  return (forceN * rs * rs) / (Math.PI ** 2 * p.EI)
}

/** The bend left once the tube has straightened, relative units (angle in rad). */
export function straighten(fmin: number, rho0: number, th0: number, gamma: number, phi: number): { th: number; rho: number } {
  if (!(th0 > 0)) return { th: th0, rho: rho0 }
  const beta = phi * gamma * rho0 * rho0 * th0 * th0
  const th = th0 * (fmin + (1 - fmin) / (1 + beta))
  return { th, rho: (rho0 * th0) / th }
}

/** Tension lost through the bend in % of the tension going in, relative units (angle in rad). */
export function relativeLoss(s: FrictionShape, rho0: number, th0: number, gamma: number, phi: number, deform: boolean): number {
  const { th, rho } = deform ? straighten(s.fmin, rho0, th0, gamma, phi) : { th: th0, rho: rho0 }
  const dth = th / STEPS
  let f = 1
  for (let step = 0; step < STEPS; step++) {
    const q = (phi * f) / rho
    f *= Math.exp(-s.mu0 * (1 + s.k * Math.min(PRESSURE_CAP, q * q)) * dth)
  }
  return (1 - f) * 100
}

/** Tension lost through the bend, % of the tension going in. deform lets the tube straighten under load. */
export function lossPct(p: ModelParams, radiusMm: number, angleDeg: number, forceN: number, deform = true): number {
  if (!(angleDeg > 0)) return 0
  const th = toRad(angleDeg)
  // No tension, no line pressure and no straightening: plain Euler–Eytelwein.
  if (!(forceN > 0)) return (1 - Math.exp(-p.mu0 * th)) * 100
  return relativeLoss(p, radiusMm / referenceRadius(p, forceN), th, stiffnessNumber(p, forceN), 1, deform)
}

/** What is left of the bend once the tube has straightened under forceN. */
export function effectiveBend(
  p: ModelParams,
  radiusMm: number,
  angleDeg: number,
  forceN: number,
): { angleDeg: number; radiusMm: number } {
  if (!(angleDeg > 0) || !(forceN > 0)) return { angleDeg: Math.max(0, angleDeg), radiusMm }
  const rs = referenceRadius(p, forceN)
  const { th, rho } = straighten(p.fmin, radiusMm / rs, toRad(angleDeg), stiffnessNumber(p, forceN), 1)
  return { angleDeg: toDeg(th), radiusMm: rho * rs }
}

/** A point the model can be compared with: a real bend at a real tension. */
export const isMeasured = (pt: MeasuredPoint) =>
  [pt.radiusMm, pt.angleDeg, pt.forceN, pt.lossPct].every(Number.isFinite) &&
  pt.radiusMm > 0 && pt.angleDeg >= 0 && pt.forceN > 0

/** Measured − model in percentage points, each point at its own force with straightening. */
export function residuals(points: MeasuredPoint[], p: ModelParams): number[] {
  return points.map((pt) => pt.lossPct - lossPct(p, pt.radiusMm, pt.angleDeg, pt.forceN, true))
}

export function rmsOf(values: number[]): number {
  return values.length ? Math.sqrt(values.reduce((sum, v) => sum + v * v, 0) / values.length) : 0
}

export type FitKey = 'mu0' | 'k'

// How far a fit may take each parameter: wide enough for an unlined tube.
export const FIT_BOUNDS: Record<FitKey, [number, number]> = { mu0: [0, 1], k: [0, 20] }

const sumSquares = (values: number[]) => values.reduce((sum, v) => sum + v * v, 0)

// Solves A·x = b for the one or two free parameters; null when singular.
function solveSmall(a: number[][], b: number[]): number[] | null {
  if (b.length === 1) return a[0][0] > 0 ? [b[0] / a[0][0]] : null
  const det = a[0][0] * a[1][1] - a[0][1] * a[1][0]
  if (!(Math.abs(det) > 1e-300)) return null
  return [(b[0] * a[1][1] - b[1] * a[0][1]) / det, (a[0][0] * b[1] - a[1][0] * b[0]) / det]
}

/**
 * Least-squares fit of the chosen parameters to the measured losses (each
 * point at its own force, straightening on); the others stay as given.
 * Levenberg–Marquardt inside FIT_BOUNDS. Null with fewer usable points than
 * free parameters.
 */
export function fitModel(
  points: MeasuredPoint[],
  p: ModelParams,
  free: FitKey[],
): { params: ModelParams; rms: number; n: number } | null {
  const used = points.filter(isMeasured)
  const keys = [...new Set(free)]
  if (used.length < keys.length) return null

  const paramsAt = (x: number[]): ModelParams => {
    const next = { ...p }
    keys.forEach((key, i) => (next[key] = x[i]))
    return next
  }
  const clamp = (x: number[]) => x.map((v, i) => Math.min(FIT_BOUNDS[keys[i]][1], Math.max(FIT_BOUNDS[keys[i]][0], v)))
  const residualsAt = (x: number[]) => residuals(used, paramsAt(x))

  let x = clamp(keys.map((key) => p[key]))
  let res = residualsAt(x)
  let cost = sumSquares(res)
  let damping = 1e-3

  let settled = keys.length === 0
  for (let iter = 0; iter < 80 && !settled; iter++) {
    const columns = keys.map((key, j) => {
      const h = Math.max(1e-6, 1e-4 * Math.abs(x[j]))
      const [lo, hi] = FIT_BOUNDS[key]
      const up = Math.min(hi, x[j] + h)
      const down = Math.max(lo, x[j] - h)
      const above = residualsAt(x.map((v, i) => (i === j ? up : v)))
      const below = residualsAt(x.map((v, i) => (i === j ? down : v)))
      return above.map((v, i) => (v - below[i]) / (up - down))
    })
    const normal = columns.map((a) => columns.map((b) => a.reduce((sum, v, i) => sum + v * b[i], 0)))
    const gradient = columns.map((a) => a.reduce((sum, v, i) => sum + v * res[i], 0))

    let improved = false
    for (let attempt = 0; attempt < 16 && !improved; attempt++) {
      const damped = normal.map((row, i) => row.map((v, j) => (i === j ? v * (1 + damping) + 1e-12 : v)))
      const step = solveSmall(damped, gradient.map((g) => -g))
      const next = step ? clamp(x.map((v, i) => v + step[i])) : null
      const nextRes = next ? residualsAt(next) : null
      const nextCost = nextRes ? sumSquares(nextRes) : Infinity
      if (next && nextRes && nextCost < cost) {
        const gain = cost - nextCost
        x = next
        res = nextRes
        cost = nextCost
        damping = Math.max(1e-9, damping / 3)
        improved = true
        settled = gain <= 1e-14 * (1 + cost)
      } else {
        damping *= 4
      }
    }
    settled ||= !improved
  }

  return { params: paramsAt(x), rms: rmsOf(res), n: used.length }
}

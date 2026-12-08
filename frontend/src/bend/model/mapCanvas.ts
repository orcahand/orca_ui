// The explorer's three maps over (bend radius, wrap angle): the loss grid,
// marching-squares contours with inline labels, axes, the measured points laid
// over the field, and the crosshair/pin overlay. Plain canvas drawing; the
// component decides when to call it.

import {
  type FrictionShape,
  type MeasuredPoint,
  type ModelParams,
  referenceRadius,
  relativeLoss,
  stiffnessNumber,
  straighten,
  toDeg,
  toRad,
} from './frictionModel'
import type { ModelView, UnitsMode } from './modelStore'
import { type Lut, lutColor, lutIndex, type Ramps } from './ramps'

export const NX = 120
export const NY = 96

const MARGIN = { l: 46, r: 10, t: 10, b: 40 }
const FONT = `'Space Mono', monospace`
const DOT_SPACING = 12

/** What the maps are drawn for: units, the nominal Γ, the compared tensions, the ranges. */
export interface Setup {
  mode: UnitsMode
  rs: number | null // R* at the nominal tension, mm; null in relative mode
  unit: number // one x step in R*: rs, or 1 in relative mode
  gamma: number
  phiLo: number
  phiHi: number
  xMin: number
  xMax: number
  yMin: number
  yMax: number
}

export function setupOf(params: ModelParams, view: ModelView): Setup {
  const y = { yMin: Math.min(view.angleMinDeg, view.angleMaxDeg - 5), yMax: view.angleMaxDeg }
  if (view.mode === 'rel')
    return {
      mode: 'rel',
      rs: null,
      unit: 1,
      gamma: view.gamma,
      phiLo: view.phiLo,
      phiHi: view.phiHi,
      xMin: Math.min(view.rhoMin, view.rhoMax - 0.05),
      xMax: view.rhoMax,
      ...y,
    }
  const rs = referenceRadius(params, view.forceN)
  return {
    mode: 'abs',
    rs,
    unit: rs,
    gamma: stiffnessNumber(params, view.forceN),
    phiLo: view.forceLoN / view.forceN,
    phiHi: view.forceHiN / view.forceN,
    xMin: Math.min(view.radiusMinMm, view.radiusMaxMm - 0.5),
    xMax: view.radiusMaxMm,
    ...y,
  }
}

export interface PointEval {
  rho: number
  rigid: number // loss, tube keeps its shape
  deformed: number // loss, tube straightens
  angleEff: number // °
  rhoEff: number
  lo: number // loss at the low and the high compared tension
  hi: number
  delta: number // hi − lo
}

export function evalPoint(shape: FrictionShape, s: Setup, x: number, angleDeg: number): PointEval {
  const rho = x / s.unit
  const th = toRad(angleDeg)
  const bend = straighten(shape.fmin, rho, th, s.gamma, 1)
  const lo = relativeLoss(shape, rho, th, s.gamma, s.phiLo, true)
  const hi = relativeLoss(shape, rho, th, s.gamma, s.phiHi, true)
  return {
    rho,
    rigid: relativeLoss(shape, rho, th, s.gamma, 1, false),
    deformed: relativeLoss(shape, rho, th, s.gamma, 1, true),
    angleEff: toDeg(bend.th),
    rhoEff: bend.rho,
    lo,
    hi,
    delta: hi - lo,
  }
}

export interface Grid {
  rigid: Float32Array
  deformed: Float32Array
  angleEff: Float32Array
  lo: Float32Array
  hi: Float32Array
  delta: Float32Array
}

/** Every map quantity at the cell centres, row by row from the lowest angle. */
export function computeGrid(shape: FrictionShape, s: Setup): Grid {
  const n = NX * NY
  const grid: Grid = {
    rigid: new Float32Array(n),
    deformed: new Float32Array(n),
    angleEff: new Float32Array(n),
    lo: new Float32Array(n),
    hi: new Float32Array(n),
    delta: new Float32Array(n),
  }
  for (let i = 0; i < NY; i++) {
    const angleDeg = s.yMin + ((i + 0.5) / NY) * (s.yMax - s.yMin)
    for (let j = 0; j < NX; j++) {
      const x = s.xMin + ((j + 0.5) / NX) * (s.xMax - s.xMin)
      const r = evalPoint(shape, s, x, angleDeg)
      const idx = i * NX + j
      grid.rigid[idx] = r.rigid
      grid.deformed[idx] = r.deformed
      grid.angleEff[idx] = r.angleEff
      grid.lo[idx] = r.lo
      grid.hi[idx] = r.hi
      grid.delta[idx] = r.delta
    }
  }
  return grid
}

// --- contours ---

type Edge = 'l' | 'r' | 't' | 'b'
type Segment = [[number, number], [number, number]]

const CASES: Record<number, [Edge, Edge][]> = {
  1: [['l', 'b']],
  2: [['b', 'r']],
  3: [['l', 'r']],
  4: [['r', 't']],
  5: [['l', 'b'], ['r', 't']],
  6: [['b', 't']],
  7: [['l', 't']],
  8: [['l', 't']],
  9: [['b', 't']],
  10: [['b', 'r'], ['l', 't']],
  11: [['r', 't']],
  12: [['l', 'r']],
  13: [['b', 'r']],
  14: [['l', 'b']],
}

/** Marching squares over the grid, in cell coordinates. */
function contour(z: Float32Array, level: number): Segment[] {
  const segments: Segment[] = []
  for (let i = 0; i < NY - 1; i++)
    for (let j = 0; j < NX - 1; j++) {
      const a = z[i * NX + j]
      const b = z[i * NX + j + 1]
      const c = z[(i + 1) * NX + j + 1]
      const d = z[(i + 1) * NX + j]
      const id = +(a >= level) | (+(b >= level) << 1) | (+(c >= level) << 2) | (+(d >= level) << 3)
      if (id === 0 || id === 15) continue
      const at = (e: Edge): [number, number] =>
        e === 'b' ? [j + (level - a) / (b - a), i]
          : e === 'r' ? [j + 1, i + (level - b) / (c - b)]
            : e === 't' ? [j + (level - d) / (c - d), i + 1]
              : [j, i + (level - a) / (d - a)]
      for (const [e1, e2] of CASES[id]) segments.push([at(e1), at(e2)])
    }
  return segments
}

// --- axes ---

export function niceTicks(a: number, b: number, n: number): number[] {
  const step0 = (b - a) / n
  const mag = 10 ** Math.floor(Math.log10(step0))
  const e = step0 / mag
  const step = (e >= 7.5 ? 10 : e >= 3.5 ? 5 : e >= 1.5 ? 2 : 1) * mag
  const out: number[] = []
  for (let v = Math.ceil(a / step - 1e-9) * step; v <= b + 1e-9; v += step) out.push(+v.toFixed(10))
  return out
}

const fmtTick = (v: number) =>
  Math.abs(v) >= 10 || Number.isInteger(v)
    ? String(Math.round(v * 100) / 100)
    : v.toFixed(Math.abs(v) < 1 ? 2 : 1).replace(/0$/, '')

// --- line styles, shared with the legends ---

export type LineStyle = 'loss' | 'theta' | 'lo' | 'nom' | 'hi'

export const LINE_STYLES: Record<LineStyle, { dash: number[]; width: number; cap?: CanvasLineCap }> = {
  loss: { dash: [], width: 1.2 },
  theta: { dash: [5, 4], width: 1.2 },
  lo: { dash: [1.5, 3.5], width: 2.2, cap: 'round' },
  nom: { dash: [8, 4], width: 1.8 },
  hi: { dash: [], width: 2.2 },
}

// --- geometry ---

export interface Geometry {
  w: number
  h: number
  pw: number
  ph: number
}

export const geometryOf = (w: number, h: number): Geometry => ({ w, h, pw: w - MARGIN.l - MARGIN.r, ph: h - MARGIN.t - MARGIN.b })

const xPx = (s: Setup, g: Geometry, x: number) => MARGIN.l + ((x - s.xMin) / (s.xMax - s.xMin)) * g.pw
const yPx = (s: Setup, g: Geometry, angleDeg: number) => MARGIN.t + g.ph - ((angleDeg - s.yMin) / (s.yMax - s.yMin)) * g.ph

/** The map position under a pointer, or null outside the plot area. */
export function pointAt(s: Setup, g: Geometry, mx: number, my: number): { x: number; angleDeg: number } | null {
  const fx = (mx - MARGIN.l) / g.pw
  const fy = 1 - (my - MARGIN.t) / g.ph
  if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return null
  return { x: s.xMin + fx * (s.xMax - s.xMin), angleDeg: s.yMin + fy * (s.yMax - s.yMin) }
}

/** Sizes the canvas backing store to its box at the device's pixel ratio. */
function prepare(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; geo: Geometry } | null {
  const rect = canvas.getBoundingClientRect()
  const ctx = canvas.getContext('2d')
  if (!ctx || rect.width < 1 || rect.height < 1) return null
  const dpr = window.devicePixelRatio || 1
  const w = Math.max(1, Math.round(rect.width * dpr))
  const h = Math.max(1, Math.round(rect.height * dpr))
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w
    canvas.height = h
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, rect.width, rect.height)
  return { ctx, geo: geometryOf(rect.width, rect.height) }
}

// --- measured points ---

/** Where a measured point sits on a map, in the map's x unit. */
export function pointX(params: ModelParams, mode: UnitsMode, pt: MeasuredPoint): number {
  return mode === 'abs' ? pt.radiusMm : pt.radiusMm / referenceRadius(params, pt.forceN)
}

/** Whether map `index` was computed for the tension the point was measured at. */
export function atMapTension(params: ModelParams, view: ModelView, index: number, pt: MeasuredPoint): boolean {
  if (view.mode === 'abs') return Math.abs(pt.forceN / view.forceN - 1) <= 0.03
  // In R* the rigid map holds for every tension; the straightening one only at its Γ.
  return index === 0 || Math.abs(stiffnessNumber(params, pt.forceN) / view.gamma - 1) <= 0.1
}

export interface Dot {
  index: number // into the points given
  px: number
  py: number
  r: number
  fill: string
  ring: string
}

/** Points sharing one spot are set side by side, centred on it. */
function layoutDots(
  points: MeasuredPoint[],
  params: ModelParams,
  view: ModelView,
  s: Setup,
  g: Geometry,
  mapIndex: number,
  lut: Lut,
  ring: string,
): Dot[] {
  const spots = new Map<string, Dot[]>()
  points.forEach((pt, index) => {
    const x = pointX(params, view.mode, pt)
    if (x < s.xMin || x > s.xMax || pt.angleDeg < s.yMin || pt.angleDeg > s.yMax) return
    const dot: Dot = {
      index,
      px: xPx(s, g, x),
      py: yPx(s, g, pt.angleDeg),
      r: atMapTension(params, view, mapIndex, pt) ? 5 : 3.5,
      fill: lutColor(lut, pt.lossPct, 0, view.lossMaxPct),
      ring: pt.color ?? ring,
    }
    const key = `${Math.round(dot.px / 4)}:${Math.round(dot.py / 4)}`
    spots.set(key, [...(spots.get(key) ?? []), dot])
  })
  const dots: Dot[] = []
  for (const group of spots.values()) {
    const perRow = Math.min(group.length, 5)
    const rows = Math.ceil(group.length / perRow)
    group.forEach((dot, n) => {
      const inRow = Math.min(perRow, group.length - Math.floor(n / perRow) * perRow)
      dot.px += ((n % perRow) - (inRow - 1) / 2) * DOT_SPACING
      dot.py += (Math.floor(n / perRow) - (rows - 1) / 2) * DOT_SPACING
      dots.push(dot)
    })
  }
  return dots
}

export function nearestDot(dots: Dot[], mx: number, my: number, reach = 10): Dot | null {
  let best: Dot | null = null
  let bestDistance = reach
  for (const dot of dots) {
    const distance = Math.hypot(dot.px - mx, dot.py - my)
    if (distance <= bestDistance) {
      best = dot
      bestDistance = distance
    }
  }
  return best
}

// --- drawing ---

export interface CanvasTheme {
  ink: string // contour lines, labels, rings
  axis: string // tick and axis text
  halo: string // behind lines and labels so they hold on any fill
  frame: string
}

export interface MapInputs {
  grid: Grid
  setup: Setup
  params: ModelParams
  view: ModelView
  ramps: Ramps
  theme: CanvasTheme
  points: MeasuredPoint[]
  /** How map 3 names its low, nominal and high tension. */
  tensionLabels: [string, string, string]
}

interface LineSet {
  z: Float32Array
  levels: number[]
  style: LineStyle
  label: (level: number) => string
}

function panelSpec(index: number, m: MapInputs): { field: Float32Array; lut: Lut; lo: number; hi: number; lines: LineSet[] } {
  const { grid, setup, view, ramps } = m
  const lossLevels = [5, 10, 15, 20, 30, 40, 50, 60, 80].filter((l) => l < Math.max(view.lossMaxPct * 1.6, 20))
  const lossLines: LineSet = { z: grid.rigid, levels: lossLevels, style: 'loss', label: (v) => `${v}%` }
  if (index === 0) return { field: grid.rigid, lut: ramps.seq, lo: 0, hi: view.lossMaxPct, lines: [lossLines] }
  if (index === 1) {
    const angleLevels = niceTicks(Math.max(setup.yMin, 10), setup.yMax, 6).filter((v) => v > 0)
    return {
      field: grid.deformed,
      lut: ramps.seq,
      lo: 0,
      hi: view.lossMaxPct,
      lines: [
        { ...lossLines, z: grid.deformed },
        { z: grid.angleEff, levels: angleLevels, style: 'theta', label: (v) => `θ ${v}°` },
      ],
    }
  }
  const iso = [view.isoPct]
  return {
    field: grid.delta,
    lut: ramps.div,
    lo: -view.deltaMaxPp,
    hi: view.deltaMaxPp,
    lines: [
      { z: grid.lo, levels: iso, style: 'lo', label: () => m.tensionLabels[0] },
      { z: grid.deformed, levels: iso, style: 'nom', label: () => m.tensionLabels[1] },
      { z: grid.hi, levels: iso, style: 'hi', label: () => m.tensionLabels[2] },
    ],
  }
}

function drawField(ctx: CanvasRenderingContext2D, g: Geometry, field: Float32Array, lut: Lut, lo: number, hi: number) {
  const cells = document.createElement('canvas')
  cells.width = NX
  cells.height = NY
  const cellCtx = cells.getContext('2d')
  if (!cellCtx) return
  const image = cellCtx.createImageData(NX, NY)
  for (let i = 0; i < NY; i++)
    for (let j = 0; j < NX; j++) {
      const from = lutIndex(field[i * NX + j], lo, hi)
      const to = ((NY - 1 - i) * NX + j) * 4
      image.data[to] = lut[from]
      image.data[to + 1] = lut[from + 1]
      image.data[to + 2] = lut[from + 2]
      image.data[to + 3] = 255
    }
  cellCtx.putImageData(image, 0, 0)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(cells, MARGIN.l, MARGIN.t, g.pw, g.ph)
}

interface Box {
  x: number
  y: number
  w: number
  h: number
  cx: number
  cy: number
}

/** Draws one map; returns where its measured points ended up, for hit-testing. */
export function drawMap(canvas: HTMLCanvasElement, index: number, m: MapInputs): Dot[] {
  const prepared = prepare(canvas)
  if (!prepared) return []
  const { ctx, geo } = prepared
  const { setup, theme } = m
  const { pw, ph } = geo
  const spec = panelSpec(index, m)
  drawField(ctx, geo, spec.field, spec.lut, spec.lo, spec.hi)

  const gx = (gj: number) => MARGIN.l + ((gj + 0.5) / NX) * pw
  const gy = (gi: number) => MARGIN.t + ph - ((gi + 0.5) / NY) * ph
  const labels: { segments: Segment[]; text: string }[] = []
  ctx.save()
  ctx.beginPath()
  ctx.rect(MARGIN.l, MARGIN.t, pw, ph)
  ctx.clip()
  for (const line of spec.lines) {
    const style = LINE_STYLES[line.style]
    for (const level of line.levels) {
      const segments = contour(line.z, level)
      if (!segments.length) continue
      for (const pass of [0, 1]) {
        ctx.beginPath()
        for (const [p, q] of segments) {
          ctx.moveTo(gx(p[0]), gy(p[1]))
          ctx.lineTo(gx(q[0]), gy(q[1]))
        }
        ctx.setLineDash(pass ? style.dash : [])
        ctx.lineCap = style.cap ?? 'butt'
        ctx.lineWidth = pass ? style.width : style.width + 2.4
        ctx.strokeStyle = pass ? theme.ink : theme.halo
        ctx.globalAlpha = pass ? 0.92 : 0.55
        ctx.stroke()
      }
      labels.push({ segments, text: line.label(level) })
    }
  }
  ctx.restore()
  ctx.globalAlpha = 1
  ctx.setLineDash([])

  const dots = index < 2 ? layoutDots(m.points, m.params, m.view, setup, geo, index, spec.lut, theme.ink) : []

  // One label per line, where it is farthest from the frame, other labels and the measured points.
  ctx.font = `700 10px ${FONT}`
  const placed: Box[] = dots.map((d) => ({ x: d.px - d.r - 3, y: d.py - d.r - 3, w: 2 * d.r + 6, h: 2 * d.r + 6, cx: d.px, cy: d.py }))
  const texts: { text: string; at: Box }[] = []
  for (const label of labels) {
    const tw = ctx.measureText(label.text).width + 6
    const th = 14
    let best: Box | null = null
    let bestScore = -Infinity
    const stride = Math.max(1, Math.floor(label.segments.length / 60))
    for (let n = 0; n < label.segments.length; n += stride) {
      const [p, q] = label.segments[n]
      const cx = gx((p[0] + q[0]) / 2)
      const cy = gy((p[1] + q[1]) / 2)
      const box = { x: cx - tw / 2, y: cy - th / 2, w: tw, h: th, cx, cy }
      if (box.x < MARGIN.l + 2 || box.y < MARGIN.t + 2 || box.x + box.w > MARGIN.l + pw - 2 || box.y + box.h > MARGIN.t + ph - 2) continue
      const edge = Math.min(box.x - MARGIN.l, MARGIN.l + pw - box.x - box.w, box.y - MARGIN.t, MARGIN.t + ph - box.y - box.h)
      let near = Infinity
      for (const o of placed) near = Math.min(near, Math.hypot(cx - o.cx, cy - o.cy))
      const overlap = placed.some((o) => box.x < o.x + o.w && box.x + box.w > o.x && box.y < o.y + o.h && box.y + box.h > o.y)
      const score = Math.min(edge, 40) + Math.min(near, 80) * 0.6 - (overlap ? 1000 : 0)
      if (score > bestScore) {
        bestScore = score
        best = box
      }
    }
    if (!best || bestScore < -500) continue
    placed.push(best)
    texts.push({ text: label.text, at: best })
  }
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.lineJoin = 'round'
  for (const { text, at } of texts) {
    ctx.lineWidth = 3.5
    ctx.strokeStyle = theme.halo
    ctx.strokeText(text, at.cx, at.cy)
    ctx.fillStyle = theme.ink
    ctx.fillText(text, at.cx, at.cy)
  }

  // Frame and axes
  ctx.strokeStyle = theme.frame
  ctx.lineWidth = 1
  ctx.strokeRect(MARGIN.l + 0.5, MARGIN.t + 0.5, pw - 1, ph - 1)
  ctx.fillStyle = theme.axis
  ctx.font = `10px ${FONT}`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  for (const v of niceTicks(setup.xMin, setup.xMax, Math.max(3, Math.floor(pw / 60)))) {
    const x = xPx(setup, geo, v)
    ctx.fillRect(x - 0.5, MARGIN.t + ph, 1, 4)
    ctx.fillText(fmtTick(v), x, MARGIN.t + ph + 6)
  }
  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'
  for (const v of niceTicks(setup.yMin, setup.yMax, Math.max(3, Math.floor(ph / 45)))) {
    const y = yPx(setup, geo, v)
    ctx.fillRect(MARGIN.l - 4, y - 0.5, 4, 1)
    ctx.fillText(fmtTick(v), MARGIN.l - 7, y)
  }
  ctx.textAlign = 'center'
  ctx.textBaseline = 'bottom'
  ctx.fillText(setup.mode === 'abs' ? 'initial bend radius R₀ [mm]' : 'relative radius ρ = R₀ / R*', MARGIN.l + pw / 2, geo.h - 2)
  ctx.save()
  ctx.translate(10, MARGIN.t + ph / 2)
  ctx.rotate(-Math.PI / 2)
  ctx.textBaseline = 'middle'
  ctx.fillText('initial wrap angle θ₀ [°]', 0, 0)
  ctx.restore()

  for (const dot of dots) {
    ctx.beginPath()
    ctx.arc(dot.px, dot.py, dot.r + 2, 0, 2 * Math.PI)
    ctx.fillStyle = theme.halo
    ctx.fill()
    ctx.beginPath()
    ctx.arc(dot.px, dot.py, dot.r, 0, 2 * Math.PI)
    ctx.fillStyle = dot.fill
    ctx.fill()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = dot.ring
    ctx.stroke()
  }
  return dots
}

export interface OverlayInputs {
  setup: Setup
  theme: CanvasTheme
  hover: { x: number; angleDeg: number } | null
  pin: { x: number; angleDeg: number }
  /** The measured point under the pointer on this map. */
  dot: Dot | null
}

/** Crosshair at the pointer, ring at the pin, and a ring round the hovered measured point. */
export function drawOverlay(canvas: HTMLCanvasElement, o: OverlayInputs) {
  const prepared = prepare(canvas)
  if (!prepared) return
  const { ctx, geo } = prepared
  const { setup: s, theme } = o
  const inside = (p: { x: number; angleDeg: number } | null): p is { x: number; angleDeg: number } =>
    !!p && p.x >= s.xMin && p.x <= s.xMax && p.angleDeg >= s.yMin && p.angleDeg <= s.yMax
  if (inside(o.hover)) {
    ctx.strokeStyle = theme.ink
    ctx.globalAlpha = 0.45
    ctx.lineWidth = 1
    ctx.setLineDash([3, 3])
    ctx.beginPath()
    ctx.moveTo(xPx(s, geo, o.hover.x), MARGIN.t)
    ctx.lineTo(xPx(s, geo, o.hover.x), MARGIN.t + geo.ph)
    ctx.moveTo(MARGIN.l, yPx(s, geo, o.hover.angleDeg))
    ctx.lineTo(MARGIN.l + geo.pw, yPx(s, geo, o.hover.angleDeg))
    ctx.stroke()
    ctx.globalAlpha = 1
    ctx.setLineDash([])
  }
  const ring = (x: number, y: number, r: number) => {
    for (const [width, color] of [[4, theme.halo], [2, theme.ink]] as const) {
      ctx.lineWidth = width
      ctx.strokeStyle = color
      ctx.beginPath()
      ctx.arc(x, y, r, 0, 2 * Math.PI)
      ctx.stroke()
    }
  }
  if (inside(o.pin)) ring(xPx(s, geo, o.pin.x), yPx(s, geo, o.pin.angleDeg), 6)
  if (o.dot) ring(o.dot.px, o.dot.py, o.dot.r + 4)
}

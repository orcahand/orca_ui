// Bowden friction model explorer: the model's loss over bend radius and wrap
// angle as three linked maps (rigid bend, tube straightening under load, the
// effect of tension), with the parameters beside them and the bench's measured
// bends laid over the maps and compared with the prediction.
//
// The maps are canvases drawn outside React: a change of model or view
// schedules one recomputation of the grid per animation frame.

import { type MouseEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { usePalette } from '../../theme/themeStore'
import { isMeasured, lossPct, type MeasuredPoint, stiffnessNumber } from './frictionModel'
import { bendLabel, fmtN, pct, signedPp } from './format'
import {
  atMapTension,
  type CanvasTheme,
  computeGrid,
  type Dot,
  drawMap,
  drawOverlay,
  evalPoint,
  geometryOf,
  type Grid,
  LINE_STYLES,
  type LineStyle,
  nearestDot,
  pointAt,
  pointX,
  setupOf,
} from './mapCanvas'
import { ModelCompare } from './ModelCompare'
import { ModelControls } from './ModelControls'
import { useBendModelStore } from './modelStore'
import { lutColor, lutGradient, rampsFor } from './ramps'
import './model.css'

const MAPS = [0, 1, 2] as const

interface Hover {
  map: number
  x: number
  angleDeg: number
  mx: number
  my: number
  dot: Dot | null
}

/** The same array until its content changes, so a re-rendering parent does not redraw the maps. */
function useStable<T>(value: T): T {
  const kept = useRef(value)
  if (kept.current !== value && JSON.stringify(kept.current) !== JSON.stringify(value)) kept.current = value
  return kept.current
}

/** Counts up whenever the maps have to be laid out again: resize, zoom or screen change, fonts arriving. */
function useLayoutTick(host: React.RefObject<HTMLElement | null>): number {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const bump = () => setTick((t) => t + 1)
    const observer = new ResizeObserver(bump)
    if (host.current) observer.observe(host.current)
    void document.fonts?.ready.then(bump)
    let density = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    const onDensity = () => {
      density.removeEventListener('change', onDensity)
      density = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
      density.addEventListener('change', onDensity)
      bump()
    }
    density.addEventListener('change', onDensity)
    return () => {
      observer.disconnect()
      density.removeEventListener('change', onDensity)
    }
  }, [host])
  return tick
}

function LineKey({ style, children }: { style: LineStyle; children: React.ReactNode }) {
  const s = LINE_STYLES[style]
  return (
    <span>
      <svg width="30" height="10" aria-hidden="true">
        <line x1="2" y1="5" x2="28" y2="5" stroke="currentColor" strokeWidth={s.width} strokeDasharray={s.dash.join(' ')}
          strokeLinecap={s.cap ?? 'butt'} />
      </svg>
      {children}
    </span>
  )
}

function Tile({ label, badge, value, sub }: { label: string; badge?: string; value: string; sub: string }) {
  return (
    <div className="bench-stat bm-tile">
      <span className="bench-stat-label">
        {label}
        {badge && <em>{badge}</em>}
      </span>
      <span className="bench-stat-value">{value}</span>
      <span className="bm-tile-sub">{sub}</span>
    </div>
  )
}

function Readout({ points }: { points: MeasuredPoint[] }) {
  const params = useBendModelStore((s) => s.params)
  const view = useBendModelStore((s) => s.view)
  const setPin = useBendModelStore((s) => s.setPin)
  const palette = usePalette()
  const [hover, setHover] = useState<Hover | null>(null)

  const host = useRef<HTMLDivElement>(null)
  const bases = useRef<(HTMLCanvasElement | null)[]>([])
  const overlays = useRef<(HTMLCanvasElement | null)[]>([])
  const tips = useRef<(HTMLDivElement | null)[]>([])
  const dots = useRef<Dot[][]>([[], [], []])
  const cache = useRef<{ key: string; grid: Grid } | null>(null)
  const layoutTick = useLayoutTick(host)

  const { mode, pin } = view
  const abs = mode === 'abs'
  const setup = useMemo(() => setupOf(params, view), [params, view])
  const ramps = rampsFor(palette.name)
  const theme = useMemo<CanvasTheme>(
    () => ({ ink: palette.text, axis: palette.dim, halo: palette.bg, frame: palette.chart.ticks }),
    [palette],
  )
  const lo = abs ? `${fmtN(view.forceLoN)} N` : `${fmtN(setup.phiLo)}·F`
  const nom = abs ? `${fmtN(view.forceN)} N` : 'F'
  const hi = abs ? `${fmtN(view.forceHiN)} N` : `${fmtN(setup.phiHi)}·F`

  // One redraw per frame however fast the sliders move; the grid is recomputed
  // only when the model or the ranges change.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const key = [params.mu0, params.k, params.fmin, ...Object.values(setup)].join()
      if (cache.current?.key !== key) cache.current = { key, grid: computeGrid(params, setup) }
      const { grid } = cache.current
      for (const i of MAPS) {
        const canvas = bases.current[i]
        if (canvas)
          dots.current[i] = drawMap(canvas, i, { grid, setup, params, view, ramps, theme, points, tensionLabels: [lo, nom, hi] })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [params, view, setup, ramps, theme, points, layoutTick, lo, nom, hi])

  useEffect(() => {
    for (const i of MAPS) {
      const canvas = overlays.current[i]
      if (canvas) drawOverlay(canvas, { setup, theme, hover, pin, dot: hover?.map === i ? hover.dot : null })
    }
  }, [hover, pin, setup, theme, layoutTick])

  // The tooltip sits beside the pointer, on whichever side has room.
  useLayoutEffect(() => {
    if (!hover) return
    const tip = tips.current[hover.map]
    const plot = tip?.parentElement
    if (!tip || !plot) return
    const side = hover.mx + 14 + tip.offsetWidth > plot.clientWidth ? hover.mx - tip.offsetWidth - 14 : hover.mx + 14
    tip.style.left = `${Math.max(0, Math.min(side, plot.clientWidth - tip.offsetWidth))}px`
    tip.style.top = `${Math.max(0, hover.my - tip.offsetHeight - 10)}px`
  }, [hover])

  const locate = (i: number, e: MouseEvent<HTMLCanvasElement>): Hover | null => {
    const rect = e.currentTarget.getBoundingClientRect()
    const mx = e.clientX - rect.left
    const my = e.clientY - rect.top
    const at = pointAt(setup, geometryOf(rect.width, rect.height), mx, my)
    return at && { map: i, ...at, mx, my, dot: nearestDot(dots.current[i], mx, my) }
  }
  const pinAt = (i: number, e: MouseEvent<HTMLCanvasElement>) => {
    const at = locate(i, e)
    if (!at) return
    const measured = at.dot ? points[at.dot.index] : null
    setPin(measured ? { x: pointX(params, mode, measured), angleDeg: measured.angleDeg } : { x: at.x, angleDeg: at.angleDeg })
  }

  const shown = hover ?? pin
  const r = evalPoint(params, setup, shown.x, shown.angleDeg)
  const F = view.forceN
  const tiles = abs
    ? {
        point: `${shown.x.toFixed(1)} mm · ${shown.angleDeg.toFixed(0)}°`,
        pointSub: `ρ = R₀/R* = ${r.rho.toFixed(2)}  (R* = ${setup.unit.toFixed(2)} mm)`,
        rigidSub: `out ${(F * (1 - r.rigid / 100)).toFixed(2)} N of ${fmtN(F)} N`,
        deformedSub: `θ_eff ${r.angleEff.toFixed(0)}° · R_eff ${(r.rhoEff * setup.unit).toFixed(1)} mm · out ${(F * (1 - r.deformed / 100)).toFixed(2)} N`,
      }
    : {
        point: `ρ ${shown.x.toFixed(2)} · ${shown.angleDeg.toFixed(0)}°`,
        pointSub: `R₀ = ${shown.x.toFixed(2)}·R*, R* = F/(σ·d)`,
        rigidSub: `out ${(1 - r.rigid / 100).toFixed(3)}·F`,
        deformedSub: `θ_eff ${r.angleEff.toFixed(0)}° · ρ_eff ${r.rhoEff.toFixed(2)} · out ${(1 - r.deformed / 100).toFixed(3)}·F`,
      }

  const titles = ['1 · Rigid bend', '2 · Tube straightens under load', `3 · Force effect: ${hi} vs ${lo}`]
  const subs = [
    abs
      ? `Tube keeps its shape. F = ${fmtN(F)} N. Colour and solid lines: tension lost [%].`
      : 'Tube keeps its shape. Valid for every force once R₀ is measured in R*. Colour and solid lines: tension lost [%].',
    `${abs ? `F = ${fmtN(F)} N, EI = ${fmtN(params.EI)} N·mm²` : `Γ = ${fmtN(setup.gamma)}`}. ` +
      'Colour and solid lines: loss [%]. Dashed: angle left after straightening.',
    `Colour: loss at ${hi} minus loss at ${lo} [percentage points]. Lines: where loss reaches ${fmtN(view.isoPct)} %.`,
  ]
  const labels = ['Rigid bend loss map', 'Deformable tube loss map', 'Force effect map']

  const tipValue = (i: number) =>
    i === 0 ? <>loss <b>{pct(r.rigid)}</b></>
      : i === 1 ? <>loss <b>{pct(r.deformed)}</b> · θ_eff <b>{r.angleEff.toFixed(0)}°</b></>
        : <>Δ <b>{signedPp(r.delta)}</b></>

  // What the hovered measured point reads against the model of the map it sits on, at its own tension.
  const tipMeasured = (i: number) => {
    const pt = hover?.dot ? points[hover.dot.index] : null
    if (!pt) return null
    const model = lossPct(params, pt.radiusMm, pt.angleDeg, pt.forceN, i === 1)
    const other = atMapTension(params, view, i, pt) ? null
      : abs ? `measured at ${fmtN(pt.forceN)} N, map drawn for ${fmtN(F)} N`
        : `measured at ${fmtN(pt.forceN)} N: Γ ${fmtN(stiffnessNumber(params, pt.forceN))}, map drawn for Γ ${fmtN(view.gamma)}`
    return (
      <div className="bm-tip-measured">
        <span className="bm-dot" style={{ background: lutColor(ramps.seq, pt.lossPct, 0, view.lossMaxPct), borderColor: pt.color }} />
        {[pt.label, bendLabel(pt), `${fmtN(pt.forceN)} N`].filter(Boolean).join(' · ')}
        <br />
        measured <b>{pct(pt.lossPct)}</b> · model <b>{pct(model)}</b> · Δ <b>{signedPp(pt.lossPct - model)}</b>
        {other && <small>{other}</small>}
      </div>
    )
  }

  const seqLegend = (
    <>
      <div className="bm-ramp" style={{ background: lutGradient(ramps.seq) }} />
      <div className="bm-ramp-labels">
        <span>0 %</span>
        <span>{fmtN(view.lossMaxPct / 2)} %</span>
        <span>≥ {fmtN(view.lossMaxPct)} %</span>
      </div>
    </>
  )
  const outside = points.filter((pt) => {
    const x = pointX(params, mode, pt)
    return x < setup.xMin || x > setup.xMax || pt.angleDeg < setup.yMin || pt.angleDeg > setup.yMax
  }).length
  const measuredKeys = (i: number) => {
    if (points.length === 0) return null
    const offMap = points.some((pt) => !atMapTension(params, view, i, pt))
    return (
      <>
        <span>
          <span className="bm-dot" />
          measured, filled with its loss
        </span>
        {offMap && (
          <span>
            <span className="bm-dot small" />
            {abs ? `measured at another tension than ${fmtN(F)} N` : 'measured at another Γ'}
          </span>
        )}
        {outside > 0 && <span>{outside} of {points.length} measured points lie outside this range</span>}
      </>
    )
  }
  const legends = [
    <>
      {seqLegend}
      <div className="bm-keys">{measuredKeys(0)}</div>
    </>,
    <>
      {seqLegend}
      <div className="bm-keys">
        <LineKey style="loss">loss [%]</LineKey>
        <LineKey style="theta">θ_eff after straightening</LineKey>
        {measuredKeys(1)}
      </div>
    </>,
    <>
      <div className="bm-ramp" style={{ background: lutGradient(ramps.div) }} />
      <div className="bm-ramp-labels">
        <span>−{fmtN(view.deltaMaxPp)} pp</span>
        <span>0</span>
        <span>+{fmtN(view.deltaMaxPp)} pp</span>
      </div>
      <div className="bm-ramp-labels words">
        <span>less loss at {hi}</span>
        <span>more loss at {hi}</span>
      </div>
      <div className="bm-keys">
        <LineKey style="lo">{lo}</LineKey>
        <LineKey style="nom">{nom}</LineKey>
        <LineKey style="hi">{hi}</LineKey>
      </div>
    </>,
  ]

  return (
    <>
      <div className="bm-tiles">
        <Tile label="Point" badge={hover ? 'cursor' : 'pinned'} value={tiles.point} sub={tiles.pointSub} />
        <Tile label="Rigid bend" value={pct(r.rigid)} sub={tiles.rigidSub} />
        <Tile label="With straightening" value={pct(r.deformed)} sub={tiles.deformedSub} />
        <Tile label="Force effect" value={signedPp(r.delta)} sub={`${lo}: ${pct(r.lo)} · ${hi}: ${pct(r.hi)}`} />
      </div>

      <div className="bm-charts" ref={host}>
        {MAPS.map((i) => (
          <figure key={i} className="bm-card">
            <figcaption>
              <h3>{titles[i]}</h3>
              <p className="bm-sub">{subs[i]}</p>
            </figcaption>
            <div className="bm-plot">
              <canvas ref={(el) => void (bases.current[i] = el)} />
              <canvas
                className="bm-over"
                aria-label={labels[i]}
                ref={(el) => void (overlays.current[i] = el)}
                onPointerMove={(e) => setHover(locate(i, e))}
                onPointerLeave={() => setHover(null)}
                onClick={(e) => pinAt(i, e)}
              />
              <div className="bm-tip" ref={(el) => void (tips.current[i] = el)} hidden={hover?.map !== i}>
                {hover?.map === i && (
                  <>
                    {abs ? <>R₀ <b>{hover.x.toFixed(1)}</b> mm</> : <>ρ <b>{hover.x.toFixed(2)}</b></>} · θ₀ <b>{hover.angleDeg.toFixed(0)}°</b>
                    <br />
                    {tipValue(i)}
                    {i < 2 && tipMeasured(i)}
                  </>
                )}
              </div>
            </div>
            <div className="bm-legend">{legends[i]}</div>
          </figure>
        ))}
        {points.length > 0 && <ModelCompare points={points} />}
      </div>
    </>
  )
}

function ModelNotes() {
  return (
    <section className="bm-notes">
      <h3>Model</h3>
      <ul>
        <li>
          Capstan friction with a pressure-dependent coefficient, integrated along the bend: <code>dF/dθ = −μ_eff·F</code>,{' '}
          <code>μ_eff = μ₀·[1 + k·min(12, (p/σ)²)]</code>, line pressure <code>p = F / (R·d)</code>.
        </li>
        <li>
          Straightening: arc length <code>L = R₀·θ₀</code>, <code>β = F·L² / (π²·EI)</code>,{' '}
          <code>θ_eff = θ₀·[f_min + (1 − f_min)/(1 + β)]</code>, <code>R_eff = L / θ_eff</code>.
        </li>
        <li>
          Relative form: with <code>R* = F/(σ·d)</code>, <code>ρ = R₀/R*</code> and <code>Γ = F·R*²/(π²·EI)</code>, the model
          becomes <code>p/σ = φ·(F_local/F)/ρ</code> and <code>β = φ·Γ·ρ₀²·θ₀²</code>, where φ is a force multiplier (1 for
          the nominal force). Loss then depends only on ρ, θ₀, Γ, μ₀, k and f_min, so one set of maps covers every force.
        </li>
        <li>
          With k = 0 the loss is pure Euler–Eytelwein, <code>1 − e^(−μ₀·θ)</code>, and independent of both radius and
          force.
        </li>
      </ul>
    </section>
  )
}

export function ModelExplorer({ points, forceN }: {
  /** Measured bend losses to lay over the maps; may be empty. */
  points: MeasuredPoint[]
  /** The bench's hanging weight in N, offered as the nominal tension. */
  forceN: number | null
}) {
  const mode = useBendModelStore((s) => s.view.mode)
  const setMode = useBendModelStore((s) => s.setMode)
  const stable = useStable(points)
  const measured = useMemo(() => stable.filter(isMeasured), [stable])
  return (
    <section className="bend-model">
      <div className="bm-head">
        <h3>Friction model</h3>
        <span className="bm-lede">
          tension a cord loses in a bent Bowden tube, over bend radius and wrap angle · hover a map to read it, click to
          pin a point
        </span>
        <span className="load-window" role="group" aria-label="Units">
          {(
            [
              ['abs', 'Absolute (N, mm)'],
              ['rel', 'Relative (any force)'],
            ] as const
          ).map(([m, text]) => (
            <button key={m} type="button" className={`btn btn-secondary ${mode === m ? 'on' : ''}`} aria-pressed={mode === m}
              onClick={() => setMode(m)}>
              {text}
            </button>
          ))}
        </span>
      </div>
      <div className="bm-layout">
        <ModelControls forceN={forceN} />
        <div className="bm-main">
          <Readout points={measured} />
          <ModelNotes />
        </div>
      </div>
    </section>
  )
}

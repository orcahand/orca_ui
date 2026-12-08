// The load bench's live view: both motors' current (with the load's goal),
// their torque from the datasheet Kt, and the shaft positions, over a
// window of 10, 30 or 120 s. Current and position are each motor's own
// reading; on the torque chart the load is reflected onto the DUT's shaft
// (coupling sense × ratio), so the two traces overlay and their gap is the
// friction and inertia between them. In closed control a chart of the DUT's
// torque target against what it achieves (both as effort: positive while it
// pushes against the load) comes first. With N picked as the unit, torques
// are shown as tendon tension (torque / spool radius), and the head shows the
// tension at each spool and the loop's efficiency between them. Last, both
// motors' temperature over the past 5 to 60 min against their stop limits.

import { useEffect, useRef, useState } from 'react'
import uPlot from 'uplot'
import 'uplot/dist/uPlot.min.css'
import type { LoadCycleRow, LoadLive } from '../api/types'
import { motorLabel, useBenchStore } from '../bench/benchStore'
import { benchHistory, tempHistory, windowColumns } from '../bench/useMotorLive'
import type { RingBuffer } from '../state/ringBuffer'
import { usePalette } from '../theme/themeStore'
import { forceUnit, useLoadStore } from './loadStore'
import { ktAt, MOTOR_SPECS, specOf } from './motorSpecs'
import { NumInput } from '../components/common/NumInput'

const WINDOWS = [10, 30, 120] as const
const TEMP_WINDOWS_MIN = [5, 15, 60] as const
const REDRAW_MS = 100
const BIG = 260
const SMALL = 110

interface Line {
  label: string
  color: string
  dash?: boolean
}

export type Ring = { snapshot(): Float64Array } | undefined

/** A flat line at `value` as long as `time`: a limit drawn among the traces. */
function level(time: RingBuffer, value: number): Ring {
  return { snapshot: () => new Float64Array(time.length).fill(value) }
}

function scaled(ring: Ring, factor: number | null): Ring {
  if (factor === null) return undefined
  if (!ring) return undefined
  return { snapshot: () => ring.snapshot().map((v) => v * factor) }
}

export function LiveChart({
  title,
  unit,
  digits,
  lines,
  source,
  windowS,
  height,
  legend,
  time = benchHistory.time,
}: {
  title: string
  unit: string
  digits: number
  lines: Line[]
  // Looked up on every redraw: a motor's ring appears with its first sample.
  source: () => Ring[]
  windowS: number
  height: number
  legend?: React.ReactNode
  // The clock the rings were sampled on; windows past 2 min tick in minutes.
  time?: RingBuffer
}) {
  const palette = usePalette()
  const host = useRef<HTMLDivElement>(null)
  const sourceRef = useRef(source)
  sourceRef.current = source
  const key = lines.map((l) => `${l.label}${l.color}${l.dash ? '-' : ''}`).join('|')

  useEffect(() => {
    const el = host.current
    if (!el) return
    const axis = {
      stroke: palette.chart.axis,
      grid: { stroke: palette.chart.grid, width: 1 },
      ticks: { stroke: palette.chart.ticks },
      font: `9px 'Space Mono'`,
    }
    const plot = new uPlot(
      {
        width: el.clientWidth || 480,
        height,
        padding: [6, 8, 0, 0],
        cursor: { show: true, x: true, y: false },
        legend: { show: false },
        scales: { x: { time: false, range: [-windowS, 0] } },
        axes: [
          {
            ...axis,
            size: 22,
            values: (_u: uPlot, t: number[]) => t.map((v) => (windowS > 120 ? `${(v / 60).toFixed(0)}min` : `${v.toFixed(0)}s`)),
          },
          { ...axis, size: 56, values: (_u: uPlot, t: number[]) => t.map((v) => `${v.toFixed(digits)}${unit}`) },
        ],
        series: [
          {},
          ...lines.map((l) => ({
            label: l.label,
            stroke: l.color,
            width: l.dash ? 1 : 1.5,
            dash: l.dash ? [4, 4] : undefined,
            points: { show: false },
            spanGaps: false,
          })),
        ],
      },
      [[], ...lines.map(() => [])],
      el,
    )
    const interval = window.setInterval(() => {
      const data = windowColumns(sourceRef.current(), windowS, time)
      if (data) plot.setData(data as uPlot.AlignedData)
    }, windowS > 120 ? 1000 : REDRAW_MS)
    const resize = () => plot.setSize({ width: el.clientWidth, height })
    window.addEventListener('resize', resize)
    return () => {
      window.clearInterval(interval)
      window.removeEventListener('resize', resize)
      plot.destroy()
    }
    // `key` stands in for the lines' identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, palette, windowS, height, unit, digits, time])

  return (
    <div className="load-live-chart">
      <div className="bench-chart-title">
        {title}
        <span className="load-trend-legend">
          {lines.map((l) => (
            <span key={l.label} style={{ color: l.color }}>
              {l.dash ? '┄' : '━'} {l.label}
            </span>
          ))}
          {legend}
        </span>
      </div>
      <div ref={host} />
    </div>
  )
}

type Force = ReturnType<typeof forceUnit>

/** A torque in N·m, shown in the side's unit: N on its tendon, or N·m. */
const show = (v: number | null | undefined, f: Force) =>
  v === null || v === undefined || !Number.isFinite(v) ? '—' : `${(v * f.perNm).toFixed(f.digits)} ${f.unit}`

/** The loop's efficiency now: tension arriving at the driven spool over the
 *  tension at the driving one (both positive while the DUT drives). */
function efficiency(dut: number | null | undefined, load: number | null | undefined): number | null {
  if (dut == null || load == null) return null
  if (dut > 0.5 && load > 0) return load / dut
  if (dut < -0.5 && load < 0) return dut / load
  return null
}

function ModelPick({ value, onChange }: { value: string; onChange: (model: string) => void }) {
  return (
    <select className="load-model" value={value} onChange={(e) => onChange(e.target.value)}>
      {MOTOR_SPECS.map((s) => (
        <option key={s.model} value={s.model}>
          {s.model}
        </option>
      ))}
    </select>
  )
}

export function LoadLiveCharts({
  dutId,
  loadId,
  live,
  last,
  closed,
}: {
  dutId: number
  loadId: number
  live: LoadLive | null
  last: LoadCycleRow | null
  closed: boolean
}) {
  const palette = usePalette()
  const motors = useBenchStore((s) => s.motors)
  const scan = useBenchStore((s) => s.scan)
  const settings = useLoadStore((s) => s.settings)
  const patch = useLoadStore((s) => s.patchSettings)
  const coupling = useLoadStore((s) => s.coupling)
  const [windowS, setWindowS] = useState<number>(30)
  const [tempMin, setTempMin] = useState<number>(15)

  // A bus scan names the motors' models: take them over when the table knows them.
  useEffect(() => {
    if (!scan) return
    const named = (id: number) => specOf(scan.motors.find((m) => m.id === id)?.model_name)?.model
    const dut = named(dutId)
    const load = named(loadId)
    const next: { dutModel?: string; loadModel?: string } = {}
    if (dut && dut !== settings.dutModel) next.dutModel = dut
    if (load && load !== settings.loadModel) next.loadModel = load
    if (next.dutModel || next.loadModel) patch(next)
  }, [scan, dutId, loadId, settings.dutModel, settings.loadModel, patch])

  const dutSpec = specOf(settings.dutModel)
  const loadSpec = specOf(settings.loadModel)
  const ktDut = dutSpec ? ktAt(dutSpec, settings.supplyV) : null
  const ktLoad = loadSpec ? ktAt(loadSpec, settings.supplyV) : null
  const loadNmPerMa = ktLoad !== null ? ktLoad / 1000 : null
  // Load torque as felt on the DUT's shaft: opposite sign when the shafts
  // turn the same way, times the ratio (load° per DUT°). Unknown coupling:
  // the load's own frame.
  const reflect = coupling.sense === null ? 1 : -coupling.sense * coupling.ratio

  const dutKey = String(dutId)
  const loadKey = String(loadId)
  const dutColor = palette.accent
  const loadColor = palette.purple
  const dutName = `${motorLabel(motors, dutId)} (under test)`
  const loadName = `${motorLabel(motors, loadId)} (load)`

  const tauDut = ktDut !== null && live?.dut_current_ma != null ? (ktDut * live.dut_current_ma) / 1000 : null
  const loadMa = live?.load_current_ma
  const tauLoadOwn = loadNmPerMa !== null && loadMa != null ? loadNmPerMa * loadMa : null
  const tauLoadOnDut = tauLoadOwn !== null ? tauLoadOwn * reflect : null
  const tauPeak = ktDut !== null && last?.dut_peak_ma != null ? (ktDut * last.dut_peak_ma) / 1000 : null
  const toNm = (ma: number | null | undefined) => (ktDut !== null && ma != null ? (ktDut * ma) / 1000 : null)
  const fDut = forceUnit(settings, 'dut')
  const fLoad = forceUnit(settings, 'load')
  const tension = fDut.unit === 'N'
  const tempLimits =
    settings.dutTempLimitC === settings.loadTempLimitC
      ? [{ c: settings.dutTempLimitC, color: palette.err }]
      : [
          { c: settings.dutTempLimitC, color: dutColor },
          { c: settings.loadTempLimitC, color: loadColor },
        ]
  const eta = efficiency(live?.dut_tension_n, live?.load_tension_n)

  return (
    <div className="load-live">
      <div className="load-live-head">
        {closed && (
          <span className="load-torque-now load-dut" title="the DUT's torque target and what it achieves (filtered), now">
            target <b>{show(toNm(live?.dut_setpoint_ma), fDut)}</b> · achieved <b>{show(toNm(live?.dut_effort_ma), fDut)}</b>
            {live?.saturated && <span className="load-sat"> load at its current limit — target out of reach</span>}
          </span>
        )}
        <span className="load-torque-now load-dut" title="Kt × current of the motor under test, now">
          DUT <b>{show(tauDut, fDut)}</b> now · <b>{show(tauPeak, fDut)}</b> peak last cycle
        </span>
        <span className="load-torque-now load-load" title="Kt × current of the load motor, on its own shaft">
          load <b>{show(tauLoadOwn === null ? null : Math.abs(tauLoadOwn), fLoad)}</b> now
        </span>
        {coupling.sense !== null && tauDut !== null && tauLoadOnDut !== null && (
          <span className="load-torque-now" title="DUT torque minus the load's torque on the DUT shaft: the friction and inertia between them, plus the error of both estimates">
            {tension && live?.dut_tension_n != null && live?.load_tension_n != null ? (
              <>
                friction <b>{(live.dut_tension_n - live.load_tension_n).toFixed(2)} N</b>
              </>
            ) : (
              <>
                difference <b>{show(tauDut - tauLoadOnDut, fDut)}</b>
              </>
            )}
          </span>
        )}
        {tension && (
          <span
            className="load-torque-now"
            title="tension arriving at the driven spool over the tension at the driving one: what the Bowden tubes and spools let through"
          >
            η <b>{eta === null ? '—' : eta.toFixed(2)}</b> now
            {last?.eta_ab != null || last?.eta_ba != null
              ? ` · last cycle A→B ${last?.eta_ab?.toFixed(2) ?? '—'}, B→A ${last?.eta_ba?.toFixed(2) ?? '—'}`
              : ''}
          </span>
        )}
        <div className="header-spacer" />
        <span className="load-window" role="group" aria-label="chart window">
          {WINDOWS.map((w) => (
            <button key={w} className={`btn btn-secondary ${windowS === w ? 'on' : ''}`} onClick={() => setWindowS(w)}>
              {w}s
            </button>
          ))}
        </span>
      </div>

      {closed && (
        <LiveChart
          title={tension ? 'tension at the DUT: target vs achieved' : 'DUT torque: target vs achieved'}
          unit=""
          digits={tension ? 1 : 2}
          height={BIG}
          windowS={windowS}
          lines={[
            { label: `achieved ${fDut.unit}`, color: dutColor },
            { label: `target ${fDut.unit}`, color: palette.err, dash: true },
          ]}
          source={() => [
            scaled(benchHistory.dutEffort, ktDut === null ? null : (ktDut / 1000) * fDut.perNm),
            scaled(benchHistory.dutTarget, ktDut === null ? null : (ktDut / 1000) * fDut.perNm),
          ]}
        />
      )}

      <LiveChart
        title="current"
        unit=""
        digits={0}
        height={BIG}
        windowS={windowS}
        lines={[
          { label: `${dutName} mA`, color: dutColor },
          { label: `${loadName} mA`, color: loadColor },
          { label: 'load goal', color: loadColor, dash: true },
        ]}
        source={() => [benchHistory.currents.get(dutKey), benchHistory.currents.get(loadKey), benchHistory.loadGoal]}
      />

      <LiveChart
        title={tension ? 'tendon tension (torque / DUT spool radius)' : 'torque'}
        unit=""
        digits={tension ? 1 : 2}
        height={BIG}
        windowS={windowS}
        lines={[
          { label: `${dutName} ${fDut.unit}`, color: dutColor },
          {
            label:
              (coupling.sense === null
                ? `${loadName} ${fDut.unit} (own shaft: coupling not checked)`
                : `${loadName} ${fDut.unit} on the DUT ${tension ? 'spool' : 'shaft'}`),
            color: loadColor,
          },
        ]}
        source={() => [
          scaled(benchHistory.currents.get(dutKey), ktDut === null ? null : (ktDut / 1000) * fDut.perNm),
          scaled(benchHistory.currents.get(loadKey), loadNmPerMa === null ? null : loadNmPerMa * reflect * fDut.perNm),
        ]}
      />
      <div className="load-kt">
        torque = Kt × current, Kt from the datasheet stall figures at
        <label>
          <NumInput
            min={3}
            max={14.8}
            step={0.1}
            value={settings.supplyV}
            onChange={(e) => {
              const v = parseFloat(e.target.value)
              if (Number.isFinite(v) && v >= 3 && v <= 14.8) patch({ supplyV: v })
            }}
          />
          V:
        </label>
        <span className="load-dut">
          DUT <ModelPick value={settings.dutModel} onChange={(m) => patch({ dutModel: m })} />{' '}
          {ktDut === null ? '—' : `${ktDut.toFixed(3)} N·m/A`}
          {dutSpec && (
            <a href={dutSpec.url} target="_blank" rel="noreferrer">
              datasheet
            </a>
          )}
        </span>
        <span className="load-load">
          load <ModelPick value={settings.loadModel} onChange={(m) => patch({ loadModel: m })} />{' '}
          {ktLoad === null ? '—' : `${ktLoad.toFixed(3)} N·m/A`}
          {loadSpec && (
            <a href={loadSpec.url} target="_blank" rel="noreferrer">
              datasheet
            </a>
          )}
        </span>
        <small>
          A linear fit through the stall point, so it reads high at low current; the XC330 measures its current at the
          supply input.
        </small>
      </div>

      <LiveChart
        title="shaft position"
        unit="°"
        digits={0}
        height={SMALL}
        windowS={windowS}
        lines={[
          { label: dutName, color: dutColor },
          { label: loadName, color: loadColor },
        ]}
        source={() => [benchHistory.positions.get(dutKey), benchHistory.positions.get(loadKey)]}
      />

      <LiveChart
        title="motor temperature"
        unit=" °C"
        digits={0}
        height={SMALL + 40}
        windowS={tempMin * 60}
        time={tempHistory.time}
        lines={[
          { label: dutName, color: dutColor },
          { label: loadName, color: loadColor },
          ...tempLimits.map((l) => ({ label: `stop at ${l.c} °C`, color: l.color, dash: true })),
        ]}
        source={() => [
          tempHistory.temps.get(dutKey),
          tempHistory.temps.get(loadKey),
          ...tempLimits.map((l) => level(tempHistory.time, l.c)),
        ]}
        legend={
          <span className="load-window" role="group" aria-label="temperature window">
            {TEMP_WINDOWS_MIN.map((m) => (
              <button key={m} className={`btn btn-secondary ${tempMin === m ? 'on' : ''}`} onClick={() => setTempMin(m)}>
                {m} min
              </button>
            ))}
          </span>
        }
      />
    </div>
  )
}

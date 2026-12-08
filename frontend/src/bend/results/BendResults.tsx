// The bend bench's results: what each card costs per lane, how the loss grows
// with wrap angle and radius, lane against lane, and the straight runs every
// number here is measured against. One weight at a time.

import { useMemo, useState, type JSX } from 'react'
import { counts, isStraight, type BendCampaign, type BendCard, type BendRun } from '../bendTypes'
import { usePalette } from '../../theme/themeStore'
import { analyse, STALE_H, straightPoints } from './bendAnalysis'
import { laneViews, metricDef, METRICS, sameMass, valueOf, type Metric } from './bendView'
import { LossVsAngle, MuVsRadius, StraightRuns } from './BendCharts'
import { LaneCompare } from './BendCompare'
import { BendMatrix } from './BendMatrix'
import { niceMax } from './chartMath'
import './results.css'

const distinct = (values: number[]) => [...new Set(values)].sort((a, b) => a - b)
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

export function BendResults(props: {
  campaign: BendCampaign
  runs: BendRun[]
  laneColor: (laneKey: string) => string
  // model loss in % for a card at a force, or null when the caller has no model
  predict?: (radiusMm: number, angleDeg: number, forceN: number) => number | null
  onPickCell?: (card: BendCard, massKg: number) => void
}): JSX.Element {
  const { campaign, runs, laneColor, predict, onPickCell } = props
  const palette = usePalette()
  const [pickedMass, setPickedMass] = useState<number | null>(null)
  const [metric, setMetric] = useState<Metric>('loss')
  const points = useMemo(() => analyse(runs), [runs])
  const straights = useMemo(() => straightPoints(runs), [runs])

  const counted = runs.filter(counts)
  const cardRuns = counted.filter((r) => !isStraight(r.card))
  const masses = distinct([...campaign.plan.masses_kg, ...counted.map((r) => r.mass_kg)])
  const radii = distinct([...campaign.plan.radii_mm, ...cardRuns.map((r) => r.card.radius_mm!)])
  const angles = distinct([...campaign.plan.angles_deg, ...cardRuns.map((r) => r.card.angle_deg)])
  const mass = masses.find((m) => m === pickedMass) ?? masses.find((m) => counted.some((r) => sameMass(r.mass_kg, m))) ?? masses[0]

  if (counted.length === 0 || mass === undefined) {
    return (
      <section className="panel bend-results">
        <div className="panel-header">
          <h2>Results</h2>
        </div>
        <p className="bench-empty">
          No finished run yet. Start with the straight setup (no card): every card is compared with it.
        </p>
      </section>
    )
  }

  const def = metricDef(metric)
  const perMass = masses.map((m) => ({ mass: m, views: laneViews(campaign, runs, points, m, laneColor) }))
  const views = perMass.find((entry) => entry.mass === mass)!.views
  const max = niceMax(Math.max(0, ...perMass.flatMap((entry) => entry.views.flatMap((v) => [...v.cells.values()].map((c) => valueOf(metric, c) ?? 0)))))
  const shown = points.filter((p) => sameMass(p.run.mass_kg, mass))
  const shownStraights = straights.filter((s) => sameMass(s.run.mass_kg, mass))
  const speeds = distinct(counted.filter((r) => sameMass(r.mass_kg, mass)).map((r) => r.speed_deg_s))
  const based = shown.filter((p) => p.baseline !== null)
  const unbased = shown.length - based.length
  const stale = based.filter((p) => p.baseline!.stale).length
  const oneSided = based.filter((p) => !p.baseline!.stale && p.baseline!.runs.length === 1).length
  const straightSetup = `the straight setup (no card) at ${mass} kg${speeds.length === 1 ? ` and ${speeds[0]}°/s` : ' and the same speed'}`
  const runsById = new Map(runs.map((r) => [r.id, r]))

  return (
    <section className="panel bend-results">
      <div className="panel-header">
        <h2>Results</h2>
        <span className="bend-sub">
          {campaign.name} · {plural(cardRuns.length, 'card run')}, {plural(counted.length - cardRuns.length, 'straight run')}
        </span>
        <div className="header-spacer" />
        {masses.length > 1 && (
          <span className="bend-switch">
            weight
            <span className="load-window" role="group" aria-label="weight">
              {masses.map((m) => (
                <button key={m} type="button" className={`btn btn-secondary ${m === mass ? 'on' : ''}`} onClick={() => setPickedMass(m)}>
                  {m} kg
                </button>
              ))}
            </span>
          </span>
        )}
        <span className="bend-switch">
          show
          <span className="load-window" role="group" aria-label="what to show">
            {METRICS.map((m) => (
              <button key={m.key} type="button" title={m.title} className={`btn btn-secondary ${m.key === metric ? 'on' : ''}`} onClick={() => setMetric(m.key)}>
                {m.label}
              </button>
            ))}
          </span>
        </span>
      </div>
      <p className="noload-meta">
        Loss is the share of the tendon's tension a bend takes, measured against a straight run of the same lane, weight and speed.{' '}
        <span title="After lifting the motor holds weight + friction, after lowering weight − friction. λ adds up along the path like µ·θ, so the bend's own λ is the card run's minus the straight run's, and loss = 1 − e^−λ.">
          λ = ½·ln(hold after lifting ÷ hold after lowering) is the friction of a whole path; a bend's λ is card minus straight.
        </span>
      </p>

      {shown.length > 0 && unbased === shown.length && (
        <p className="bend-callout">
          <b>No straight run to compare with at {mass} kg.</b> A bend's loss is the difference to the same lane running straight, so the {plural(cardRuns.filter((r) => sameMass(r.mass_kg, mass)).length, 'card run')} here cannot be
          read yet. Run {straightSetup}.
        </p>
      )}
      {based.length > 0 && (unbased > 0 || stale > 0 || oneSided > 0) && (
        <ul className="bend-flags">
          {unbased > 0 && (
            <li>
              {plural(unbased, 'lane result')} without a straight run of the same lane, weight and speed: run {straightSetup}.
            </li>
          )}
          {stale > 0 && (
            <li>
              {plural(stale, 'lane result')} compared with a straight run more than {STALE_H} h away. The straight path drifts by about what a small bend costs: run {straightSetup} close to those cards.
            </li>
          )}
          {oneSided > 0 && (
            <li>
              {plural(oneSided, 'lane result')} with a straight run on one side only, so drift since then lands in the result. A closing straight run brackets them.
            </li>
          )}
        </ul>
      )}

      <h3 className="hang-section">
        What each card costs
        <span className="hang-section-hint">
          {def.title} · {mass} kg · rows radius, columns wrap angle
        </span>
      </h3>
      {shown.length === 0 && shownStraights.length > 0 && <p className="plan-note">Straight run done at {mass} kg; no card run yet.</p>}
      {shown.length === 0 && shownStraights.length === 0 && <p className="plan-note">No run at {mass} kg yet. Start with {straightSetup}.</p>}
      <BendMatrix
        views={views}
        radii={radii}
        angles={angles}
        mass={mass}
        metric={metric}
        max={max}
        skipped={new Set(campaign.skipped)}
        runs={runsById}
        palette={palette}
        predict={predict}
        onPick={onPickCell}
      />

      {based.length > 0 && (
        <>
          <h3 className="hang-section">
            Loss against wrap angle
            <span className="hang-section-hint">plain capstan friction puts every radius on one curve, 1 − e^(−µ·θ)</span>
          </h3>
          <LossVsAngle views={views} radii={radii} angles={angles} mass={mass} runs={runsById} predict={predict} onPick={onPickCell} />

          <div className="bend-split">
            <div>
              <h3 className="hang-section">
                Friction coefficient against radius
                <span className="hang-section-hint">flat: plain capstan friction · rising at small radii: bend pressure adds to it</span>
              </h3>
              <MuVsRadius views={views} radii={radii} angles={angles} predict={predict} />
            </div>
            {views.length >= 2 && (
              <div>
                <h3 className="hang-section">
                  Lane {views[0].key} against lane {views[1].key}
                  <span className="hang-section-hint">{def.label} per card, both lanes on one scale</span>
                </h3>
                <LaneCompare views={views} radii={radii} angles={angles} mass={mass} metric={metric} onPick={onPickCell} />
              </div>
            )}
          </div>
        </>
      )}

      <h3 className="hang-section">
        Straight runs
        <span className="hang-section-hint">λ of the path without a bend at {mass} kg, what every card is compared with: a shift of 0.01 moves a card's loss by about 1 %</span>
      </h3>
      {shownStraights.length > 0 ? (
        <StraightRuns views={views} straights={shownStraights} points={shown} />
      ) : (
        <p className="plan-note">No straight run at {mass} kg yet. Run {straightSetup}.</p>
      )}
    </section>
  )
}

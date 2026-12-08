// The bend bench: two lanes lift a weight each through a Bowden tube that a
// printed card bends to a radius over a wrap angle. Start and Stop sit in the
// header; below, the run view has everything a run needs — how long, the
// checklist of cards, the bench set-up, each lane's motor and its range, the
// charts — and the other views put every card against the straight run and
// against the friction model, and keep the files.

import { useEffect, useMemo, useRef } from 'react'
import { api } from '../api/rest'
import { seriesColors } from '../bench/BenchChart'
import { useBenchStore } from '../bench/benchStore'
import { useAppStore } from '../state/appStore'
import { usePalette } from '../theme/themeStore'
import { BendCampaignBar } from './BendCampaignBar'
import { BendChecklist } from './BendChecklist'
import { BendFiles } from './BendFiles'
import { BendStation } from './BendStation'
import { cellsOf, useBendStore, type BendView } from './bendStore'
import { lossPct, type MeasuredPoint } from './model/frictionModel'
import { ModelExplorer } from './model/ModelExplorer'
import { currentModelParams, useBendModelStore } from './model/modelStore'
import { analyse, cells as resultCells } from './results/bendAnalysis'
import { BendResults } from './results/BendResults'
import { useBendRun } from './useBendRun'
import './bend.css'

const VIEWS: { view: BendView; label: string; title: string }[] = [
  { view: 'checklist', label: 'Run', title: 'set the bench up, set the motors\' range, start and watch a run; the checklist says what is left' },
  { view: 'results', label: 'Results', title: 'what each bend costs against the straight run, across radius and angle' },
  { view: 'model', label: 'Model', title: 'the friction model, with the measured cards on its maps' },
  { view: 'files', label: 'Files', title: "the campaign's folder, every run and its CSV" },
]

const G = 9.81

export function BendPanel({ connected }: { connected: boolean }) {
  const { campaigns, campaign, runs, loaded, view, setView, setPick, patchSetup, refreshList, refresh, open, save } = useBendStore()
  const motors = useBenchStore((s) => s.motors)
  const setError = useAppStore((s) => s.setError)
  const palette = usePalette()
  // Re-run the predictions when the model's dials move.
  useBendModelStore((s) => s)

  const onError = (error: unknown) => setError(String((error as Error).message ?? error))
  const cells = useMemo(() => (campaign ? cellsOf(campaign, runs) : []), [campaign, runs])
  const run = useBendRun(connected, campaign, cells)
  const { ours, running } = run

  useEffect(() => {
    void refreshList().catch(onError)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // A bench with no campaign gets one, so a run can start without naming anything first.
  const creating = useRef(false)
  useEffect(() => {
    if (!loaded || campaigns.length > 0 || creating.current) return
    creating.current = true
    void api
      .createBendCampaign({ name: 'Bend tests' })
      .then(async (made) => {
        await refreshList()
        await open(made.id)
      })
      .catch(onError)
      .finally(() => {
        creating.current = false
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, campaigns.length])

  // A campaign that has never run and names no motor takes the bench's first two.
  const assigned = useRef<string | null>(null)
  useEffect(() => {
    if (!campaign || assigned.current === campaign.id || motors.length === 0) return
    if (runs.length > 0 || campaign.lanes.some((l) => l.motor_id !== null)) return
    assigned.current = campaign.id
    void save({ lanes: campaign.lanes.map((l, i) => ({ ...l, motor_id: motors[i]?.id ?? null })) }).catch(onError)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [campaign, runs.length, motors])

  // A run that ends has written its summary: read the campaign's runs again,
  // let the checklist move on to the card that is due next, and put every lane back in.
  useEffect(() => {
    if (ours && !running)
      void refresh()
        .then(() => {
          setPick(null)
          patchSetup({ off: [] })
        })
        .catch(onError)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ours?.run_id, running])

  const colors = seriesColors(palette, 2)
  const laneColor = (key: string) => colors[key === 'B' ? 1 : 0]
  const measured: MeasuredPoint[] = useMemo(
    () =>
      resultCells(analyse(runs))
        .filter((c) => c.loss_pct !== null && c.card.radius_mm !== null)
        .map((c) => ({
          radiusMm: c.card.radius_mm!,
          angleDeg: c.card.angle_deg,
          forceN: c.mass_kg * G,
          lossPct: c.loss_pct!,
          label: `lane ${c.lane} · ${c.mass_kg} kg`,
          color: colors[c.lane === 'B' ? 1 : 0],
        })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [runs, palette],
  )
  const runningKey = running && run.live ? run.key : null

  return (
    <section className="panel bend">
      <div className="panel-header">
        <h2>Bend bench</h2>
        <span className="panel-hint">what a bend in a Bowden tube costs: two lanes, one card, against the straight run</span>
        <div className="header-spacer" />
        {campaign && (
          <div className="bend-views" role="tablist" aria-label="bend view">
            {VIEWS.map((v) => (
              <button key={v.view} role="tab" aria-selected={view === v.view} title={v.title}
                className={`btn btn-secondary ${view === v.view ? 'on' : ''}`} onClick={() => setView(v.view)}>
                {v.label}
              </button>
            ))}
          </div>
        )}
        {running ? (
          <button className="btn btn-danger" disabled={run.busy} onClick={() => void run.stop()}>■ Stop</button>
        ) : (
          <button className="btn btn-primary bench-start" disabled={run.busy || run.blocked !== null}
            title={run.blocked ?? 'lift and lower both weights between A and B'} onClick={() => void run.start()}>
            ▶ Start{run.title ? ` ${run.title}` : ''}
          </button>
        )}
      </div>
      {run.warning && !run.blocked && !running && campaign && <p className="bend-blocked">{run.warning}</p>}
      {run.blocked && !running && campaign && (
        <p className="bend-blocked">
          before Start: {run.blocked}
          {view !== 'checklist' && <button className="btn btn-secondary" onClick={() => setView('checklist')}>go to Run</button>}
        </p>
      )}

      <BendCampaignBar running={running} onError={onError} />

      {!campaign ? (
        <p className="bench-empty">{loaded ? 'Setting up the first campaign…' : 'Reading the campaigns…'}</p>
      ) : view === 'checklist' ? (
        <>
          <BendChecklist campaign={campaign} cells={cells} pick={run.shown} runningKey={runningKey}
            onPick={(p) => !running && setPick(p)} />
          <BendStation connected={connected} campaign={campaign} run={run} laneColor={laneColor} />
        </>
      ) : view === 'results' ? (
        <BendResults
          campaign={campaign}
          runs={runs}
          laneColor={laneColor}
          predict={(radiusMm, angleDeg, forceN) => lossPct(currentModelParams(), radiusMm, angleDeg, forceN)}
          onPickCell={(card, massKg) => {
            if (!running) setPick({ card, massKg })
            setView('checklist')
          }}
        />
      ) : view === 'model' ? (
        <ModelExplorer points={measured} forceN={campaign.plan.masses_kg.length ? campaign.plan.masses_kg[campaign.plan.masses_kg.length - 1] * G : null} />
      ) : (
        <BendFiles campaign={campaign} runs={runs} running={running} laneColor={laneColor} onError={onError} />
      )}
    </section>
  )
}

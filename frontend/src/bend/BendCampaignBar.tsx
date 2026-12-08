// Which campaign is on the bench, and what it is: the two lanes (motor, tube,
// liner, tendon) and the plan (cards, weights, how long a run is). A campaign
// is one pair of tubes taken through the cards; other tubes are a new campaign.

import { useEffect, useState } from 'react'
import { api } from '../api/rest'
import { NumInput } from '../components/common/NumInput'
import { motorLabel, useBenchStore } from '../bench/benchStore'
import { useBendStore } from './bendStore'
import type { BendLane, BendPlan } from './bendTypes'

const RADII = [10, 20, 30, 50]
const ANGLES = [30, 60, 90]

/** A text box that keeps what is typed until it is left. */
function Text({ value, placeholder, disabled, onCommit }: {
  value: string
  placeholder?: string
  disabled?: boolean
  onCommit: (v: string) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <input
      type="text"
      value={draft ?? value}
      placeholder={placeholder}
      disabled={disabled}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        if (draft !== null && draft !== value) onCommit(draft.trim())
        setDraft(null)
      }}
      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
    />
  )
}

function Toggles({ all, on, unit, disabled, onChange }: {
  all: number[]
  on: number[]
  unit: string
  disabled: boolean
  onChange: (v: number[]) => void
}) {
  return (
    <span className="load-window" role="group">
      {[...new Set([...all, ...on])].sort((a, b) => a - b).map((v) => (
        <button key={v} className={`btn btn-secondary ${on.includes(v) ? 'on' : ''}`} disabled={disabled}
          onClick={() => onChange(on.includes(v) ? on.filter((x) => x !== v) : [...on, v].sort((a, b) => a - b))}>
          {v}{unit}
        </button>
      ))}
    </span>
  )
}

export function BendCampaignBar({ running, onError }: { running: boolean; onError: (e: unknown) => void }) {
  const { campaigns, campaign, campaignId, loaded, open, refreshList, save } = useBendStore()
  const motors = useBenchStore((s) => s.motors)
  const [name, setName] = useState('')
  const [adding, setAdding] = useState(false)
  const [masses, setMasses] = useState<string | null>(null)

  useEffect(() => setMasses(null), [campaignId])

  const run = (action: () => Promise<unknown>) => void action().catch(onError)

  const create = () =>
    run(async () => {
      // A new campaign starts from the lanes and plan of the one that is open.
      const made = await api.createBendCampaign({
        name: name.trim(),
        lanes: campaign?.lanes.map((l) => ({ ...l, tube: '', notes: '' })),
        plan: campaign?.plan,
      })
      setName('')
      setAdding(false)
      await refreshList()
      await open(made.id)
    })

  const setLane = (key: string, p: Partial<BendLane>) =>
    campaign && run(() => save({ lanes: campaign.lanes.map((l) => (l.key === key ? { ...l, ...p } : l)) }))
  const setPlan = (p: Partial<BendPlan>) => campaign && run(() => save({ plan: { ...campaign.plan, ...p } }))

  const commitMasses = () => {
    if (masses === null || !campaign) return
    const list = masses.split(/[,;\s]+/).map(Number).filter((v) => Number.isFinite(v) && v > 0)
    setMasses(null)
    if (list.length > 0) setPlan({ masses_kg: [...new Set(list)].sort((a, b) => a - b) })
  }

  const plan = campaign?.plan

  return (
    <div className="bend-campaign">
      <div className="bend-campaign-pick">
        <label className="bend-inline">
          <span>campaign</span>
          <select value={campaignId ?? ''} disabled={running || campaigns.length === 0}
            onChange={(e) => run(() => open(e.target.value || null))}>
            {campaigns.length === 0 && <option value="">{loaded ? 'none yet' : '…'}</option>}
            {campaigns.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} · {c.counted} run{c.counted === 1 ? '' : 's'}
              </option>
            ))}
          </select>
        </label>
        {adding ? (
          <form className="bend-inline" onSubmit={(e) => { e.preventDefault(); if (name.trim()) create() }}>
            <input type="text" autoFocus value={name} placeholder="what is on the two lanes, e.g. PTFE liner vs. bare"
              className="bend-name" onChange={(e) => setName(e.target.value)} />
            <button className="btn btn-primary" type="submit" disabled={!name.trim()}>create</button>
            <button className="btn btn-secondary" type="button" onClick={() => setAdding(false)}>cancel</button>
          </form>
        ) : (
          <button className="btn btn-secondary" disabled={running} onClick={() => setAdding(true)}
            title="one pair of tubes taken through the cards; other tubes are a new campaign">
            + new campaign
          </button>
        )}
      </div>

      {campaign && plan && (
        <details className="bend-setup">
          <summary>
            lanes and plan
            <span className="bend-setup-brief">
              {campaign.lanes.map((l) => `${l.key}: ${l.motor_id === null ? 'no motor' : motorLabel(motors, l.motor_id)}${l.tube ? ` · ${l.tube}` : ''}`).join('   ')}
              {'   ·   '}
              {plan.radii_mm.length * plan.angles_deg.length} cards × {plan.masses_kg.map((m) => `${m} kg`).join(', ')}
            </span>
          </summary>
          <label className="bend-field bend-notes">
            <span>campaign name</span>
            <Text value={campaign.name} disabled={running} onCommit={(v) => v && run(() => save({ name: v }))} />
          </label>
          <div className="bend-lanes">
            {campaign.lanes.map((lane) => (
              <fieldset key={lane.key} className="bend-lane" disabled={running}>
                <legend>lane {lane.key}</legend>
                <label className="bend-field">
                  <span>motor</span>
                  <select value={lane.motor_id ?? ''}
                    onChange={(e) => setLane(lane.key, { motor_id: e.target.value === '' ? null : Number(e.target.value) })}>
                    <option value="">none — lane not used</option>
                    {motors.map((m) => (
                      <option key={m.id} value={m.id}>{motorLabel(motors, m.id)} (id {m.id})</option>
                    ))}
                    {lane.motor_id !== null && !motors.some((m) => m.id === lane.motor_id) && (
                      <option value={lane.motor_id}>id {lane.motor_id} (not on the bus)</option>
                    )}
                  </select>
                </label>
                <label className="bend-field">
                  <span>tube</span>
                  <Text value={lane.tube} placeholder="type, bore / outer Ø" onCommit={(tube) => setLane(lane.key, { tube })} />
                </label>
                <label className="bend-field">
                  <span>tendon</span>
                  <Text value={lane.tendon} placeholder="material, Ø" onCommit={(tendon) => setLane(lane.key, { tendon })} />
                </label>
                <label className="hang-check">
                  <input type="checkbox" checked={lane.liner} onChange={(e) => setLane(lane.key, { liner: e.target.checked })} />
                  PTFE liner inside the tube
                </label>
              </fieldset>
            ))}
          </div>
          <div className="bend-plan">
            <div className="bend-field">
              <span>radii</span>
              <Toggles all={RADII} on={plan.radii_mm} unit=" mm" disabled={running} onChange={(radii_mm) => setPlan({ radii_mm })} />
            </div>
            <div className="bend-field">
              <span>wrap angles</span>
              <Toggles all={ANGLES} on={plan.angles_deg} unit="°" disabled={running} onChange={(angles_deg) => setPlan({ angles_deg })} />
            </div>
            <label className="bend-field" title="every card is run at each of these weights; separate several with a comma">
              <span>weights</span>
              <input type="text" className="bend-masses" disabled={running} value={masses ?? plan.masses_kg.join(', ')}
                onChange={(e) => setMasses(e.target.value)} onBlur={commitMasses}
                onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
              <small>kg</small>
            </label>
            <label className="bend-field" title="how often each card is run at each weight">
              <span>runs per card</span>
              <NumInput value={plan.repeats} min={1} max={20} step={1} disabled={running}
                onChange={(e) => setPlan({ repeats: Math.round(Number(e.target.value)) })} />
              <small />
            </label>
            <label className="bend-field" title="straight runs per weight: one opens the session, the rest close it, so the drift in between shows">
              <span>straight runs</span>
              <NumInput value={plan.baselines} min={1} max={20} step={1} disabled={running}
                onChange={(e) => setPlan({ baselines: Math.round(Number(e.target.value)) })} />
              <small>per weight</small>
            </label>
          </div>
          <label className="bend-field bend-notes">
            <span>notes</span>
            <Text value={campaign.notes} placeholder="anything about this campaign" disabled={running}
              onCommit={(notes) => run(() => save({ notes }))} />
          </label>
        </details>
      )}
    </div>
  )
}

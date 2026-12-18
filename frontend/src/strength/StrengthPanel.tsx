// The strength campaign on the Hand tab.
// Attach any weight, move the joint or whole-hand grasp from rest to target
// (once or repeated N times), hold while observing whether it lifted (with live
// position, motor current, and temperature streamed & logged), and click Pass
// or Fail for each weight.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api/rest'
import type { ServoGainsMap } from '../api/types'
import { NumInput } from '../components/common/NumInput'
import { NeutralButton } from '../components/motors/NeutralButton'
import { servoPidPresetsFor, type ServoPidPreset } from '../components/motors/servoPidPresets'
import { HandScenePanel } from '../components/three/HandScenePanel'
import { useStreamFrame } from '../hooks/useStreamFrame'
import { useAppStore } from '../state/appStore'
import { isOperationActive, useOperationStore } from '../state/operationStore'
import { PoseEditor } from './PoseEditor'
import {
  type AnglePreset,
  type LoggedServoPid,
  type PinchCalcRow,
  type PoseMode,
  type StrengthAttempt,
  type StrengthCard,
  type StrengthLive,
  type StrengthPlan,
  type StrengthTest,
  type StrengthView,
  type Verdict,
  calcMechanics,
  motionOf,
  readingWords,
  verdictOf,
  verdictWords,
} from './types'

const CAMPAIGN_KEY = 'orca-bench.strength.campaign'
const HIGH_CURRENT_MA = 500
const RELEASE_HOLD_MAX_TEMP_C = 65
// A lift does not start while one of its motors is above this.
const MAX_START_TEMP_C = 60
const WARM_TEMP_C = 50
// A motor with no current limit stays this far inside its joint's range.
const UNCAPPED_END_MARGIN_DEG = 8
const COLUMNS = ['index', 'middle', 'ring', 'pinky', 'thumb', 'hand'] as const

const FINGER_LABEL: Record<string, string> = {
  index: 'Index',
  middle: 'Middle',
  ring: 'Ring',
  pinky: 'Pinky',
  thumb: 'Thumb',
  hand: 'Whole Hand',
}

const MARK: Record<StrengthCard['state'], string> = { todo: '○', part: '◐', done: '✓', skipped: '–' }

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function remember(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* storage disabled */
  }
}

const fmtG = (v: number | null | undefined) =>
  v === null || v === undefined ? '—' : Number.isInteger(v) ? `${v} g` : `${v.toFixed(1)} g`
const fmtN = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${v.toFixed(2)} N`)
const fmtMinSec = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
const fmtNm = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${v.toFixed(3)} N·m`)
const fmtDeg = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${v.toFixed(1)}°`)
const fmtMa = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${v.toFixed(0)} mA`)
const fmtTemp = (s: number | null | undefined, e?: number | null) => {
  if (s == null && e == null) return '—'
  if (s != null && e != null && Math.round(s) !== Math.round(e)) return `${s.toFixed(0)}→${e.toFixed(0)} °C`
  return `${(e ?? s ?? 0).toFixed(0)} °C`
}
const fmtReps = (a: StrengthAttempt) => {
  const total = a.reps ?? 1
  if (total <= 1) return ''
  const done = a.reps_completed ?? total
  return done < total ? ` × ${done}/${total}` : ` × ${total}`
}
const singlePid = (g: StrengthAttempt['servo_gains']): LoggedServoPid | null => {
  if (!g || typeof g !== 'object') return null
  if ('kp' in g || 'ki' in g || 'kd' in g) return g as LoggedServoPid
  return null
}
const fmtPid = (g: LoggedServoPid | null | undefined) =>
  g && (g.kp != null || g.ki != null || g.kd != null)
    ? `PID ${g.kp ?? '—'}/${g.ki ?? '—'}/${g.kd ?? '—'}`
    : null
const fmtTime = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

function cardLabel(card: StrengthCard, tests: StrengthTest[]): string {
  const test = tests.find((t) => t.key === card.test)
  const testName = test?.label.replace(/^\d+ · /, '') ?? card.test
  if (card.finger === 'hand' || test?.fingers.length === 1) return `${testName} · ${card.current_ma} mA`
  return `${FINGER_LABEL[card.finger] ?? card.finger} · ${testName} · ${card.current_ma} mA`
}

export function StrengthPanel({ ready, blocker }: { ready: boolean; blocker: string | null }) {
  const setError = useAppStore((s) => s.setError)
  const [campaigns, setCampaigns] = useState<{ id: string; name: string; created: string }[]>([])
  const [campaignId, setCampaignId] = useState<string | null>(() => stored(CAMPAIGN_KEY))
  const [view, setView] = useState<StrengthView | null>(null)
  const [pick, setPick] = useState<string | null>(null)

  const fail = useCallback((e: unknown) => setError(String((e as Error).message ?? e)), [setError])

  const reload = useCallback(
    (id: string | null = campaignId) => {
      if (!id) return Promise.resolve()
      return api
        .strengthCampaign(id)
        .then(setView)
        .catch((e) => {
          setView(null)
          fail(e)
        })
    },
    [campaignId, fail],
  )

  useEffect(() => {
    api
      .strengthCampaigns()
      .then((r) => {
        setCampaigns(r.campaigns)
        if (campaignId && !r.campaigns.some((c) => c.id === campaignId)) setCampaignId(r.campaigns[0]?.id ?? null)
        else if (!campaignId && r.campaigns.length) setCampaignId(r.campaigns[0].id)
      })
      .catch(fail)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (campaignId) remember(CAMPAIGN_KEY, campaignId)
    void reload(campaignId)
  }, [campaignId, reload])

  const op = useOperationStore((s) => s.operation)
  const lift = op?.kind === 'strength_lift' ? op : null
  const running = lift !== null && isOperationActive(lift)
  const lastState = useRef<string | null>(null)
  useEffect(() => {
    const key = lift ? `${lift.run_id}:${lift.state}` : null
    if (key === lastState.current) return
    lastState.current = key
    if (lift && (lift.params.campaign as string) === campaignId) {
      setPick(lift.params.card as string)
      if (!isOperationActive(lift)) void reload()
    }
  }, [lift, campaignId, reload])

  const newCampaign = () => {
    const name = window.prompt('Name of the new campaign', `Strength ${new Date().toISOString().slice(0, 10)}`)
    if (name === null) return
    api
      .createStrengthCampaign(name)
      .then((v) => {
        setCampaigns((list) => [{ id: v.campaign.id, name: v.campaign.name, created: v.campaign.created }, ...list])
        setCampaignId(v.campaign.id)
        setView(v)
      })
      .catch(fail)
  }

  const update = (body: Parameters<typeof api.updateStrengthCampaign>[1]) => {
    if (!view) return
    api.updateStrengthCampaign(view.campaign.id, body).then(setView).catch(fail)
  }

  const cards = useMemo(() => (view ? Object.values(view.cards) : []), [view])
  const nextCard = cards.find((c) => c.state === 'part' || c.state === 'todo') ?? null
  const card = (pick && view?.cards[pick]) || nextCard
  const finished = cards.filter((c) => c.state === 'done' || c.state === 'skipped').length
  const pairKey = card ? `${card.test}:${card.finger}` : ''

  return (
    <div className="strength">
      <section className="panel strength-bar">
        <span className="strength-bar-label">Campaign</span>
        <select
          value={campaignId ?? ''}
          disabled={running}
          onChange={(e) => {
            setPick(null)
            setCampaignId(e.target.value || null)
          }}
        >
          {campaigns.length === 0 && <option value="">none yet</option>}
          {campaigns.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <button className="btn btn-secondary" disabled={running} onClick={newCampaign}>
          + new campaign
        </button>
        {view?.campaign.hand && (
          <span className="strength-dim">hand {view.campaign.hand.nickname ?? view.campaign.hand.id}</span>
        )}
        {view && (
          <a className="btn btn-secondary strength-right" href={`/api/strength/campaigns/${view.campaign.id}/summary.csv`}>
            results CSV
          </a>
        )}
      </section>

      {!view ? (
        <section className="panel panel-empty">
          {campaigns.length === 0 ? 'Start a campaign: + new campaign.' : 'Loading the campaign…'}
        </section>
      ) : (
        <>
          <HeatHold />
          <PlanEditor plan={view.campaign.plan} disabled={running} onChange={(plan) => update({ plan })} />
          <section className="panel">
            <div className="strength-progress">
              <span>
                {finished} of {cards.length} cards marked done
              </span>
              <span className="strength-progress-bar">
                <i style={{ width: `${cards.length ? (100 * finished) / cards.length : 0}%` }} />
              </span>
              {nextCard && nextCard.key !== card?.key && (
                <button className="btn btn-secondary" disabled={running} onClick={() => setPick(nextCard.key)}>
                  next open: {cardLabel(nextCard, view.campaign.plan.tests)} →
                </button>
              )}
            </div>
            <Checklist
              view={view}
              picked={card?.key ?? null}
              runningCard={running ? (lift?.params.card as string) : null}
              onPick={(k) => !running && setPick(k)}
            />
          </section>
          {card && (
            <div className="strength-split">
              <Station
                key={card.key}
                view={view}
                card={card}
                ready={ready}
                blocker={blocker}
                live={running && lift?.params.card === card.key ? (lift.extra as StrengthLive | null) : null}
                running={running}
                phase={running ? lift?.phase ?? null : null}
                onView={setView}
                onMark={(state) => update({ marked: { [card.key]: state } })}
                onUpdateTest={(testKey, patchTest) =>
                  update({
                    plan: {
                      tests: view.campaign.plan.tests.map((t) => (t.key === testKey ? { ...t, ...patchTest } : t)),
                    },
                  })
                }
                onLever={(mm) => {
                  const next = { ...view.campaign.plan.levers_mm }
                  if (mm === null || !Number.isFinite(mm) || mm <= 0) delete next[pairKey]
                  else next[pairKey] = mm
                  update({ plan: { levers_mm: next } })
                }}
                onTipLever={(mm) => {
                  const next = { ...(view.campaign.plan.tip_levers_mm ?? {}) }
                  if (mm === null || !Number.isFinite(mm) || mm <= 0) delete next[pairKey]
                  else next[pairKey] = mm
                  update({ plan: { tip_levers_mm: next } })
                }}
              />
              <HandScenePanel height={440} />
            </div>
          )}
          <Results view={view} onPick={(k) => !running && setPick(k)} />
          <PinchCalc rows={view.pinch_calc ?? []} />
          <ManualTests view={view} onSave={(key, entry) => update({ manual: { [key]: entry } })} />
        </>
      )}
    </div>
  )
}

function Checklist({
  view,
  picked,
  runningCard,
  onPick,
}: {
  view: StrengthView
  picked: string | null
  runningCard: string | null
  onPick: (key: string) => void
}) {
  const plan = view.campaign.plan
  const usedCols = COLUMNS.filter((col) => plan.tests.some((t) => t.fingers.includes(col)))

  const box = (c: StrengthCard | undefined) => {
    if (!c) return null
    const hasUnjudged = (c.unjudged ?? 0) > 0
    const outcome = c.reading_unit
      ? c.force_n !== null
        ? c.until_release
          ? `${c.heat_limited ? '≥ ' : ''}${fmtG(c.reading_g)}`
          : fmtN(c.force_n)
        : null
      : c.no_weight
      ? c.result
        ? verdictWords(true)[c.result].toLowerCase()
        : null
      : c.max_pass_g !== null
        ? fmtG(c.max_pass_g)
        : null
    return (
      <button
        key={c.key}
        className={`strength-box ${c.state} ${hasUnjudged ? 'unjudged' : ''} ${picked === c.key ? 'picked' : ''} ${runningCard === c.key ? 'going' : ''}`}
        title={`${cardLabel(c, plan.tests)} — ${c.attempts} attempt(s)${c.no_weight ? (outcome ? `, ${outcome}` : '') : c.max_pass_g != null ? `, max pass ${fmtG(c.max_pass_g)} (${fmtN(c.force_n)})` : ''}${hasUnjudged ? ` (${c.unjudged} awaiting ${c.until_release ? 'the slip weight' : c.reading_unit ? 'a reading' : 'Pass/Fail'})` : ''}`}
        onClick={() => onPick(c.key)}
      >
        <span className="strength-box-ma">{c.current_ma} mA</span>
        <span className="strength-box-mark">
          {runningCard === c.key ? '●' : hasUnjudged ? '?' : MARK[c.state]}
        </span>
        <span className="strength-box-g">
          {outcome ?? (c.attempts > 0 ? `${c.attempts}×` : '')}
        </span>
      </button>
    )
  }

  return (
    <div className="strength-matrix-wrap">
      <table className="strength-matrix">
        <thead>
          <tr>
            <th />
            {usedCols.map((f) => (
              <th key={f}>{FINGER_LABEL[f]}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {plan.tests.map((t) => (
            <tr key={t.key}>
              <th>{t.label}</th>
              {usedCols.map((f) => (
                <td key={f}>
                  {t.fingers.includes(f) && (
                    <span className="strength-boxes">
                      {plan.currents_ma.map((ma) => box(view.cards[`${t.key}:${f}:${ma}`]))}
                    </span>
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Station({
  view,
  card,
  ready,
  blocker,
  live,
  running,
  phase,
  onView,
  onMark,
  onUpdateTest,
  onLever,
  onTipLever,
}: {
  view: StrengthView
  card: StrengthCard
  ready: boolean
  blocker: string | null
  live: StrengthLive | null
  running: boolean
  phase: string | null
  onView: (v: StrengthView) => void
  onMark: (state: 'done' | 'skipped' | null) => void
  onUpdateTest: (testKey: string, patch: Partial<StrengthTest>) => void
  onLever: (mm: number | null) => void
  onTipLever: (mm: number | null) => void
}) {
  const setError = useAppStore((s) => s.setError)
  const torqueOn = useAppStore((s) => s.status?.torque_enabled ?? false)
  const connected = useAppStore((s) => s.status?.state === 'connected' || s.status?.state === 'degraded')
  const handInfo = useAppStore((s) => s.handInfo)
  const plan = view.campaign.plan
  const test = plan.tests.find((t) => t.key === card.test)
  const isMulti = Boolean(test?.motion)
  const noWeight = Boolean(test?.no_weight)
  const reading = Boolean(test?.reading_unit)
  const untilRelease = Boolean(test?.until_release)
  const words = verdictWords(noWeight)
  const rw = readingWords(untilRelease)
  const joint = !isMulti && test?.joint ? test.joint.replace('{f}', card.finger) : ''
  const jointInfo = useMemo(
    () => (!isMulti && joint ? handInfo?.joints.find((j) => j.id === joint) ?? null : null),
    [isMulti, joint, handInfo],
  )
  const uncapped = jointInfo?.current_limited === false
  const endMargin = uncapped ? UNCAPPED_END_MARGIN_DEG : 0
  const romMin = Math.round(((jointInfo?.rom[0] ?? -25) + endMargin) * 100) / 100
  const romMax = Math.round(((jointInfo?.rom[1] ?? 100) - endMargin) * 100) / 100
  const jointNeutral = jointInfo?.neutral ?? 0
  // A single-joint card in the whole-hand column moves that joint only.
  const moveName = card.finger === 'hand' ? joint : FINGER_LABEL[card.finger] ?? card.finger

  const resolveAngle = (preset: AnglePreset | undefined, custom: number) => {
    if (preset === 'rom_min') return romMin
    if (preset === 'rom_max') return romMax
    if (preset === 'zero') return Math.max(romMin, Math.min(romMax, 0))
    if (preset === 'neutral') return Math.max(romMin, Math.min(romMax, jointNeutral))
    return custom
  }
  const effFromDeg = test ? resolveAngle(test.from_preset, test.from_deg) : 0
  const effToDeg = test ? resolveAngle(test.to_preset, test.to_deg) : 90

  const cardMotion = useMemo(() => (isMulti ? motionOf(test, card.finger) : null), [isMulti, test, card.finger])
  const activeJointNames = useMemo(
    () => (cardMotion ? Object.keys(cardMotion) : joint ? [joint] : []),
    [cardMotion, joint],
  )
  const motorIds = useMemo(() => {
    if (!handInfo) return []
    return activeJointNames
      .map((jn) => handInfo.joints.find((j) => j.id === jn)?.motor_id)
      .filter((m): m is number => m !== null && m !== undefined)
      .map((m) => Math.abs(m))
  }, [handInfo, activeJointNames])

  const attempts = useMemo(
    () => view.attempts.filter((a) => a.card === card.key).slice().reverse(),
    [view.attempts, card.key],
  )
  const latestAttempt = attempts[0] ?? null

  const [weight, setWeight] = useState<number>(() => card.last_weight_g ?? card.max_pass_g ?? 0)
  const [reps, setReps] = useState<number>(() => latestAttempt?.reps ?? 1)
  const [confirmHigh, setConfirmHigh] = useState(false)
  const [expandedAttempt, setExpandedAttempt] = useState<string | null>(null)
  const high = card.current_ma > HIGH_CURRENT_MA

  const pairKey = `${card.test}:${card.finger}`
  const lever = plan.levers_mm[pairKey] ?? null
  const tipLever = plan.tip_levers_mm?.[pairKey] ?? null
  const liveMech = calcMechanics(weight, isMulti ? null : lever, isMulti ? null : tipLever)

  const fail = (e: unknown) => setError(String((e as Error).message ?? e))
  const patchAttempt = (a: StrengthAttempt, body: Parameters<typeof api.updateStrengthAttempt>[2]) =>
    api.updateStrengthAttempt(view.campaign.id, a.id, body).then(onView).catch(fail)

  const setVerdict = (a: StrengthAttempt, v: Verdict | null) => patchAttempt(a, { verdict: v })

  const start = (opts: { weight?: number; reps?: number; repeatOf?: string; poseOnly?: PoseMode } = {}) =>
    api
      .operationStart('strength_lift', {
        campaign: view.campaign.id,
        card: card.key,
        weight_g: opts.weight ?? weight,
        reps: opts.poseOnly || untilRelease ? 1 : Math.max(1, Math.round(opts.reps ?? reps)),
        confirm_high_current: confirmHigh,
        repeat_of: opts.repeatOf ?? null,
        pose_only: opts.poseOnly ?? null,
        rest_only: opts.poseOnly === 'rest',
      })
      .then(() => setError(null))
      .catch(fail)

  const movePose = (poseOnly: PoseMode) => void start({ poseOnly })
  const sendHoldCmd = (cmd: 'pass' | 'fail' | 'lower') => api.operationInput(cmd).catch(fail)

  const repeat = (a: StrengthAttempt) => {
    const r = a.reps ?? 1
    setWeight(a.weight_g)
    setReps(r)
    void start({ weight: a.weight_g, reps: r, repeatOf: a.id })
  }
  const nudge = (delta: number) => setWeight((w) => Math.max(0, Math.round((w + delta) * 10) / 10))

  // A joint that holds still through the grasp keeps holding still at the new angle.
  const saveMultiPose = (which: 'rest' | 'target', pose: Record<string, number>) => {
    if (!test || !cardMotion) return
    const nextMotion: Record<string, [number, number]> = {}
    for (const [j, [lo, hi]] of Object.entries(cardMotion)) {
      const v = pose[j]
      if (v === undefined) nextMotion[j] = [lo, hi]
      else if (which === 'rest') nextMotion[j] = [v, hi]
      else nextMotion[j] = [lo === hi ? v : lo, v]
    }
    // A joint the card held at a fixed angle joins the pose, holding still at the saved angle.
    for (const [j, v] of Object.entries(pose)) {
      if (!(j in nextMotion)) nextMotion[j] = [v, v]
    }
    const poses = test.by_finger
      ? { by_finger: { ...test.by_finger, [card.finger]: { ...test.by_finger[card.finger], motion: nextMotion } } }
      : { motion: nextMotion }
    onUpdateTest(test.key, { ...poses, from_preset: 'custom', to_preset: 'custom' })
  }
  // Finger spread the card holds at a fixed angle unless a saved pose sets it.
  const heldJoints = useMemo(() => {
    const raw = { ...test?.posture, ...test?.by_finger?.[card.finger]?.posture }
    return Object.fromEntries(
      Object.entries(raw)
        .map(([j, v]) => [j.replace('{f}', card.finger), v] as const)
        .filter(([j]) => j.endsWith('_abd') && !(cardMotion && j in cardMotion)),
    )
  }, [test, card.finger, cardMotion])
  const poseJoints = useMemo(
    () =>
      cardMotion
        ? [...Object.keys(cardMotion), ...Object.keys(heldJoints)]
            .map((id) => handInfo?.joints.find((j) => j.id === id))
            .filter((j): j is NonNullable<typeof j> => j !== undefined)
        : [],
    [cardMotion, heldJoints, handInfo],
  )

  const canMove = ready && connected && torqueOn && !running
  const canLift = canMove && (!high || confirmHigh) && Number.isFinite(weight) && weight >= 0 && reps >= 1
  const why = !ready
    ? blocker
    : !connected
      ? 'the hand is not connected'
      : !torqueOn
        ? 'torque is off'
        : running
          ? 'a move is running'
          : high && !confirmHigh
            ? `confirm ${card.current_ma} mA first`
            : null

  const activePhase = phase ?? live?.phase ?? null
  const totalLiveReps = live?.reps ?? 1
  const canFinishLive =
    running && (activePhase === 'hold' || (totalLiveReps > 1 && activePhase !== 'posture' && activePhase !== 'rest'))
  const span = Math.max(1, Math.abs(effToDeg - effFromDeg))
  const frac =
    live?.angle_deg != null ? Math.min(1, Math.max(0, Math.abs(live.angle_deg - effFromDeg) / span)) : 0

  return (
    <section className="panel strength-station">
      <header className="strength-station-head">
        <h2>{cardLabel(card, plan.tests)}</h2>
        <span className="strength-dim">
          {isMulti
            ? `${activeJointNames.length} joints · motors ${motorIds.join(', ') || '?'}`
            : `${joint} · motor ${motorIds[0] ?? '?'}`}
        </span>
        <CardTemp motorIds={motorIds} />
        {card.max_pass_g !== null && (
          <span className="strength-badge-pass">
            best pass: {fmtG(card.max_pass_g)} · {fmtN(card.force_n)}
            {card.torque_nm !== null ? ` · ${fmtNm(card.torque_nm)}` : ''}
          </span>
        )}
        {noWeight && card.result === 'pass' && <span className="strength-badge-pass">{words.pass.toLowerCase()}</span>}
        {reading && card.force_n !== null && <span className="strength-badge-pass">
            {card.heat_limited ? 'held' : rw.best} {fmtG(card.reading_g)} · {fmtN(card.force_n)}
            {card.heat_limited ? ` · ${heatWords(card.heat_after_s)}` : ''}
          </span>}
        <span className="strength-right">
          {card.state === 'done' || card.state === 'skipped' ? (
            <button className="btn btn-secondary" disabled={running} onClick={() => onMark(null)}>
              reopen card
            </button>
          ) : (
            <>
              <button className="btn btn-secondary" disabled={running} onClick={() => onMark('done')}>
                ✓ mark card done
              </button>
              <button className="btn btn-secondary" disabled={running} onClick={() => onMark('skipped')}>
                skip card
              </button>
            </>
          )}
        </span>
      </header>

      {test?.setup && <p className="strength-setup-note">{test.setup}</p>}
      {uncapped && (
        <p className="strength-setup-note strength-high">
          Motor {motorIds[0] ?? '?'} has no current limit: this lift runs at full output, whatever the card's current.
          Its range ends {UNCAPPED_END_MARGIN_DEG}° before each end stop, so it never pushes against one.
        </p>
      )}

      {!noWeight && (
        <div className="strength-fields">
          <label>
            <strong>weight</strong>
            <NumInput
              value={weight}
              min={0}
              step={1}
              disabled={running}
              onChange={(e) => setWeight(Math.max(0, Number(e.target.value) || 0))}
            />
            g
          </label>
          <span className="strength-nudge">
            {[-50, -10, -1, 1, 10, 50, 100].map((d) => (
              <button
                key={d}
                className="btn btn-secondary"
                disabled={running}
                title={`Adjust weight by ${d > 0 ? `+${d}` : d} g`}
                onClick={() => nudge(d)}
              >
                {d > 0 ? `+${d}` : `−${Math.abs(d)}`}
              </button>
            ))}
          </span>
          <span className="strength-force-readout" title="Calculated force (F = m·g) and joint torque (τ = F·lever)">
            = <strong>{fmtN(liveMech.weightN)}</strong>
            {liveMech.torqueNm !== null && (
              <>
                {' '}· τ <strong>{fmtNm(liveMech.torqueNm)}</strong>
              </>
            )}
            {liveMech.tipN !== null && tipLever !== lever && (
              <>
                {' '}· at tip <strong>{fmtN(liveMech.tipN)}</strong>
              </>
            )}
          </span>
        </div>
      )}

      <div className="strength-fields">
        {!untilRelease && (
          <>
            <label>
              <strong>repeats</strong>
              <NumInput
                value={reps}
                min={1}
                max={1000}
                step={1}
                disabled={running}
                onChange={(e) => setReps(Math.max(1, Math.min(1000, Math.round(Number(e.target.value) || 1))))}
              />
              ×
            </label>
            <span className="strength-nudge">
              {[1, 3, 5, 10, 20].map((r) => (
                <button
                  key={r}
                  className={`btn strength-preset-btn ${reps === r ? 'active' : ''}`}
                  disabled={running}
                  onClick={() => setReps(r)}
                >
                  {r}×
                </button>
              ))}
            </span>
          </>
        )}

        {!isMulti && (
          <>
            <label title="Distance from the tested joint's rotation axis to where the weight string/clip is attached">
              lever
              <NumInput
                value={lever ?? ''}
                min={1}
                step={1}
                disabled={running}
                onChange={(e) => onLever(e.target.value === '' ? null : Number(e.target.value))}
              />
              mm <small>axis→weight</small>
            </label>
            <label title="Optional: distance from the joint axis to the fingertip, to convert joint torque into equivalent fingertip force (N = τ / tip_lever)">
              tip
              <NumInput
                value={tipLever ?? ''}
                min={1}
                step={1}
                disabled={running}
                onChange={(e) => onTipLever(e.target.value === '' ? null : Number(e.target.value))}
              />
              mm <small>axis→tip (opt)</small>
            </label>
          </>
        )}

        {high && (
          <label className="strength-high">
            <input
              type="checkbox"
              checked={confirmHigh}
              disabled={running}
              onChange={(e) => setConfirmHigh(e.target.checked)}
            />
            confirm {card.current_ma} mA (&gt;{HIGH_CURRENT_MA} mA)
          </label>
        )}
      </div>

      {test && (
        <div className="strength-range-bar">
          <span className="strength-sub-label">lift range</span>
          {!isMulti ? (
            <>
              <button
                className={`btn strength-preset-btn ${test.from_preset === 'zero' && test.to_preset === 'rom_max' ? 'active' : ''}`}
                disabled={running}
                title={`Start straight (0°) and lift to full flex ROM limit (${romMax}°)`}
                onClick={() =>
                  onUpdateTest(test.key, { from_preset: 'zero', to_preset: 'rom_max', from_deg: 0, to_deg: romMax })
                }
              >
                0° → ROM max ({romMax}°)
              </button>
              <button
                className={`btn strength-preset-btn ${test.from_preset === 'rom_min' && test.to_preset === 'rom_max' ? 'active' : ''}`}
                disabled={running}
                title={`Full end-to-end ROM sweep (${romMin}° → ${romMax}°)`}
                onClick={() =>
                  onUpdateTest(test.key, {
                    from_preset: 'rom_min',
                    to_preset: 'rom_max',
                    from_deg: romMin,
                    to_deg: romMax,
                  })
                }
              >
                Full ROM ({romMin}° → {romMax}°)
              </button>
              <button
                className={`btn strength-preset-btn ${test.from_preset === 'neutral' && test.to_preset === 'rom_max' ? 'active' : ''}`}
                disabled={running}
                title={`Start at calibrated initial neutral (${jointNeutral}°) and lift to ROM max (${romMax}°)`}
                onClick={() =>
                  onUpdateTest(test.key, {
                    from_preset: 'neutral',
                    to_preset: 'rom_max',
                    from_deg: jointNeutral,
                    to_deg: romMax,
                  })
                }
              >
                Initial ({jointNeutral}°) → ROM max
              </button>
              {romMax >= 90 && (
                <button
                  className={`btn strength-preset-btn ${
                    (!test.from_preset || test.from_preset === 'custom') &&
                    (!test.to_preset || test.to_preset === 'custom') &&
                    test.from_deg === 70 &&
                    test.to_deg === 90
                      ? 'active'
                      : ''
                  }`}
                  disabled={running}
                  title="Horizontal lift from 70° to 90°"
                  onClick={() =>
                    onUpdateTest(test.key, { from_preset: 'custom', to_preset: 'custom', from_deg: 70, to_deg: 90 })
                  }
                >
                  70° → 90°
                </button>
              )}
              {joint === 'wrist' && (
                <button
                  className="btn strength-preset-btn"
                  disabled={running}
                  title={`Lift the other way: ${effToDeg}° → ${effFromDeg}°`}
                  onClick={() =>
                    onUpdateTest(test.key, {
                      from_preset: 'custom',
                      to_preset: 'custom',
                      from_deg: effToDeg,
                      to_deg: effFromDeg,
                    })
                  }
                >
                  ⇄ swap direction
                </button>
              )}
              <span className="strength-custom-angles">
                <label>
                  rest
                  <NumInput
                    value={effFromDeg}
                    step={5}
                    disabled={running}
                    onChange={(e) => onUpdateTest(test.key, { from_preset: 'custom', from_deg: Number(e.target.value) })}
                  />
                  °
                </label>
                <span className="strength-dim">→</span>
                <label>
                  target
                  <NumInput
                    value={effToDeg}
                    step={5}
                    disabled={running}
                    onChange={(e) => onUpdateTest(test.key, { to_preset: 'custom', to_deg: Number(e.target.value) })}
                  />
                  °
                </label>
              </span>
            </>
          ) : (
            <>
              <button
                className={`btn strength-preset-btn ${!test.from_preset || test.from_preset === 'custom' ? 'active' : ''}`}
                disabled={running}
                onClick={() => onUpdateTest(test.key, { from_preset: 'custom', to_preset: 'custom' })}
              >
                Preset grasp
              </button>
              <button
                className={`btn strength-preset-btn ${test.from_preset === 'rom_min' && test.to_preset === 'rom_max' ? 'active' : ''}`}
                disabled={running}
                title="Open every active joint to ROM min, then close all the way to ROM max"
                onClick={() => onUpdateTest(test.key, { from_preset: 'rom_min', to_preset: 'rom_max' })}
              >
                Full ROM (open → max close)
              </button>
              <button
                className={`btn strength-preset-btn ${test.from_preset === 'neutral' && test.to_preset === 'rom_max' ? 'active' : ''}`}
                disabled={running}
                title="Start at initial neutral pose and close all active joints to ROM max"
                onClick={() => onUpdateTest(test.key, { from_preset: 'neutral', to_preset: 'rom_max' })}
              >
                Initial → max close
              </button>
            </>
          )}
        </div>
      )}

      {cardMotion && poseJoints.length > 0 && (
        <PoseEditor
          key={card.finger}
          joints={poseJoints}
          motion={cardMotion}
          held={heldJoints}
          disabled={!canMove}
          why={canMove ? null : why}
          onSave={saveMultiPose}
        />
      )}

      <ServoPidBar
        connected={connected}
        running={running}
        motorIds={motorIds}
        fingerMotorIds={
          handInfo?.joints
            .filter((j) => j.id !== 'wrist' && j.motor_id !== null && j.motor_id !== undefined)
            .map((j) => Math.abs(j.motor_id as number)) ?? []
        }
        onError={fail}
      />

      <div className="strength-actions">
        {running ? (
          <>
            {canFinishLive && !reading && (
              <>
                <button
                  className="btn strength-pass-btn"
                  title={`Record "${words.pass}" and ${isMulti ? 'open' : 'lower'} smoothly`}
                  onClick={() => void sendHoldCmd('pass')}
                >
                  ✓ {noWeight ? words.pass : 'Pass'}
                  {totalLiveReps > 1 ? ' & Finish' : noWeight ? '' : ` (${words.pass})`}
                </button>
                <button
                  className="btn strength-fail-btn"
                  title={`Record "${words.fail}" and ${isMulti ? 'open' : 'lower'} smoothly`}
                  onClick={() => void sendHoldCmd('fail')}
                >
                  ✗ {noWeight ? words.fail : 'Fail'}
                  {totalLiveReps > 1 ? ' & Finish' : noWeight ? '' : ` (${words.fail})`}
                </button>
              </>
            )}
            {canFinishLive && (
              <button
                className="btn btn-secondary"
                title={
                  untilRelease
                    ? 'Open the hand. Support or catch the bar first, then enter the weight it slipped at'
                    : reading
                    ? 'End the hold, open smoothly, and enter the reading afterward'
                    : 'End remaining holds/reps, lower smoothly to rest, and judge Pass / Fail afterward'
                }
                onClick={() => void sendHoldCmd('lower')}
              >
                ▼ {totalLiveReps > 1 ? 'Finish & ' : ''}
                {reading ? 'Open' : 'Lower'}
              </button>
            )}
            <button
              className="btn strength-stop"
              title="Abort immediately without recording an attempt"
              onClick={() => api.operationStop().catch(fail)}
            >
              ■ Stop
            </button>
          </>
        ) : (
          <>
            <button className="btn strength-lift" disabled={!canLift} title={why ?? ''} onClick={() => void start()}>
              ▲ {reading ? rw.run : noWeight ? 'Squeeze' : `${isMulti ? 'Grasp & Hold' : 'Lift'} ${fmtG(weight)}`}
              {reps > 1 && !untilRelease ? ` × ${reps}` : ''}
              {!isMulti ? ` (${effFromDeg}° → ${effToDeg}°)` : ''}
            </button>
            {!running && why && <span className="strength-dim">{why}</span>}
          </>
        )}
      </div>

      {!running && (
        <div className="strength-quickmove">
          <span className="strength-sub-label">
            {isMulti ? 'move hand' : `move ${moveName}`}
          </span>
          <button
            className="btn btn-secondary"
            disabled={!canMove}
            title={
              isMulti
                ? 'Open all active grasp joints smoothly to their extended ROM limits'
                : `Extend ${joint} smoothly to its minimum ROM limit (${romMin}°)`
            }
            onClick={() => movePose('rom_min')}
          >
            ⇤ {isMulti ? 'Open (ROM min)' : `ROM min (${romMin}°)`}
          </button>
          <button
            className="btn btn-secondary"
            disabled={!canMove}
            title={
              isMulti ? 'Move all joints to 0° straight' : `Move ${moveName} joints to 0° straight`
            }
            onClick={() => movePose('zero')}
          >
            0° Straight
          </button>
          <button
            className="btn btn-secondary"
            disabled={!canMove}
            title={
              isMulti
                ? 'Move hand back to calibrated initial neutral position'
                : `Move ${moveName} back to its calibrated initial position`
            }
            onClick={() => movePose('neutral')}
          >
            ⌂ {isMulti || card.finger === 'hand' ? 'Initial' : 'Finger initial'}
          </button>
          <button
            className="btn btn-secondary"
            disabled={!canMove}
            title="Move to this test's starting rest posture without logging an attempt"
            onClick={() => movePose('rest')}
          >
            Rest ({isMulti ? 'open' : `${effFromDeg}°`})
          </button>
          {isMulti && (
            <button
              className="btn btn-secondary"
              disabled={!canMove}
              title="Move to this test's closed grasp pose at the console's current, without logging an attempt"
              onClick={() => movePose('target')}
            >
              Grasp (closed)
            </button>
          )}
          <button
            className="btn btn-secondary"
            disabled={!canMove}
            title={
              isMulti
                ? 'Close all active grasp joints smoothly to their flexed ROM limits (at base current)'
                : `Flex ${joint} smoothly to its maximum ROM limit (${romMax}°)`
            }
            onClick={() => movePose('rom_max')}
          >
            ⇥ {isMulti ? 'Close (ROM max)' : `ROM max (${romMax}°)`}
          </button>
          <span className="strength-sep" />
          <NeutralButton label="⌂ All neutral" />
          <button
            className="btn btn-secondary"
            disabled={!canMove}
            title="Move every joint on the hand smoothly to 0° flat"
            onClick={() => api.jointsZero().catch(fail)}
          >
            0° All flat
          </button>
        </div>
      )}

      {running && (
        <div className="strength-live">
          <span className="strength-live-phase">
            {totalLiveReps > 1 && (live?.rep ?? 0) > 0 ? `rep ${live?.rep}/${totalLiveReps} · ` : ''}
            {activePhase ?? 'starting'}
            {live?.hold_remaining_s != null && activePhase === 'hold'
              ? untilRelease
                ? ` until you press Open · opens by itself in ${fmtMinSec(live.hold_remaining_s)} or at ${RELEASE_HOLD_MAX_TEMP_C} °C`
                : ` · ${live.hold_remaining_s.toFixed(1)} s`
              : ''}
          </span>
          <span className="strength-live-angle">
            {live?.angle_deg != null ? `${live.angle_deg.toFixed(1)}°` : '—'}
            <small> / {live?.target_deg != null ? `${live.target_deg.toFixed(0)}°` : '—'}</small>
          </span>
          <span className="strength-live-metrics">
            <span>
              current: <strong>{fmtMa(live?.live_current_ma)}</strong>
            </span>
            <span>
              peak: <strong>{fmtMa(live?.peak_current_ma)}</strong>
            </span>
            {live?.temp_c != null && (
              <span>
                temp: <strong>{live.temp_c.toFixed(0)} °C</strong>
              </span>
            )}
          </span>
          <span className="strength-progress-bar wide">
            <i style={{ width: `${frac * 100}%` }} />
          </span>
        </div>
      )}

      {!running && latestAttempt && !latestAttempt.excluded && (
        <LatestBanner
          attempt={latestAttempt}
          noWeight={noWeight}
          reading={reading}
          untilRelease={untilRelease}
          leverMm={isMulti ? null : lever}
          tipLeverMm={isMulti ? null : tipLever}
          canLift={canLift}
          why={why}
          onVerdict={(v) => void setVerdict(latestAttempt, v)}
          onReading={(g) => void patchAttempt(latestAttempt, { measured_g: g })}
          onHeat={(on) => void patchAttempt(latestAttempt, { heat_fail: on })}
          onRepeat={() => repeat(latestAttempt)}
          onNote={(note) => void patchAttempt(latestAttempt, { note })}
        />
      )}

      {attempts.length > 0 && (
        <div className="strength-attempts-wrap">
          <table className="strength-attempts">
            <thead>
              <tr>
                <th>time</th>
                <th>weight / reps</th>
                <th>force / torque</th>
                <th>{reading ? rw.column : 'your verdict'}</th>
                <th>joint pos (start → held / max)</th>
                <th>motor pos</th>
                <th>current (hold / peak)</th>
                <th>temp</th>
                <th>note</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {attempts.map((a) => {
                const v = verdictOf(a)
                const hasBreakdown = (a.motors_summary?.length ?? 0) > 1
                const isOpen = expandedAttempt === a.id
                return (
                  <AttemptRows
                    key={a.id}
                    attempt={a}
                    noWeight={noWeight}
                    reading={reading}
                    untilRelease={untilRelease}
                    verdict={v}
                    leverMm={isMulti ? null : lever}
                    tipLeverMm={isMulti ? null : tipLever}
                    campaignId={view.campaign.id}
                    canLift={canLift}
                    hasBreakdown={hasBreakdown}
                    isOpen={isOpen}
                    onToggleOpen={() => setExpandedAttempt(isOpen ? null : a.id)}
                    onVerdict={(nv) => void setVerdict(a, nv)}
                    onReading={(g) => void patchAttempt(a, { measured_g: g })}
                    onHeat={(on) => void patchAttempt(a, { heat_fail: on })}
                    onRepeat={() => repeat(a)}
                    onToggleExclude={() => void patchAttempt(a, { excluded: !a.excluded })}
                    onNote={(note) => void patchAttempt(a, { note })}
                  />
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

function ServoPidBar({
  connected,
  running,
  motorIds,
  fingerMotorIds,
  onError,
}: {
  connected: boolean
  running: boolean
  motorIds: number[]
  fingerMotorIds: number[]
  onError: (e: unknown) => void
}) {
  const setError = useAppStore((s) => s.setError)
  const [gains, setGains] = useState<ServoGainsMap | null>(null)
  const [gainMax, setGainMax] = useState<number>(16383)
  const [persisted, setPersisted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [kp, setKp] = useState<number | ''>('')
  const [ki, setKi] = useState<number | ''>('')
  const [kd, setKd] = useState<number | ''>('')
  const [dirty, setDirty] = useState(false)

  const uniqueCardMotors = useMemo(() => Array.from(new Set(motorIds)), [motorIds])
  const uniqueFingerMotors = useMemo(() => Array.from(new Set(fingerMotorIds)), [fingerMotorIds])
  const primaryMotor = uniqueCardMotors[0] ?? null
  const primaryLive = primaryMotor !== null ? (gains?.[String(primaryMotor)] ?? null) : null
  // A card that tests another motor (the wrist) writes presets to that motor only.
  const fingerCard = uniqueCardMotors.every((m) => uniqueFingerMotors.includes(m))

  const refresh = useCallback(() => {
    if (!connected) return
    api
      .servoGains()
      .then((r) => {
        setGains(r.gains)
        if (r.gain_max !== null && r.gain_max !== undefined) setGainMax(r.gain_max)
        setPersisted(Boolean(r.persisted))
      })
      .catch(() => undefined)
  }, [connected])

  useEffect(() => {
    refresh()
  }, [refresh, primaryMotor])

  useEffect(() => {
    if (!primaryLive || dirty) return
    setKp(primaryLive.kp ?? '')
    setKi(primaryLive.ki ?? '')
    setKd(primaryLive.kd ?? '')
  }, [primaryLive, dirty])

  if (!connected || uniqueCardMotors.length === 0) return null
  if (gains !== null && primaryLive === null) return null

  const writeTargets = (targetMotors: number[], values: { kp?: number; ki?: number; kd?: number }) => {
    if (targetMotors.length === 0) return
    setBusy(true)
    api
      .setBatchServoGains({ motor_ids: targetMotors, ...values })
      .then((r) => {
        setGains(r.gains)
        if (r.gain_max !== null && r.gain_max !== undefined) setGainMax(r.gain_max)
        setPersisted(Boolean(r.persisted))
        setDirty(false)
        setError(null)
      })
      .catch(onError)
      .finally(() => setBusy(false))
  }

  const applyTyped = (allFingers: boolean) => {
    const payload: { kp?: number; ki?: number; kd?: number } = {}
    if (kp !== '' && Number.isFinite(kp)) payload.kp = Math.max(0, Math.min(gainMax, Math.round(kp)))
    if (ki !== '' && Number.isFinite(ki)) payload.ki = Math.max(0, Math.min(gainMax, Math.round(ki)))
    if (kd !== '' && Number.isFinite(kd)) payload.kd = Math.max(0, Math.min(gainMax, Math.round(kd)))
    if (Object.keys(payload).length === 0) return
    writeTargets(allFingers && uniqueFingerMotors.length > 0 ? uniqueFingerMotors : uniqueCardMotors, payload)
  }

  const applyPreset = (p: ServoPidPreset, allFingers: boolean) => {
    setKp(p.kp)
    setKi(p.ki)
    setKd(p.kd)
    setDirty(false)
    writeTargets(allFingers && uniqueFingerMotors.length > 0 ? uniqueFingerMotors : uniqueCardMotors, {
      kp: p.kp,
      ki: p.ki,
      kd: p.kd,
    })
  }

  const matchesPreset = (p: ServoPidPreset) =>
    primaryLive !== null && primaryLive.kp === p.kp && primaryLive.ki === p.ki && primaryLive.kd === p.kd

  const cardTargetLabel =
    uniqueCardMotors.length === 1 ? `M${uniqueCardMotors[0]}` : `${uniqueCardMotors.length} card motors`

  return (
    <div className="strength-pid-bar">
      <span
        className="strength-sub-label"
        title="Internal servo Position PID gains (RAM, saved per hand in setup.yaml). Adding Ki eliminates steady-state droop under heavy loads without faking the target angle; Kd prevents overshoot."
      >
        servo PID
      </span>
      <span className="strength-pid-inputs">
        <label title={`Position P gain (0..${gainMax}) — proportional stiffness`}>
          Kp
          <NumInput
            value={kp}
            min={0}
            max={gainMax}
            step={50}
            disabled={running || busy}
            onChange={(e) => {
              setDirty(true)
              setKp(e.target.value === '' ? '' : Number(e.target.value))
            }}
          />
        </label>
        <label title={`Position I gain (0..${gainMax}) — integrates residual error to eliminate steady-state droop`}>
          Ki
          <NumInput
            value={ki}
            min={0}
            max={gainMax}
            step={25}
            disabled={running || busy}
            onChange={(e) => {
              setDirty(true)
              setKi(e.target.value === '' ? '' : Number(e.target.value))
            }}
          />
        </label>
        <label title={`Position D gain (0..${gainMax}) — velocity damping to prevent overshoot`}>
          Kd
          <NumInput
            value={kd}
            min={0}
            max={gainMax}
            step={100}
            disabled={running || busy}
            onChange={(e) => {
              setDirty(true)
              setKd(e.target.value === '' ? '' : Number(e.target.value))
            }}
          />
        </label>
      </span>
      <button
        type="button"
        className="btn btn-secondary"
        disabled={running || busy || (kp === '' && ki === '' && kd === '')}
        title={`Write Kp / Ki / Kd to ${cardTargetLabel} and save for this hand`}
        onClick={() => applyTyped(false)}
      >
        {busy ? '…' : `set ${cardTargetLabel}`}
      </button>
      {fingerCard && uniqueFingerMotors.length > uniqueCardMotors.length && (
        <button
          type="button"
          className="btn btn-secondary"
          disabled={running || busy || (kp === '' && ki === '' && kd === '')}
          title={`Write Kp / Ki / Kd to all ${uniqueFingerMotors.length} finger motors (excluding wrist) and save for this hand`}
          onClick={() => applyTyped(true)}
        >
          set all fingers ({uniqueFingerMotors.length})
        </button>
      )}
      {gains !== null && (
        <span className="strength-pid-presets">
          {servoPidPresetsFor(gainMax).map((p) => (
            <button
              key={p.key}
              type="button"
              className={`btn strength-preset-btn ${matchesPreset(p) ? 'active' : ''}`}
              disabled={running || busy}
              title={`${p.title} (applies to ${fingerCard ? 'all finger motors' : cardTargetLabel})`}
              onClick={() => applyPreset(p, fingerCard)}
            >
              {p.shortLabel}
            </button>
          ))}
        </span>
      )}
      {primaryLive && (
        <span className="strength-dim strength-pid-status">
          live {cardTargetLabel}: {primaryLive.kp ?? '—'}/{primaryLive.ki ?? '—'}/{primaryLive.kd ?? '—'}
          {primaryLive.ki === 0 && (
            <span className="strength-pid-warn" title="With Ki=0 the servo runs pure P/PD and stops short under load before reaching max current">
              {' '}· Ki=0 (P-droop)
            </span>
          )}
          {persisted && ' · saved'}
        </span>
      )}
    </div>
  )
}

/** Live temperature of the card's motors; the hottest one when the card moves several. */
function CardTemp({ motorIds }: { motorIds: number[] }) {
  const [temps, setTemps] = useState<{ motor: number; temp: number }[]>([])
  const last = useRef('[]')
  useStreamFrame((frames) => {
    const next = motorIds.flatMap((motor) => {
      const temp = frames.motors.temps[String(motor)]
      return temp === undefined || temp === null ? [] : [{ motor, temp: Math.round(temp) }]
    })
    const json = JSON.stringify(next)
    if (json !== last.current) {
      last.current = json
      setTemps(next)
    }
  })
  if (temps.length === 0) return null
  const hottest = temps.reduce((a, b) => (b.temp > a.temp ? b : a))
  const level = hottest.temp > MAX_START_TEMP_C ? 'hot' : hottest.temp >= WARM_TEMP_C ? 'warm' : 'cool'
  return (
    <span
      className={`strength-temp ${level}`}
      title={`${temps.map((t) => `motor ${t.motor}: ${t.temp} °C`).join(', ')}. A lift does not start above ${MAX_START_TEMP_C} °C.`}
    >
      {temps.length > 1 ? `hottest: motor ${hottest.motor} · ` : ''}
      {hottest.temp} °C
      {level === 'hot' ? ` · too hot to start, wait for ${MAX_START_TEMP_C} °C` : ''}
    </span>
  )
}

/** Which motors are cooling after a thermal shutdown, and whether one hot motor stops the whole hand. */
function HeatHold() {
  const holdAll = useAppStore((s) => s.control?.fault_budgets?.thermal_hold_all ?? null)
  const setError = useAppStore((s) => s.setError)
  const [cooling, setCooling] = useState<{ id: string; joint: string | null; temp: number | null }[]>([])
  const last = useRef('[]')
  useStreamFrame((frames) => {
    const next = Object.entries(frames.motors.faults?.motors ?? {})
      .filter(([, entry]) => entry.recovery?.cooling)
      .map(([id, entry]) => {
        const temp = frames.motors.temps[id]
        return { id, joint: entry.joint, temp: temp === undefined ? null : Math.round(temp) }
      })
    const json = JSON.stringify(next)
    if (json !== last.current) {
      last.current = json
      setCooling(next)
    }
  })
  if (holdAll === null) return null
  return (
    <section className="panel strength-heat">
      <label title="Off: only the overheated motor is held off, and cards that do not use it still run. On: every motor is held off until the hot one has cooled; use it when the whole hand works at once and the motors heat each other.">
        <input
          type="checkbox"
          checked={holdAll}
          onChange={(e) =>
            void api
              .setFaultBudgets({ thermal_hold_all: e.target.checked })
              .then(() => setError(null))
              .catch((err) => setError(String((err as Error).message ?? err)))
          }
        />{' '}
        one overheated motor stops the whole hand
      </label>
      {cooling.length > 0 && (
        <span className="strength-pid-warn">
          {cooling
            .map((m) => `Motor ${m.id}${m.joint ? ` (${m.joint})` : ''}${m.temp !== null ? ` at ${m.temp} °C` : ''}`)
            .join(', ')}{' '}
          overheated and {cooling.length > 1 ? 'are' : 'is'} cooling.{' '}
          {holdAll
            ? 'Every motor is held off until then.'
            : 'Cards that do not use it still run.'}
        </span>
      )}
    </section>
  )
}

const heatWords = (heldS: number | null | undefined) =>
  `failed due to heat${heldS != null ? ` after ${heldS.toFixed(0)} s` : ''}`

/** Marks a hold that a hot motor ended, so its weight counts as held and not as the slip weight. */
function HeatFlag({ attempt, onChange }: { attempt: StrengthAttempt; onChange: (on: boolean) => void }) {
  return (
    <label
      className={`strength-heat ${attempt.heat_fail ? 'on' : ''}`}
      title="The hand opened because a motor got too hot, not because the bar slipped"
    >
      <input type="checkbox" checked={Boolean(attempt.heat_fail)} onChange={(e) => onChange(e.target.checked)} />
      {attempt.heat_fail ? heatWords(attempt.held_s) : 'failed due to heat'}
    </label>
  )
}

/** A reading in grams with its force in newtons, saved on Enter or when the field is left. */
function ReadingInput({
  value,
  placeholder,
  autoFocus,
  onChange,
}: {
  value: number | null
  placeholder: string
  autoFocus?: boolean
  onChange: (g: number | null) => void
}) {
  const [typed, setTyped] = useState<string>(value === null ? '' : String(value))
  const grams = typed.trim() === '' ? null : Number(typed.replace(',', '.'))
  const commit = (raw: string) => {
    const n = raw.trim() === '' ? null : Number(raw.replace(',', '.'))
    if (n !== null && (!Number.isFinite(n) || n < 0)) return
    if (n !== value) onChange(n)
  }
  return (
    <label className="strength-reading">
      <input
        type="text"
        inputMode="decimal"
        placeholder={placeholder}
        autoFocus={autoFocus}
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
      g
      <span className="strength-dim">
        = {grams !== null && Number.isFinite(grams) && grams >= 0 ? fmtN(calcMechanics(grams).weightN) : '— N'}
      </span>
    </label>
  )
}

function LatestBanner({
  attempt,
  noWeight,
  reading,
  untilRelease,
  leverMm,
  tipLeverMm,
  canLift,
  why,
  onVerdict,
  onReading,
  onHeat,
  onRepeat,
  onNote,
}: {
  attempt: StrengthAttempt
  noWeight: boolean
  reading: boolean
  untilRelease: boolean
  leverMm: number | null
  tipLeverMm: number | null
  canLift: boolean
  why: string | null
  onVerdict: (v: Verdict | null) => void
  onReading: (n: number | null) => void
  onHeat: (on: boolean) => void
  onRepeat: () => void
  onNote: (note: string) => void
}) {
  const v = verdictOf(attempt)
  const words = verdictWords(noWeight)
  const rw = readingWords(untilRelease)
  const mech = calcMechanics(attempt.weight_g, leverMm, tipLeverMm)
  const load = reading ? rw.load : noWeight ? 'Squeeze' : fmtG(attempt.weight_g)
  const measured = attempt.measured_g ?? null
  const tone = reading ? (measured !== null ? 'pass' : 'pending') : (v ?? 'pending')
  return (
    <div className={`strength-result ${tone}`}>
      <div className="strength-result-top">
        <strong>
          {load}
          {fmtReps(attempt)}
          {!noWeight && (
            <>
              {' '}({fmtN(mech.weightN)}
              {mech.torqueNm !== null ? ` · ${fmtNm(mech.torqueNm)}` : ''}
              {mech.tipN !== null && tipLeverMm !== leverMm ? ` · tip ${fmtN(mech.tipN)}` : ''})
            </>
          )}{' '}
          —{' '}
          {reading
            ? measured !== null
              ? attempt.heat_fail
                ? `held ${fmtG(measured)} = ${fmtN(attempt.measured_n)} · ${heatWords(attempt.held_s)}`
                : `${rw.got} ${fmtG(measured)} = ${fmtN(attempt.measured_n)}`
              : attempt.heat_fail
                ? `${heatWords(attempt.held_s)} — what weight was on the bar?`
                : rw.ask
            : v === 'pass'
            ? `${noWeight ? '' : 'PASSED · '}${words.pass} ✓`
            : v === 'fail'
              ? `${noWeight ? '' : 'FAILED · '}${words.fail} ✗`
              : words.ask}
        </strong>
        <span className="strength-dim">
          {attempt.start_deg != null ? `${attempt.start_deg.toFixed(1)}° → ` : ''}
          held {fmtDeg(attempt.hold_mean_deg)} (max {fmtDeg(attempt.reached_deg)}) · {fmtMa(attempt.hold_current_ma)}
          {attempt.peak_current_ma != null ? ` (peak ${attempt.peak_current_ma.toFixed(0)} mA)` : ''} ·{' '}
          {fmtTemp(attempt.start_temp_c, attempt.end_temp_c)}
        </span>
      </div>
      <div className="strength-result-actions">
        {reading ? (
          <>
            <ReadingInput
              key={`${attempt.id}:${measured}`}
              value={measured}
              placeholder={rw.placeholder}
              autoFocus
              onChange={onReading}
            />
            {untilRelease && <HeatFlag attempt={attempt} onChange={onHeat} />}
          </>
        ) : (
          <>
            <button
              className={`btn ${v === 'pass' ? 'strength-pass-btn active' : 'strength-pass-btn'}`}
              onClick={() => onVerdict('pass')}
            >
              ✓ {noWeight ? words.pass : `Pass (${words.pass})`}
            </button>
            <button
              className={`btn ${v === 'fail' ? 'strength-fail-btn active' : 'strength-fail-btn'}`}
              onClick={() => onVerdict('fail')}
            >
              ✗ {noWeight ? words.fail : `Fail (${words.fail})`}
            </button>
          </>
        )}
        <button
          className="btn btn-secondary"
          disabled={!canLift}
          title={why ?? 'Run this again with the same rep count and replace this attempt'}
          onClick={onRepeat}
        >
          ↻ Repeat {load.toLowerCase()}
          {(attempt.reps ?? 1) > 1 ? ` × ${attempt.reps}` : ''}
        </button>
        <input
          type="text"
          className="strength-note"
          placeholder={
            reading
              ? rw.note
              : noWeight
                ? 'note (which can or bottle, how far it gave way, …)'
                : 'note (slipped, partial lift, …)'
          }
          defaultValue={attempt.note}
          key={`${attempt.id}:${attempt.note}`}
          onBlur={(e) => e.target.value !== attempt.note && onNote(e.target.value)}
        />
      </div>
    </div>
  )
}

function AttemptRows({
  attempt: a,
  noWeight,
  reading,
  untilRelease,
  verdict: v,
  leverMm,
  tipLeverMm,
  campaignId,
  canLift,
  hasBreakdown,
  isOpen,
  onToggleOpen,
  onVerdict,
  onReading,
  onHeat,
  onRepeat,
  onToggleExclude,
  onNote,
}: {
  attempt: StrengthAttempt
  noWeight: boolean
  reading: boolean
  untilRelease: boolean
  verdict: Verdict | null
  leverMm: number | null
  tipLeverMm: number | null
  campaignId: string
  canLift: boolean
  hasBreakdown: boolean
  isOpen: boolean
  onToggleOpen: () => void
  onVerdict: (v: Verdict) => void
  onReading: (n: number | null) => void
  onHeat: (on: boolean) => void
  onRepeat: () => void
  onToggleExclude: () => void
  onNote: (note: string) => void
}) {
  const mech = calcMechanics(a.weight_g, leverMm, tipLeverMm)
  const words = verdictWords(noWeight)
  const rw = readingWords(untilRelease)
  return (
    <>
      <tr className={a.excluded ? 'excluded' : (reading ? a.measured_n == null : v === null) ? 'unjudged-row' : ''}>
        <td>{fmtTime(a.at)}</td>
        <td>
          <strong>{reading ? rw.load.toLowerCase() : noWeight ? 'squeeze' : fmtG(a.weight_g)}</strong>
          {(a.reps ?? 1) > 1 && <span className="strength-dim">{fmtReps(a)}</span>}
        </td>
        <td>
          {reading ? fmtN(a.measured_n) : noWeight ? '—' : fmtN(mech.weightN)}
          {mech.torqueNm !== null && <small className="strength-dim"> · {fmtNm(mech.torqueNm)}</small>}
          {mech.tipN !== null && tipLeverMm !== leverMm && (
            <small className="strength-dim"> (tip {fmtN(mech.tipN)})</small>
          )}
        </td>
        <td>
          {a.excluded ? (
            <span className="strength-dim">{a.repeated ? 'repeated' : 'excluded'}</span>
          ) : reading ? (
            <>
              <ReadingInput
                key={String(a.measured_g)}
                value={a.measured_g ?? null}
                placeholder={rw.placeholder}
                onChange={onReading}
              />
              {untilRelease && <HeatFlag attempt={a} onChange={onHeat} />}
            </>
          ) : (
            <span className="strength-verdict-pills">
              <button
                className={`btn strength-pill ${v === 'pass' ? 'is-pass' : ''}`}
                title={`Mark as: ${words.pass}`}
                onClick={() => onVerdict('pass')}
              >
                ✓ {noWeight ? words.pass : 'Pass'}
              </button>
              <button
                className={`btn strength-pill ${v === 'fail' ? 'is-fail' : ''}`}
                title={`Mark as: ${words.fail}`}
                onClick={() => onVerdict('fail')}
              >
                ✗ {noWeight ? words.fail : 'Fail'}
              </button>
            </span>
          )}
        </td>
        <td>
          {a.start_deg != null ? `${a.start_deg.toFixed(1)}° → ` : ''}
          {fmtDeg(a.hold_mean_deg ?? a.hold_min_deg)} <small className="strength-dim">({fmtDeg(a.reached_deg)})</small>
        </td>
        <td>
          {hasBreakdown ? (
            <button className="btn btn-secondary strength-mini-btn" onClick={onToggleOpen}>
              {a.motors_summary?.length} motors {isOpen ? '▾' : '▸'}
            </button>
          ) : (
            <>
              {fmtDeg(a.motor_hold_deg)}
              {fmtPid(singlePid(a.servo_gains)) && (
                <small className="strength-dim" style={{ display: 'block', fontSize: 10 }}>
                  {fmtPid(singlePid(a.servo_gains))}
                </small>
              )}
            </>
          )}
        </td>
        <td>
          {fmtMa(a.hold_current_ma)}
          {a.peak_current_ma != null && <small className="strength-dim"> / {a.peak_current_ma.toFixed(0)} mA</small>}
        </td>
        <td>{fmtTemp(a.start_temp_c, a.end_temp_c)}</td>
        <td>
          <input
            type="text"
            className="strength-row-note"
            placeholder="—"
            defaultValue={a.note}
            key={`${a.id}:${a.note}`}
            onBlur={(e) => e.target.value !== a.note && onNote(e.target.value)}
          />
        </td>
        <td className="strength-row-actions">
          <button
            className="btn btn-secondary"
            disabled={!canLift}
            title="Repeat this weight & rep count (excludes this attempt)"
            onClick={onRepeat}
          >
            ↻
          </button>
          <button
            className="btn btn-secondary"
            title={a.excluded ? 'Include this attempt again' : 'Exclude this attempt'}
            onClick={onToggleExclude}
          >
            {a.excluded ? 'include' : 'exclude'}
          </button>
          <a className="btn btn-secondary" href={`/api/strength/campaigns/${campaignId}/traces/${a.trace}`}>
            CSV
          </a>
        </td>
      </tr>
      {hasBreakdown && isOpen && a.motors_summary && (
        <tr className="strength-breakdown-row">
          <td colSpan={10}>
            <div className="strength-breakdown">
              {a.motors_summary.map((m) => (
                <span key={m.joint} className="strength-breakdown-chip">
                  <strong>{m.joint}</strong> (M{m.motor}): {fmtDeg(m.start_deg)} → {fmtDeg(m.hold_mean_deg)} ·{' '}
                  {fmtMa(m.hold_current_ma)} (peak {fmtMa(m.peak_current_ma)}) · {fmtTemp(m.start_temp_c, m.end_temp_c)}
                </span>
              ))}
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

function PlanEditor({
  plan,
  disabled,
  onChange,
}: {
  plan: StrengthPlan
  disabled: boolean
  onChange: (plan: Partial<StrengthPlan>) => void
}) {
  const num = (key: 'hold_s' | 'dwell_s' | 'speed_deg_s', label: string, unit: string, step = 1, fallback = 0) => (
    <label>
      {label}
      <NumInput
        value={plan[key] ?? fallback}
        step={step}
        disabled={disabled}
        onChange={(e) => onChange({ [key]: Number(e.target.value) } as Partial<StrengthPlan>)}
      />
      {unit}
    </label>
  )
  const setTest = (key: string, patch: Partial<StrengthTest>) =>
    onChange({ tests: plan.tests.map((t) => (t.key === key ? { ...t, ...patch } : t)) })

  return (
    <details className="panel strength-plan">
      <summary>
        Settings · currents {plan.currents_ma.join(' / ')} mA · hold {plan.hold_s} s · rest dwell {plan.dwell_s ?? 0.5}{' '}
        s · speed {plan.speed_deg_s} °/s
      </summary>
      <div className="strength-fields">
        <label>
          currents
          <input
            type="text"
            defaultValue={plan.currents_ma.join(', ')}
            disabled={disabled}
            onBlur={(e) => {
              const list = e.target.value
                .split(/[ ,;]+/)
                .map(Number)
                .filter((v) => Number.isFinite(v) && v >= 50)
              if (list.length) onChange({ currents_ma: list })
            }}
          />
          mA
        </label>
        {num('hold_s', 'max hold duration', 's', 0.5, 5)}
        {num('dwell_s', 'rest dwell between reps', 's', 0.5, 0.5)}
        {num('speed_deg_s', 'glide speed', '°/s', 5, 25)}
      </div>
      <table className="strength-tests">
        <thead>
          <tr>
            <th>test</th>
            <th>target joint(s)</th>
            <th>rest</th>
            <th>target</th>
            <th>parked posture</th>
          </tr>
        </thead>
        <tbody>
          {plan.tests.map((t) => {
            const isMulti = Boolean(t.motion)
            return (
              <tr key={t.key}>
                <td>{t.label}</td>
                <td>
                  {isMulti ? (
                    <span className="strength-dim">{Object.keys(t.motion ?? {}).length} joints (multi-joint grasp)</span>
                  ) : (
                    <input
                      type="text"
                      defaultValue={t.joint ?? ''}
                      disabled={disabled}
                      onBlur={(e) => e.target.value.trim() && setTest(t.key, { joint: e.target.value.trim() })}
                    />
                  )}
                </td>
                <td>
                  {isMulti ? (
                    <span className="strength-dim">open</span>
                  ) : (
                    <>
                      <NumInput
                        value={t.from_deg}
                        disabled={disabled}
                        onChange={(e) => setTest(t.key, { from_deg: Number(e.target.value) })}
                      />
                      °
                    </>
                  )}
                </td>
                <td>
                  {isMulti ? (
                    <span className="strength-dim">closed</span>
                  ) : (
                    <>
                      <NumInput
                        value={t.to_deg}
                        disabled={disabled}
                        onChange={(e) => setTest(t.key, { to_deg: Number(e.target.value) })}
                      />
                      °
                    </>
                  )}
                </td>
                <td className="strength-dim">
                  {Object.entries(t.posture)
                    .map(([j, v]) => `${j} ${v}°`)
                    .join(', ')}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </details>
  )
}

const jointWords = (joint: string | null) => (joint ? joint.replace('_', ' ').replace(/\b(mcp|pip|dip)\b/, (m) => m.toUpperCase()) : '')

/** Pinch per finger and current, calculated from the joint results and scaled to the measured check. */
function PinchCalc({ rows }: { rows: PinchCalcRow[] }) {
  const shown = rows.filter((r) => r.finger_n !== null || r.thumb_n !== null)
  if (shown.length === 0) return null
  const assumed = shown.some((r) => r.thumb_assumed)
  return (
    <section className="panel">
      <h2 className="strength-h2">Pinch, thumb to finger (calculated)</h2>
      <table className="strength-results">
        <thead>
          <tr>
            <th>finger</th>
            <th>finger side</th>
            <th>thumb side{assumed ? ' *' : ''}</th>
            <th>calculated pinch</th>
            <th>measured check (index)</th>
            <th>scaled to check</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => (
            <tr key={`${r.finger}:${r.current_ma}`}>
              <td>
                {FINGER_LABEL[r.finger] ?? r.finger} · {r.current_ma} mA
              </td>
              <td title={r.finger_limit ? `limited by ${jointWords(r.finger_limit)}` : ''}>
                {fmtN(r.finger_n)} <small className="strength-dim">{jointWords(r.finger_limit)}</small>
              </td>
              <td title={r.thumb_limit ? `limited by ${jointWords(r.thumb_limit)}` : ''}>
                {fmtN(r.thumb_n)}
                {r.thumb_assumed ? ' *' : ''} <small className="strength-dim">{jointWords(r.thumb_limit)}</small>
              </td>
              <td>{r.pinch_n !== null ? fmtN(r.pinch_n) : `needs ${r.missing.map(jointWords).join(', ')}`}</td>
              <td>
                {r.check_n !== null ? (
                  <>
                    {fmtN(r.check_n)} <small className="strength-dim">median of {r.check_count}</small>
                  </>
                ) : (
                  '—'
                )}
              </td>
              <td>
                <strong>{fmtN(r.scaled_n)}</strong>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="strength-dim">
        Each side is the tip force its two joint torques allow with the pads squarely opposed, the force straight into
        the pad at the fingertip; the calculated pinch is the weaker side. Where the force really acts and points
        changes that level a lot, so "scaled to check" takes the measured thumb-index reading and applies each
        finger's calculated force relative to the index.
        {assumed && ' * Thumb joints without a result are assumed as strong as the fingers\' average MCP and PIP.'}
      </p>
    </section>
  )
}

function Results({ view, onPick }: { view: StrengthView; onPick: (key: string) => void }) {
  const rows = Object.values(view.cards).filter((c) => c.attempts > 0 || c.state === 'done')
  if (rows.length === 0) return null
  return (
    <section className="panel">
      <h2 className="strength-h2">Summary of Tested Cards</h2>
      <table className="strength-results">
        <thead>
          <tr>
            <th>card</th>
            <th>max lifted</th>
            <th>failed at</th>
            <th>force (N)</th>
            <th>lever</th>
            <th>joint torque</th>
            <th>hold / peak mA</th>
            <th>temp</th>
            <th>status</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => {
            const hasTipDiff =
              c.tip_lever_mm != null &&
              c.lever_mm != null &&
              c.tip_lever_mm !== c.lever_mm &&
              c.weight_force_n != null &&
              c.force_n != null
            return (
              <tr key={c.key} className="strength-clickable-row" onClick={() => onPick(c.key)}>
                <td>{cardLabel(c, view.campaign.plan.tests)}</td>
                <td>
                  <strong>
                    {c.until_release
                      ? `${c.heat_limited ? '≥ ' : ''}${fmtG(c.reading_g)}`
                      : c.reading_unit
                      ? '—'
                      : c.no_weight
                        ? c.result
                          ? verdictWords(true)[c.result].toLowerCase()
                          : '—'
                        : fmtG(c.max_pass_g)}
                  </strong>
                </td>
                <td>{fmtG(c.min_fail_g)}</td>
                <td>
                  {c.force_n !== null ? (
                    hasTipDiff ? (
                      <span title={`Weight force ${fmtN(c.weight_force_n)} at ${c.lever_mm} mm → ${fmtN(c.force_n)} at ${c.tip_lever_mm} mm tip`}>
                        <strong>{fmtN(c.force_n)}</strong> <small className="strength-dim">(wt {fmtN(c.weight_force_n)})</small>
                      </span>
                    ) : (
                      <strong>{fmtN(c.force_n)}</strong>
                    )
                  ) : (
                    '—'
                  )}
                </td>
                <td>
                  {c.is_multi
                    ? '—'
                    : c.lever_mm
                      ? `${c.lever_mm}${c.tip_lever_mm ? ` / ${c.tip_lever_mm}` : ''} mm`
                      : '—'}
                </td>
                <td>
                  {c.is_multi
                    ? '—'
                    : c.torque_nm !== null
                      ? fmtNm(c.torque_nm)
                      : c.max_pass_g !== null
                        ? 'set lever'
                        : '—'}
                </td>
                <td>
                  {c.best_current_ma != null
                    ? `${c.best_current_ma.toFixed(0)}${c.best_peak_current_ma != null ? ` / ${c.best_peak_current_ma.toFixed(0)}` : ''} mA`
                    : '—'}
                </td>
                <td>{c.best_temp_c != null ? `${c.best_temp_c.toFixed(0)} °C` : '—'}</td>
                <td>
                  {(c.unjudged ?? 0) > 0
                    ? `${c.unjudged} ${c.reading_unit ? readingWords(Boolean(c.until_release)).missing : 'unjudged'}`
                    : c.state === 'done'
                      ? 'done ✓'
                      : c.state === 'skipped'
                        ? 'skipped'
                        : 'in progress'}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </section>
  )
}

function ManualTests({
  view,
  onSave,
}: {
  view: StrengthView
  onSave: (key: string, entry: { value: number | null; current_ma: number | null; note: string; at: string } | null) => void
}) {
  if (view.manual_tests.length === 0) return null
  return (
    <details className="panel strength-plan">
      <summary>Force gauge readings (optional manual N entries)</summary>
      <table className="strength-results">
        <thead>
          <tr>
            <th>test</th>
            <th>reading</th>
            <th>current</th>
            <th>note</th>
          </tr>
        </thead>
        <tbody>
          {view.manual_tests.map((t) => {
            const entry = view.campaign.manual[t.key] ?? null
            const save = (patch: Partial<{ value: number | null; current_ma: number | null; note: string }>) =>
              onSave(t.key, {
                value: entry?.value ?? null,
                current_ma: entry?.current_ma ?? null,
                note: entry?.note ?? '',
                ...patch,
                at: new Date().toISOString(),
              })
            return (
              <tr key={t.key}>
                <td>{t.label}</td>
                <td>
                  <NumInput
                    value={entry?.value ?? ''}
                    step={0.1}
                    onChange={(e) => save({ value: Number(e.target.value) })}
                  />{' '}
                  {t.unit}
                </td>
                <td>
                  <NumInput
                    value={entry?.current_ma ?? ''}
                    step={50}
                    onChange={(e) => save({ current_ma: Number(e.target.value) })}
                  />{' '}
                  mA
                </td>
                <td>
                  <input
                    type="text"
                    defaultValue={entry?.note ?? ''}
                    onBlur={(e) => e.target.value !== (entry?.note ?? '') && save({ note: e.target.value })}
                  />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </details>
  )
}

// The bend page's state: the campaigns on disk, the one being worked on with
// its runs, the card picked on the checklist, and how the bench is set up for
// the next run (pivot side, tube lengths, a lane's own weight). The
// picks and the setup stay in localStorage; campaigns and runs are the
// backend's.

import { create } from 'zustand'
import { api } from '../api/rest'
import {
  cellKey,
  counts,
  isStraight,
  STRAIGHT,
  type BendCampaign,
  type BendCampaignInfo,
  type BendCard,
  type BendPlan,
  type BendRun,
} from './bendTypes'

const KEY = 'orca-ui.bench.bend'

export type BendView = 'checklist' | 'results' | 'model' | 'files'

export interface BendCellPick {
  card: BendCard
  massKg: number
}

// How the bench is set for the next run; none of it enters the result.
export interface BendSetup {
  direction: 'left' | 'right'
  lengths: Record<string, number | null> // tube length per lane, mm
  masses: Record<string, number | null> // a lane's own weight, when not the plan's
  notes: string
  off: string[] // lanes left out of the next run; not kept across a reload
}

const EMPTY_SETUP: BendSetup = { direction: 'left', lengths: {}, masses: {}, notes: '', off: [] }

interface Stored {
  campaignId: string | null
  view: BendView
  setup: BendSetup
}

function load(): Stored {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    return {
      campaignId: typeof saved.campaignId === 'string' ? saved.campaignId : null,
      view: ['checklist', 'results', 'model', 'files'].includes(saved.view) ? saved.view : 'checklist',
      setup: { ...EMPTY_SETUP, ...(saved.setup ?? {}), off: [] },
    }
  } catch {
    return { campaignId: null, view: 'checklist', setup: EMPTY_SETUP }
  }
}

function keep(state: Stored) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ campaignId: state.campaignId, view: state.view, setup: { ...state.setup, off: [] } }))
  } catch {
    /* storage disabled: the picks just do not persist */
  }
}

interface BendState extends Stored {
  campaigns: BendCampaignInfo[]
  root: string
  defaultRoot: string
  campaign: BendCampaign | null
  runs: BendRun[]
  loaded: boolean
  pick: BendCellPick | null
  setView(view: BendView): void
  setPick(pick: BendCellPick | null): void
  patchSetup(p: Partial<BendSetup>): void
  refreshList(): Promise<void>
  open(id: string | null): Promise<void>
  refresh(): Promise<void>
  save(body: Parameters<typeof api.updateBendCampaign>[1]): Promise<void>
}

export const useBendStore = create<BendState>((set, get) => ({
  ...load(),
  campaigns: [],
  root: '',
  defaultRoot: '',
  campaign: null,
  runs: [],
  loaded: false,
  pick: null,
  setView: (view) => {
    set({ view })
    keep(get())
  },
  setPick: (pick) => set({ pick }),
  patchSetup: (p) => {
    set({ setup: { ...get().setup, ...p } })
    keep(get())
  },
  refreshList: async () => {
    const list = await api.bendCampaigns()
    set({ campaigns: list.campaigns, root: list.root, defaultRoot: list.default_root, loaded: true })
    const { campaignId } = get()
    const known = list.campaigns.some((c) => c.id === campaignId)
    if (!known) await get().open(list.campaigns[0]?.id ?? null)
    else if (get().campaign?.id !== campaignId) await get().open(campaignId)
  },
  open: async (id) => {
    if (id === null) {
      set({ campaignId: null, campaign: null, runs: [], pick: null })
      keep(get())
      return
    }
    const got = await api.bendCampaign(id)
    set({ campaignId: id, campaign: got.campaign, runs: got.runs, pick: get().campaign?.id === id ? get().pick : null })
    keep(get())
  },
  refresh: async () => {
    const { campaignId } = get()
    if (campaignId === null) return
    const got = await api.bendCampaign(campaignId)
    if (get().campaignId !== campaignId) return
    const tally = { runs: got.runs.length, counted: got.runs.filter(counts).length, last_run: got.runs.at(-1)?.started ?? null }
    set({
      campaign: got.campaign,
      runs: got.runs,
      campaigns: get().campaigns.map((c) => (c.id === campaignId ? { ...c, ...tally } : c)),
    })
  },
  save: async (body) => {
    const { campaignId } = get()
    if (campaignId === null) return
    const campaign = await api.updateBendCampaign(campaignId, body)
    set({ campaign, campaigns: get().campaigns.map((c) => (c.id === campaign.id ? { ...c, ...campaign } : c)) })
  },
}))

// ----- the checklist, worked out from the plan and the runs ------------------------------

export interface BendCell {
  key: string
  card: BendCard
  massKg: number
  needed: number
  done: number // runs that count
  runs: BendRun[] // every run of this card and weight, oldest first
  missing: string[] // lanes with a motor that no counted run has a result for
  skipped: boolean
}

export function cardsOf(plan: BendPlan): BendCard[] {
  return plan.angles_deg.flatMap((angle_deg) => plan.radii_mm.map((radius_mm) => ({ radius_mm, angle_deg })))
}

export function cellsOf(campaign: BendCampaign, runs: BendRun[]): BendCell[] {
  const { plan } = campaign
  const cell = (card: BendCard, massKg: number): BendCell => {
    const key = cellKey(card, massKg)
    const mine = runs.filter((r) => cellKey(r.card, r.mass_kg) === key)
    const counted = mine.filter(counts)
    return {
      key,
      card,
      massKg,
      needed: isStraight(card) ? plan.baselines : plan.repeats,
      done: counted.length,
      runs: mine,
      missing: campaign.lanes
        .filter((l) => l.motor_id !== null && !counted.some((r) => r.lanes.some((x) => x.lane === l.key && x.state === 'ok')))
        .map((l) => l.key),
      skipped: campaign.skipped.includes(key),
    }
  }
  return [
    ...plan.masses_kg.map((m) => cell(STRAIGHT, m)),
    ...cardsOf(plan).flatMap((card) => plan.masses_kg.map((m) => cell(card, m))),
  ]
}

export const cellComplete = (c: BendCell) => c.skipped || (c.done >= c.needed && c.missing.length === 0)

// What to run next: a straight run per weight first, then every card (by angle,
// then radius — the far deck moves least), then the straight runs that close.
export function nextCell(cells: BendCell[]): BendCell | null {
  const straight = cells.filter((c) => isStraight(c.card) && !c.skipped)
  const cards = cells.filter((c) => !isStraight(c.card))
  return (
    straight.find((c) => c.done === 0) ??
    cards.find((c) => !cellComplete(c)) ??
    straight.find((c) => c.done < c.needed) ??
    null
  )
}

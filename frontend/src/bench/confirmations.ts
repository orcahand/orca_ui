// Setup stages the operator marks done by hand, per hand: a hand tensioned
// before it came to the bench has no tensioning on record, and should not
// have to go through it again. Kept in this browser (the bench opens in its
// own kept window), keyed by the hand's id.

import { create } from 'zustand'

export type ConfirmableStage = 'slack' | 'tension' | 'range'

type Confirmed = Partial<Record<ConfirmableStage, string>>

const KEY = 'orca-bench.confirmed'

function read(): Record<string, Confirmed> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

function write(all: Record<string, Confirmed>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(all))
  } catch {
    /* storage disabled: the mark lasts until the page is reloaded */
  }
}

interface ConfirmState {
  byHand: Record<string, Confirmed>
  confirm(handId: string, stage: ConfirmableStage): void
  undo(handId: string, stage: ConfirmableStage): void
}

export const useConfirmations = create<ConfirmState>((set, get) => ({
  byHand: read(),
  confirm: (handId, stage) => {
    const byHand = { ...get().byHand, [handId]: { ...get().byHand[handId], [stage]: new Date().toISOString() } }
    write(byHand)
    set({ byHand })
  },
  undo: (handId, stage) => {
    const mine = { ...get().byHand[handId] }
    delete mine[stage]
    const byHand = { ...get().byHand, [handId]: mine }
    write(byHand)
    set({ byHand })
  },
}))

const NONE: Confirmed = {}

export function useHandConfirmed(handId: string | null | undefined): Confirmed {
  return useConfirmations((s) => (handId ? (s.byHand[handId] ?? NONE) : NONE))
}

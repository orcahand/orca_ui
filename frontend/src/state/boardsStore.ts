// The boards on USB (GET /api/boards, a probe of the serial ports), shared by every part of the
// page that shows them (the header's board picker, Rig & hands' hand list and debug drawer, the
// hand board step): one probe at a time, whoever asks, and its answer for all of them.

import { create } from 'zustand'
import { api } from '../api/rest'
import type { BoardsInfo } from '../api/types'

interface BoardsState {
  info: BoardsInfo | null
  set: (info: BoardsInfo | null) => void
}

export const useBoardsStore = create<BoardsState>((set) => ({
  info: null,
  set: (info) => set({ info }),
}))

let pending: Promise<BoardsInfo> | null = null

/** Probe the boards, or join the probe already under way; the store gets the answer. */
export function loadBoards(): Promise<BoardsInfo> {
  pending ??= api
    .boards()
    .then((info) => {
      useBoardsStore.getState().set(info)
      return info
    })
    .finally(() => {
      pending = null
    })
  return pending
}

/** The boards as last probed, and a setter for an answer that carries them (a board picked). */
export function useBoards(): [BoardsInfo | null, (info: BoardsInfo | null) => void] {
  return [useBoardsStore((s) => s.info), useBoardsStore((s) => s.set)]
}

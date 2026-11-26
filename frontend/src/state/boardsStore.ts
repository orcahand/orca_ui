// The boards on USB (GET /api/boards, a probe of the serial ports), shared by every part of the
// page that shows them (the header's board picker, Rig & hands' hand list and debug drawer, the
// hand board step): one probe at a time, whoever asks, and its answer for all of them. A probe
// asked for while one is under way runs once more after it (poll.ts sharedRead), so a Scan or a
// refresh never answers with a list read before it was asked, and a board picked meanwhile is
// not overwritten by the probe that was already under way.

import { create } from 'zustand'
import { api } from '../api/rest'
import type { BoardsInfo } from '../api/types'
import { sharedRead } from '../components/visual/poll'

interface BoardsState {
  info: BoardsInfo | null
  set: (info: BoardsInfo | null) => void
}

const probe = sharedRead<BoardsInfo>(
  () => api.boards(),
  (info) => useBoardsStore.setState({ info }),
)

export const useBoardsStore = create<BoardsState>((set) => ({
  info: null,
  set: (info) => {
    probe.overtake()
    set({ info })
  },
}))

/** Probe the boards (once more after the probe under way, if one is); the store gets the answer. */
export function loadBoards(): Promise<BoardsInfo> {
  return probe.load()
}

/** The boards as last probed, and a setter for an answer that carries them (a board picked). */
export function useBoards(): [BoardsInfo | null, (info: BoardsInfo | null) => void] {
  return [useBoardsStore((s) => s.info), useBoardsStore((s) => s.set)]
}

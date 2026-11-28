// The Rig & hands page's reads of the backend, each polled only while the page wants it, one
// request at a time (poll.ts), with how many in a row went unanswered.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { visualApi, type HandChain, type RigChain, type RigStatus, type Turntable } from "./api";
import { lostChain, rememberChain, type ChainSeen } from "./rigHandsModel";
import { oneAtATime } from "./poll";

const STATUS_MS = 60_000; // the due date passes while the page is open
const CHAIN_MS = 2000;

/** A poll's health: the requests in a row that failed, and when the last one answered (ms). */
export interface PollHealth {
  misses: number;
  lastOk: number | null;
}

/** `fetch` every `ms` while `on`, never two at once; `onValue` gets each answer while `on`. */
export function usePoll<T>(
  fetch: () => Promise<T>,
  { onValue, onError, ms, on }: { onValue: (v: T) => void; onError?: (e: Error) => void; ms: number; on: boolean },
): { refresh: () => void; health: PollHealth } {
  const fetchRef = useRef(fetch);
  fetchRef.current = fetch;
  const valueRef = useRef(onValue);
  valueRef.current = onValue;
  const errorRef = useRef(onError);
  errorRef.current = onError;
  const onRef = useRef(on);
  onRef.current = on;
  const [health, setHealth] = useState<PollHealth>({ misses: 0, lastOk: null });
  const poller = useMemo(
    () =>
      oneAtATime(
        () => fetchRef.current(),
        (v: T) => {
          setHealth({ misses: 0, lastOk: Date.now() });
          if (onRef.current) valueRef.current(v); // an answer from after the page stopped wanting it is dropped
        },
        (e) => {
          setHealth((h) => ({ ...h, misses: h.misses + 1 }));
          errorRef.current?.(e as Error);
        },
      ),
    [],
  );
  useEffect(() => {
    if (!on) return;
    poller.refresh();
    const id = window.setInterval(poller.tick, ms);
    return () => window.clearInterval(id);
  }, [on, ms, poller]);
  return { refresh: poller.refresh, health };
}

/** The rig's status (GET /rig-check) and its quick check (POST /rig-check). */
export function useRigStatus() {
  const [status, setStatus] = useState<RigStatus | null>(null);
  const [unread, setUnread] = useState<string | null>(null); // the status could not be read
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const { refresh } = usePoll(visualApi.rigStatus, {
    onValue: (s) => {
      setStatus(s);
      setUnread(null);
    },
    onError: (e) => setUnread(e.message),
    ms: STATUS_MS,
    on: true,
  });
  const check = useCallback(() => {
    setChecking(true);
    setCheckError(null);
    visualApi
      .rigCheck()
      .then((s) => {
        setStatus(s);
        setUnread(null);
      })
      .catch((e: Error) => setCheckError(e.message))
      .finally(() => setChecking(false));
  }, []);
  return { status, unread, refresh, check, checking, checkError };
}

export interface RigChainRead {
  chain: RigChain | null;
  available: boolean | null; // false while this console has none, null until known
  refresh: () => void;
  health: PollHealth;
}

/** The rig's one button. */
export function useRigChain(on: boolean): RigChainRead {
  const [chain, setChain] = useState<RigChain | null>(null);
  const [available, setAvailable] = useState<boolean | null>(null);
  const running = !!chain && chain.state !== "idle" && !chain.ended;
  const { refresh, health } = usePoll(visualApi.rigChain, {
    onValue: (c) => {
      setChain(c);
      setAvailable(c !== null);
    },
    ms: running ? CHAIN_MS : 5 * CHAIN_MS,
    on: on && available !== false,
  });
  return { chain, available, refresh, health };
}

/** The plate's state every `ms` while `on` (its angle is read back with the torque off too). */
export function useTurntable(on: boolean, ms = 1000): [Turntable | null, (t: Turntable) => void] {
  const [tt, setTt] = useState<Turntable | null>(null);
  usePoll(visualApi.turntable, { onValue: setTt, ms, on });
  // A reading from before is no reading: the plate may have moved meanwhile.
  useEffect(() => () => setTt(null), [on, ms]);
  return [tt, setTt];
}

/** A one button lost to a restart of the console (rigHandsModel.lostChain), remembered in this
 * browser under `key` from when it was seen running; `close` forgets it. */
export function useLostChain(
  key: string,
  chain: Pick<HandChain, "state" | "started" | "hand"> | null,
): [ChainSeen | null, () => void] {
  const [seen, setSeen] = useState<ChainSeen | null>(() => stored<ChainSeen | null>(key, null));
  useEffect(() => {
    setSeen((prev) => {
      const next = rememberChain(prev, chain);
      if (next?.started === prev?.started) return prev;
      store(key, next);
      return next;
    });
  }, [key, chain]);
  const close = useCallback(() => {
    store(key, null);
    setSeen(null);
  }, [key]);
  return [lostChain(seen, chain), close];
}

/** A value kept in this browser (localStorage), falling back when storage is off. */
export function stored<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}

export function store(key: string, value: unknown) {
  try {
    if (value === null || value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode */
  }
}

export const PREP_KEY = "orca-ui.rig-hands.prep"; // the assembler's ticks on the hand's list (rigHandsModel.Prep), until a start

/** The hand's list starts again: after a start, or once the tower went on the plate. */
export function clearPrep() {
  store(PREP_KEY, null);
}

export const TOWER_PREP_KEY = "orca-ui.rig-hands.tower-prep"; // the assembler's ticks on the tower's list (rigHandsModel.TowerPrepId)

/** The tower's list starts again: once the tower came off, or a hand went on the plate. */
export function clearTowerPrep() {
  store(TOWER_PREP_KEY, null);
}

/** Park for a swap: the plate connected (torque off) if it isn't, turned to the swap angle, let go. */
export async function parkPlate(tt: Turntable | null, setTt: (t: Turntable) => void) {
  if (!tt?.connected) setTt(await visualApi.connect(false));
  await visualApi.park(tt?.estop_count);
  setTt(await visualApi.torqueOff());
}

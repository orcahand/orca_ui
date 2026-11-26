// The Rig & hands page's reads of the backend, each polled only while the page wants it.

import { useCallback, useEffect, useState } from "react";
import { visualApi, type RigChain, type RigStatus, type Turntable } from "./api";

const STATUS_MS = 60_000; // the due date passes while the page is open
const CHAIN_MS = 2000;

/** The rig's status (GET /rig-check) and its quick check (POST /rig-check). */
export function useRigStatus() {
  const [status, setStatus] = useState<RigStatus | null>(null);
  const [unread, setUnread] = useState<string | null>(null); // the status could not be read
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const refresh = useCallback(() => {
    visualApi.rigStatus().then(
      (s) => {
        setStatus(s);
        setUnread(null);
      },
      (e: Error) => setUnread(e.message),
    );
  }, []);
  useEffect(() => {
    refresh();
    const id = window.setInterval(refresh, STATUS_MS);
    return () => window.clearInterval(id);
  }, [refresh]);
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

/** The rig's one button. `available`: false while this console has none, null until known. */
export function useRigChain(on: boolean): { chain: RigChain | null; available: boolean | null; refresh: () => void } {
  const [chain, setChain] = useState<RigChain | null>(null);
  const [available, setAvailable] = useState<boolean | null>(null);
  const refresh = useCallback(() => {
    visualApi.rigChain().then(
      (c) => {
        setChain(c);
        setAvailable(c !== null);
      },
      () => undefined,
    );
  }, []);
  const running = !!chain && chain.state !== "idle" && !chain.ended;
  useEffect(() => {
    if (!on || available === false) return;
    refresh();
    const id = window.setInterval(refresh, running ? CHAIN_MS : 5 * CHAIN_MS);
    return () => window.clearInterval(id);
  }, [on, running, available, refresh]);
  return { chain, available, refresh };
}

/** The plate's state every `ms` while `on` (its angle is read back with the torque off too). */
export function useTurntable(on: boolean, ms = 1000): [Turntable | null, (t: Turntable) => void] {
  const [tt, setTt] = useState<Turntable | null>(null);
  useEffect(() => {
    if (!on) return;
    let alive = true;
    const read = () => visualApi.turntable().then((t) => alive && setTt(t), () => undefined);
    read();
    const id = window.setInterval(read, ms);
    return () => {
      alive = false;
      window.clearInterval(id);
      setTt(null); // a reading from before is no reading: the plate may have moved meanwhile
    };
  }, [on, ms]);
  return [tt, setTt];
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

export const PREP_KEY = "orca-ui.rig-hands.prep"; // the assembler's ticks on the hand's list, until a start

/** The hand's list starts again: after a start, or once the tower went on the plate. */
export function clearPrep() {
  store(PREP_KEY, null);
}

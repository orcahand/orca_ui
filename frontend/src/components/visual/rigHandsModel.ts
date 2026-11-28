// What the Rig & hands page shows, worked out from the backend's state: no React, no fetching, so
// scripts/rig-hands.test.mjs runs it under plain node. The rig: calibrated, due, its last quick check
// and the save gate of a new calibration. The hand: the prepare list, the one button's progress by
// step with the time left, and the verdict at its end.

import type { BoardEntry, OperationSnapshot } from "../../api/types";
import { GOOD_PX as FIT_GOOD_PX, MAX_PX as FIT_MAX_PX, PRECISION_DEG, PRECISION_MM } from "./solve.ts";
import type {
  ChainStep,
  CamerasState,
  ChainSummary,
  CheckJoint,
  ErrorStats,
  HandChain,
  HandRun,
  HeldOutAccuracy,
  RigChain,
  RigChainSummary,
  RigCheck,
  RigGate,
  RigStatus,
  RunDrift,
} from "./api";

export type Tone = "ok" | "warn" | "err" | "run" | "idle";
export type Screen = "rig" | "hand";

// The save gate (solve.ts): green under 1.0 px, amber 1.0 to 1.6 px, blocked over 1.6 px or when a
// camera's precision is worse than ±0.5 mm or ±0.2°.
export { GOOD_PX as FIT_GOOD_PX, MAX_PX as FIT_MAX_PX, PRECISION_DEG, PRECISION_MM } from "./solve.ts";

export interface Gate {
  tone: "ok" | "warn" | "err" | "idle";
  word: string;
  why: string | null; // what blocks saving
}

/** A camera's precision within the gate's limits (unknown is not). */
export function precisionOk(p: { mm: number | null; deg: number | null }): boolean {
  return p.mm !== null && p.deg !== null && p.mm <= PRECISION_MM && p.deg <= PRECISION_DEG;
}

/** A precision where it is compared to its limit: mm to 2 decimals, degrees to 3, so ±0.54 mm
 * never reads as the limit's ±0.5. */
export const mmText = (v: number | null): string => (v === null ? "unknown" : `±${v.toFixed(2)} mm`);
export const degText = (v: number | null): string => (v === null ? "–" : `±${v.toFixed(3)}°`);

/** The gate as the backend judged it (its blocks), else from the numbers. */
export function gateOf(g: RigGate | null | undefined): Gate {
  if (g?.blocks?.length) return { tone: "err", word: "blocked", why: g.blocks.join("; ") };
  if (g?.verdict === "warn") return { tone: "warn", word: "usable", why: null };
  if (g?.verdict === "ok") return { tone: "ok", word: "good", why: null };
  const worse = Object.entries(g?.precision ?? {})
    .filter(([, p]) => !precisionOk(p))
    .map(([c, p]) =>
      p.mm === null || p.deg === null
        ? `camera ${c.toUpperCase()}'s precision is unknown`
        : `camera ${c.toUpperCase()} is only good to ${mmText(p.mm)} / ${degText(p.deg)}`,
    );
  if (worse.length) return { tone: "err", word: "blocked", why: `${worse.join(", ")} (limit ±${PRECISION_MM} mm / ±${PRECISION_DEG}°)` };
  const fit = g?.fit_px ?? null;
  if (fit === null) return { tone: "idle", word: "no fit yet", why: null };
  if (fit > FIT_MAX_PX) return { tone: "err", word: "blocked", why: `the fit, ${fit.toFixed(2)} px, is over ${FIT_MAX_PX} px` };
  if (fit >= FIT_GOOD_PX) return { tone: "warn", word: "usable", why: null };
  return { tone: "ok", word: "good", why: null };
}

const RIG_VERDICTS: Record<RigChainSummary["verdict"], { word: string; tone: Tone; mark: string }> = {
  saved: { word: "SAVED", tone: "ok", mark: "✓" },
  saved_with_warning: { word: "SAVED, WITH A WARNING", tone: "warn", mark: "!" },
  not_saved: { word: "NOT SAVED", tone: "err", mark: "✕" },
  failed: { word: "FAILED", tone: "err", mark: "✕" },
  stopped: { word: "STOPPED", tone: "idle", mark: "■" },
};

export function rigVerdictOf(s: Pick<RigChainSummary, "verdict">) {
  return RIG_VERDICTS[s.verdict] ?? RIG_VERDICTS.failed;
}

/** A rig calibration's verdict: its summary's, else its own state's (done is saved: the save step
 * passed, only the summary failed). */
export function rigVerdictName(chain: Pick<RigChain, "state" | "summary">): RigChainSummary["verdict"] {
  if (chain.summary?.verdict) return chain.summary.verdict;
  return chain.state === "done" ? "saved" : chain.state === "stopped" ? "stopped" : "failed";
}

/** The connected hand's one button summary as one of the five verdicts. */
export function verdictOf(s: ChainSummary): { word: string; tone: Tone; mark: string } {
  if (s.verdict === "pass" && s.missing.length) return { word: "SET ASIDE", tone: "warn", mark: "!" };
  if (s.verdict === "pass" && s.results?.accuracy?.verdict === "warn") return { word: "PASSED WITH A WARNING", tone: "warn", mark: "!" };
  if (s.verdict === "pass") return { word: "PASSED", tone: "ok", mark: "✓" };
  if (s.verdict === "not_written") return { word: "BOARD NOT WRITTEN", tone: "err", mark: "✕" };
  if (s.verdict === "stopped") return { word: "STOPPED", tone: "idle", mark: "■" };
  return { word: "FAILED", tone: "err", mark: "✕" };
}

/** The quick check's warnings count only while they are about the calibration in force. */
function checkWarns(status: RigStatus): boolean {
  const last = status.last_check;
  return !!last && !last.stale && last.warnings.length > 0;
}

/** Whether the rig wants doing before a hand: never calibrated, due, or a check that warned. */
export function rigNeedsWork(status: RigStatus): boolean {
  return !status.calibrated_at || status.due || checkWarns(status);
}

/** A one button still using the rig: running, or stopping (its steps not ended yet). */
export function chainBusy(c: { state: string } | null | undefined): boolean {
  return c?.state === "running" || c?.state === "stopping";
}

/** A one button this browser saw running: its start, and the hand. */
export interface ChainSeen {
  started: number;
  hand: string | null;
}

/** What to remember of a one button: the start of one seen running, until the backend says how it
 * ended; an idle chain without a start (the backend forgot it: it restarted) keeps what was seen. */
export function rememberChain(
  prev: ChainSeen | null,
  chain: Pick<HandChain, "state" | "started" | "hand"> | null,
): ChainSeen | null {
  if (!chain) return prev; // not read yet, or not answering
  if (chainBusy(chain) && chain.started) return { started: chain.started, hand: chain.hand ?? null };
  if (chain.started) return null; // the backend has it: ended (its verdict says how), or another one
  return prev;
}

/** A one button lost to a restart of the console: seen running, and now idle with no start. */
export function lostChain(
  prev: ChainSeen | null,
  chain: Pick<HandChain, "state" | "started"> | null,
): ChainSeen | null {
  return prev && chain?.state === "idle" && !chain.started ? prev : null;
}

/** A hand chain that ended and whose verdict this browser has not closed (`seen`: its started). */
export function verdictUnseen(hand: HandChain | null, seen: number | null): boolean {
  return !!hand?.ended && hand.state !== "idle" && hand.started !== seen;
}

/** The screen the page opens on: whatever runs (the one buttons, or a debug step's hand run), else
 * a hand verdict not yet seen, else the rig when it needs doing, else the hand. null until the
 * rig's status is known. */
export function opensOn({
  status,
  hand,
  rig,
  run,
  handSeen,
  lostHand = false,
  lostRig = false,
}: {
  status: RigStatus | null;
  hand: HandChain | null;
  rig: RigChain | null;
  run: HandRun | null;
  handSeen: number | null;
  lostHand?: boolean; // a hand chain lost to a restart of the console, not yet closed
  lostRig?: boolean; // the rig's
}): Screen | null {
  if (chainBusy(rig)) return "rig";
  if (chainBusy(hand) || run?.state === "running") return "hand";
  if (verdictUnseen(hand, handSeen) || lostHand) return "hand";
  if (lostRig) return "rig";
  if (!status) return null;
  return rigNeedsWork(status) ? "rig" : "hand";
}

export interface Station {
  tone: Tone;
  word: string;
  meta: string;
}

const day = (iso: string) =>
  new Date(iso).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });

const DAY_WORD: Record<number, string> = { [-1]: "yesterday", 0: "today", 1: "tomorrow" };

/** The date only, as plainly as it can be said: today, tomorrow, Mon 30 Nov. */
export function whenDay(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return "–";
  const days = Math.round((new Date(iso).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86_400_000);
  return DAY_WORD[days] ?? day(iso);
}

/** A date and time: today 17:16, yesterday 09:02, Mon 30 Nov 10:00. */
export function when(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return "–";
  return `${whenDay(iso, now)} ${new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

/** Polls in a row unanswered before the console counts as not answering. */
export const MISSES_DOWN = 2;

/** Whether the console answers: its live link is up and no poll has gone MISSES_DOWN unanswered. */
export function consoleAnswering(wsConnected: boolean, ...misses: number[]): boolean {
  return wsConnected && misses.every((m) => m < MISSES_DOWN);
}

/** What a station says while a run goes on and the console doesn't answer: no time left, only
 * when it last answered (`lastOk`: ms). */
function notAnswering(lastOk: number | null): Station {
  return { tone: "err", word: "Console not answering", meta: lastOk ? `last answer ${clock(lastOk / 1000)}` : "" };
}

/** The rig's tile in the station bar. */
export function rigStation(
  status: RigStatus | null,
  chain: RigChain | null,
  drift: RunDrift | null | undefined,
  now = new Date(),
  answer: { answering: boolean; lastOk: number | null } = { answering: true, lastOk: null },
  lost: ChainSeen | null = null,
): Station {
  if (chainBusy(chain) && !answer.answering) return notAnswering(answer.lastOk);
  if (lost) return { tone: "err", word: "Did not finish", meta: `the console restarted during the calibration started ${clock(lost.started)}` };
  if (chain?.state === "stopping") return { tone: "run", word: "Stopping", meta: chain.stopped ?? "" };
  if (chain?.state === "running") {
    const step = chain.steps?.find((s) => s.state === "running");
    const p = chain.progress;
    return {
      tone: "run",
      word: "Calibrating",
      meta: [step?.label ?? "starting", p?.of && p.stop ? `stop ${p.stop} of ${p.of}` : ""].filter(Boolean).join(" · "),
    };
  }
  if (!status) return { tone: "idle", word: "…", meta: "" };
  if (!status.calibrated_at) return { tone: "err", word: "Not calibrated", meta: "put the tower on the plate and calibrate" };
  const cal = `calibrated ${when(status.calibrated_at, now)}`;
  if (status.due) return { tone: "warn", word: "Due", meta: `${cal} · due since ${whenDay(status.due_at, now)}` };
  if (checkWarns(status)) return { tone: "warn", word: "Check warned", meta: status.last_check!.warnings.join("; ") };
  if (drift?.warning) return { tone: "warn", word: "Drifting", meta: drift.warning };
  const last = status.last_check && !status.last_check.stale ? ` · checked ${when(status.last_check.at, now)}` : "";
  return { tone: "ok", word: "Ready", meta: `${cal} · due ${whenDay(status.due_at, now)}${last}` };
}

// ---- the hand

const RUNNING_WORD: Record<string, string> = {
  calibrate: "Calibrating",
  measure: "Measuring",
  write: "Writing",
  check: "Checking",
};

/** The hand's tile in the station bar: the one button running, else a debug step's hand run, else
 * the verdict not yet seen (`verdict`), else not started. `now`: s. */
export function handStation({
  chain,
  run,
  op,
  verdict,
  now,
  answering = true,
  lastOk = null,
  lost = null,
}: {
  chain: HandChain | null;
  run: HandRun | null;
  op: Pick<OperationSnapshot, "kind" | "progress"> | null;
  verdict: ChainSummary | null;
  now: number;
  answering?: boolean;
  lastOk?: number | null; // ms
  lost?: ChainSeen | null; // a chain lost to a restart of the console
}): Station {
  const running = run?.state === "running" ? run : null;
  if ((chainBusy(chain) || running) && !answering) return notAnswering(lastOk);
  if (chain?.state === "stopping") return { tone: "run", word: "Stopping", meta: [`hand ${chain.hand}`, chain.stopped].filter(Boolean).join(" · ") };
  if (chain && chain.state !== "idle" && !chain.ended) {
    const p = chainProgress(chain, running, op, now);
    return {
      tone: "run",
      word: RUNNING_WORD[p.step?.name ?? ""] ?? "Starting",
      meta: [p.poses ? `pose ${p.poses.taken} of ${p.poses.total}` : p.step?.label, p.leftS !== null ? `about ${duration(p.leftS)} left` : ""]
        .filter(Boolean)
        .join(" · "),
    };
  }
  if (running) {
    const poses = posesOf(running);
    const eta = running.progress?.eta_s ?? null;
    return {
      tone: "run",
      word: running.kind === "check" ? "Checking" : "Measuring",
      meta: [
        running.hand ? `hand ${running.hand}` : "",
        poses ? `pose ${poses.taken} of ${poses.total}` : "",
        eta !== null ? `about ${duration(eta)} left` : "",
        "from the debug steps",
      ]
        .filter(Boolean)
        .join(" · "),
    };
  }
  if (lost) return { tone: "err", word: "Did not finish", meta: `the console restarted during hand ${lost.hand ?? "?"}’s run` };
  if (verdict && chain) {
    const v = verdictOf(verdict);
    return { tone: v.tone, word: v.word.toLowerCase().replace(/^./, (c) => c.toUpperCase()), meta: `hand ${chain.hand}` };
  }
  return { tone: "idle", word: "Not started", meta: "next: put the hand on the plate" };
}

export type PrepId = "parked" | "tower" | "mount" | "cables" | "connected";
export const PREP: PrepId[] = ["parked", "tower", "mount", "cables", "connected"];
export const MANUAL: PrepId[] = ["tower", "mount", "cables"];
/** Each step's name on the list, short. */
export const PREP_NAME: Record<PrepId, string> = {
  parked: "Park the plate",
  tower: "The tower is off",
  mount: "Mount the hand",
  cables: "Leave slack in the cables",
  connected: "Connect the hand",
};

/** The assembler's ticks on a prepare list (the hand's: PrepId; the tower's: TowerPrepId), and when
 * the first of them was made (ms). `held`: Park was reopened by hand, so the console does not tick
 * it again until it has seen the plate away from the swap angle (or Park is pressed). */
export interface Prep<I extends string = PrepId> {
  since: number | null;
  ticks: Partial<Record<I, boolean>>;
  held?: boolean;
}

export const NO_PREP: Prep<never> = { since: null, ticks: {} };

/** The list as this browser kept it (anything else, an older shape included, is no ticks). */
export function prepOf<I extends string = PrepId>(saved: unknown): Prep<I> {
  const p = saved as Partial<Prep<I>> | null;
  return p && typeof p === "object" && typeof p.since === "number" && p.ticks && typeof p.ticks === "object"
    ? { since: p.since, ticks: p.ticks, ...(p.held === true ? { held: true } : {}) }
    : NO_PREP;
}

/** The list with one more tick (the first one dates it). Ticking Park ends a hold on it. */
export function prepTick<I extends string>(p: Prep<I>, id: I, on: boolean, now = Date.now()): Prep<I> {
  const next: Prep<I> = { since: p.since ?? now, ticks: { ...p.ticks, [id]: on } };
  if (p.held && !(id === "parked" && on)) next.held = true;
  return next;
}

/** What each tick rests on: redoing one reopens the ticks that rest on it. The hand goes on the
 * parked plate with the tower off, and the cables are checked with the hand on. (The tower stays
 * off when the plate moves, so redoing Park keeps it.) */
export const PREP_AFTER: Record<PrepId, PrepId[]> = {
  parked: ["mount", "cables"],
  tower: ["mount", "cables"],
  mount: ["cables"],
  cables: [],
  connected: [],
};

/** The ticks one redo takes back: the step and what rests on it (`after`: the list's own map). */
export function redoes(id: PrepId): PrepId[];
export function redoes<I extends string>(id: I, after: Record<I, I[]>): I[];
export function redoes(id: string, after: Record<string, string[]> = PREP_AFTER): string[] {
  return [id, ...after[id]];
}

/** The list with a done step reopened: it and every tick resting on it untick. A reopened Park
 * is held, so the console's own Park rule doesn't tick it straight back while the plate still
 * reads parked. The list keeps its date. */
export function prepRedo(p: Prep, id: PrepId): Prep;
export function prepRedo<I extends string>(p: Prep<I>, id: I, after: Record<I, I[]>): Prep<I>;
export function prepRedo(p: Prep<string>, id: string, after: Record<string, string[]> = PREP_AFTER): Prep<string> {
  const ticks = { ...p.ticks };
  for (const r of redoes(id, after)) delete ticks[r];
  const next: Prep<string> = { since: p.since, ticks };
  if (id === "parked" || p.held) next.held = true;
  return next;
}

/** The plate as Park's rule reads it: parked (at the swap angle, torque off), away (clearly off
 * the swap angle: twice the tolerance, so the read-back's jitter at the edge never counts), or
 * neither (not connected, no angle, torqued, or in between). */
export type PlateAt = "parked" | "away" | "unknown";
export function plateAt(
  t: { connected?: boolean; torque?: boolean; angle?: number | null } | null | undefined,
  swap: number,
  tolerance = 2,
): PlateAt {
  if (!t?.connected || t.angle === null || t.angle === undefined) return "unknown";
  if (!t.torque && parkedAt(t.angle, swap, tolerance)) return "parked";
  return Math.abs(t.angle - swap) > 2 * tolerance ? "away" : "unknown";
}

/** Park's own rule: the plate read parked ticks it, unless the assembler reopened it and the
 * plate has not been seen away since. The tick never drops by itself (the plate turns while the
 * hand goes on and while the cables are checked): Redo takes it back. Returns `p` itself when
 * nothing changes. */
export function prepAuto<I extends string>(p: Prep<I>, plate: PlateAt, now = Date.now()): Prep<I> {
  if (p.held && plate === "away") {
    const next: Prep<I> = { since: p.since, ticks: p.ticks };
    return next;
  }
  if (!p.held && plate === "parked" && !p.ticks["parked" as I]) return prepTick(p, "parked" as I, true, now);
  return p;
}

/** The last time the tower went on the plate, as far as the backend says (ms): the rig
 * calibration's start, the calibration's date, the last quick check's. */
export function lastRigEvent(status: RigStatus | null, chain: RigChain | null): number | null {
  const at = [
    chain?.started ? chain.started * 1000 : NaN,
    status?.calibrated_at ? Date.parse(status.calibrated_at) : NaN,
    status?.last_check?.at ? Date.parse(status.last_check.at) : NaN,
  ].filter((t) => Number.isFinite(t));
  return at.length ? Math.max(...at) : null;
}

/** Ticks made before the tower last went on the plate (from this page or any other): the hand's
 * list starts again. The same for the tower's list and the hand (lastHandEvent). */
export function prepStale(p: Pick<Prep<string>, "since">, lastEvent: number | null): boolean {
  return p.since !== null && lastEvent !== null && lastEvent > p.since;
}

/** What is left to tick before Start (`order`: the list's own steps). */
export function prepLeft(done: Partial<Record<PrepId, boolean>>): PrepId[];
export function prepLeft<I extends string>(done: Partial<Record<I, boolean>>, order: readonly I[]): I[];
export function prepLeft(done: Partial<Record<string, boolean>>, order: readonly string[] = PREP): string[] {
  return order.filter((p) => !done[p]);
}

/** The tower's list before a rig check or calibration, shaped like the hand's: Park ticked by the
 * console, the other three by the assembler. All four gate Calibrate (it turns the plate anyway);
 * Check takes one photo where the plate is, so the three by hand gate it (the plate may be unread). The tower is seated
 * on the parked plate with side 0 toward camera A: then its seat matches the CAD's (mounting yaw 0,
 * side 0 facing camera A at the CAD's side0_stop, 180°, the park in rig v1). */
export type TowerPrepId = "parked" | "hand" | "seated" | "clear";
export const TOWER_PREP: TowerPrepId[] = ["parked", "hand", "seated", "clear"];
export const TOWER_MANUAL: TowerPrepId[] = ["hand", "seated", "clear"];
export const TOWER_PREP_NAME: Record<TowerPrepId, string> = {
  parked: "Park the plate",
  hand: "The hand is off",
  seated: "Seat the tower",
  clear: "Nothing in the way",
};
/** The tower is seated on the parked plate with the hand off; the plate's path is checked with the
 * tower on. */
export const TOWER_PREP_AFTER: Record<TowerPrepId, TowerPrepId[]> = {
  parked: ["seated", "clear"],
  hand: ["seated", "clear"],
  seated: ["clear"],
  clear: [],
};

/** What the gate under the tower's list says while something is left on it, null once all is ticked. */
export function towerGateHint(left: readonly TowerPrepId[]): string | null {
  const manual = left.filter((p) => TOWER_MANUAL.includes(p)).length;
  if (manual) return `Tick the ${manual} item${manual > 1 ? "s" : ""} above first.`;
  if (left.length) return "Park the plate (item 1) before you calibrate: it ticks itself once the plate is parked, torque off.";
  return null;
}

/** The gate of each button: Calibrate wants the whole list, Check the three ticks by hand. */
export function towerGate(left: readonly TowerPrepId[]): { calibrate: boolean; check: boolean } {
  return { calibrate: left.length === 0, check: !left.some((p) => TOWER_MANUAL.includes(p)) };
}

/** The last time a hand went on the plate, as far as the backend says (ms): the one button's or
 * the debug steps' hand run start. The tower's ticks from before are stale. */
export function lastHandEvent(chain: { started?: number } | null, run: { started?: number } | null): number | null {
  const at = [chain?.started, run?.started].filter((t): t is number => typeof t === "number" && Number.isFinite(t));
  return at.length ? Math.max(...at) * 1000 : null;
}

/** How the tower sat in a rig calibration, from its solve's warnings (checks.py `mounting_found`,
 * "Tower mounted at N°…"): N in [0, 360), the turn from the CAD's seat. The rotation solve's, else
 * the camera solve's (the first solve that said anything about the mounting); null when neither found one. */
export function towerSeatOf(chain: Pick<RigChain, "steps"> | null): number | null {
  for (const name of ["rotation_sweep", "camera_sweep"]) {
    const step = chain?.steps?.find((s) => s.name === name);
    const warnings = (step?.result as { warnings?: unknown } | null | undefined)?.warnings;
    const said = (Array.isArray(warnings) ? warnings : [])
      .map((w) => (w ?? {}) as { code?: unknown; message?: unknown })
      .filter((x) => typeof x.code === "string" && x.code.startsWith("mounting_"));
    if (!said.length) continue;
    // This solve said how the tower sat: off the connector's seats (mounting_unusual) is no seat.
    const found = said.find((x) => x.code === "mounting_found");
    const m = typeof found?.message === "string" ? /mounted at (-?\d+(?:\.\d+)?)°/.exec(found.message) : null;
    return m ? ((Math.round(Number(m[1])) % 360) + 360) % 360 : null;
  }
  return null;
}

/** The boards that may be the hand, one per board: never the turntable's, and a board's two CDC
 * ports one candidate. /api/boards can list one board twice: the port this console's session
 * holds (rebuilt from the session) and the board's other CDC (probed, free). They are grouped by
 * the board's MCU id, else by its hand serial; a port with neither stands alone. The candidate's
 * `device` is the port to pin: the pinned one if it is in the group, else the one the session
 * holds (its motor port), else a free one; /board/select widens from any port to its mate. */
export function handBoards(boards: BoardEntry[], rigDevices: string[], pinned: string | null = null): BoardEntry[] {
  const rig = new Set(rigDevices);
  const hands = boards.filter(
    (b) => b.kind === "oh_board" && b.role !== "rig" && !rig.has(b.device) && !b.ports.some((p) => rig.has(p)),
  );
  const groups = new Map<string, BoardEntry[]>();
  for (const b of hands) {
    const key = b.board_id ? `id:${b.board_id}` : b.serial ? `serial:${b.serial}` : `port:${b.device}`;
    groups.set(key, [...(groups.get(key) ?? []), b]);
  }
  return [...groups.values()].map((g) => {
    if (g.length === 1) return g[0];
    const main =
      g.find((b) => !!pinned && (b.device === pinned || b.ports.includes(pinned))) ??
      g.find((b) => b.held_by_console) ??
      g.find((b) => !b.busy) ??
      g[0];
    const held = g.some((b) => b.held_by_console);
    return {
      ...main,
      side: main.side ?? g.find((b) => b.side)?.side ?? null,
      hand_id: main.hand_id ?? g.find((b) => b.hand_id)?.hand_id ?? null,
      serial: main.serial ?? g.find((b) => b.serial)?.serial ?? null,
      model_name: main.model_name ?? g.find((b) => b.model_name)?.model_name ?? null,
      ports: [...new Set(g.flatMap((b) => b.ports))].sort(),
      held_by_console: held,
      busy: !held && g.every((b) => b.busy),
    };
  });
}

/** Whether the plate is parked for the swap: its angle read back at the swap angle. */
export function parkedAt(angle: number | null | undefined, swap: number, tolerance = 2): boolean {
  return angle !== null && angle !== undefined && Math.abs(angle - swap) <= tolerance;
}

/** What the page says where it shows the plate once an E-STOP latched it (GET /turntable's
 * `estopped`), or null: a run's moves stay refused until the operator starts or moves it. */
export const PLATE_ESTOP_NOTE = "E-STOP active — the next start or manual move clears it";
export function plateEstopNote(t: { estopped?: boolean } | null | undefined): string | null {
  return t?.estopped ? PLATE_ESTOP_NOTE : null;
}

/** Minutes each of the one button's steps takes, about (the run's own estimate replaces measure's):
 * the short protocol measured on ser-2161, 27 Nov, ~22 s a pose with 5 plate stops: 58 training + 26
 * held-out poses with the baseline and the fit ~35 min; the check's 12 poses ~8 min. */
export const CHAIN_MINUTES: Record<string, number> = { calibrate: 4, measure: 35, write: 1, check: 8 };
export const CHAIN_TOTAL_MIN = Object.values(CHAIN_MINUTES).reduce((a, b) => a + b, 0);
export const CHECK_POSES = 12; // hand_study.night_check.CHECK_POSES
/** The check step's line before it ran: its poses and minutes. */
export const CHECK_NOTE = `${CHECK_POSES} poses · about ${CHAIN_MINUTES.check} min`;
/** The held-out accept rule when a run's accuracy does not say it (hand_study.scoring). */
export const HELD_OUT_RULES = { min_poses: 20, warn_rms: 3.0, fail_rms: 3.5 };

const deg = (x: number | null | undefined) => (x === null || x === undefined ? "–" : `${x.toFixed(2)}°`);
const rmsMax = (e: ErrorStats | null | undefined) => (e ? `${e.rms.toFixed(1)} / ${e.max.toFixed(1)}°` : "–");

/** The held-out accuracy in one line: n poses and values, board's -> written RMS, the 95 % range,
 * median and worst, the joints that kept the board's range, those above their own warn level, and
 * the verdict. Never "undefined": a missing number is "–". */
export function heldOutLine(acc: HeldOutAccuracy): string {
  const r = acc.report;
  const kept = Object.keys(acc.kept ?? {});
  const c = r?.chosen;
  const head = c
    ? `Held-out accuracy (${c.poses ?? 0} of ${acc.planned ?? acc.n_all ?? "–"} poses, ${c.values ?? 0} values): RMS ${deg(r?.board?.rms)} with the board’s ranges → ${deg(c.rms)} with the ones written (95 % range ${deg(c.range95?.[0])}–${deg(c.range95?.[1])}), median ${deg(c.median)}, worst ${deg(c.max)}.`
    : `Accuracy on the held-out poses (${acc.n ?? 0} of ${acc.n_all ?? 0} solved well), RMS / max: ${rmsMax(acc.before?.all)} before → ${rmsMax(acc.after?.all)} after.`;
  const keep = kept.length ? ` The board’s range kept for ${kept.join(", ")} (the fit was clearly worse).` : "";
  const warned = Object.entries(acc.joint_warn ?? {});
  const joints = warned.length
    ? ` Above their own warn level: ${warned.map(([j, w]) => `${j} ${deg(w.rms)} (over ${deg(w.level)})`).join(", ")}.`
    : "";
  const verdict = acc.verdict === "fail" ? ` Not accepted: ${acc.why}.` : acc.verdict === "warn" ? ` Accepted with a warning: ${acc.why}.` : "";
  return head + keep + joints + verdict;
}

/** The accept rule of a measurement, said: from its accuracy's rules, else the defaults. */
export function acceptRule(acc: HeldOutAccuracy | null | undefined): string {
  const r = { ...HELD_OUT_RULES, ...(acc?.rules ?? {}) };
  return `A run is accepted on its held-out poses: it fails with fewer than ${r.min_poses} of them scored or a held-out RMS above ${r.fail_rms}°, and warns above ${r.warn_rms}°.`;
}

/** One joint of a check: its RMS (the latest look's), its state, the first look's RMS when it was
 * checked again, e.g. "3.40° ✕ (first 3.60°, re-checked)". */
export function checkJointText(d: CheckJoint | undefined, fallback: ErrorStats | null | undefined = null): string {
  if (!d) return rmsMax(fallback);
  const mark = d.state === "fail" ? " ✕" : d.state === "not measured" ? " (not measured)" : d.state === "no reference" ? " (no reference)" : "";
  return `${deg(d.rms)}${mark}${d.first ? ` (first ${deg(d.first.rms)}, re-checked)` : ""}`;
}

/** A check joint's limit, with how it is made: "3.00° (1.20° + 1.80°)". */
export function checkLimitText(d: CheckJoint | undefined): string {
  return d?.limit !== undefined ? `${deg(d.limit)}${d.reference !== null ? ` (${deg(d.reference)} + ${deg(d.margin)})` : ""}` : "–";
}

export interface Segment {
  name: string;
  label: string;
  state: ChainStep["state"];
  frac: number; // 0..1 of the step done
  minutes: number; // its share of the bar
}

export interface ChainProgress {
  segments: Segment[];
  step: ChainStep | null; // the one running
  leftS: number | null; // the whole chain's, about
  poses: { taken: number; total: number } | null; // the run of the step running
}

/** A hand run's blocks of poses (the measurement's, then the poses that check it). */
function poseBlocks(run: HandRun | null) {
  return run?.progress?.steps.filter((s) => s.poses) ?? [];
}

/** The poses of a hand run: every block's taken and total, summed. */
export function posesOf(run: HandRun | null): { taken: number; total: number } | null {
  const blocks = poseBlocks(run);
  const total = blocks.reduce((n, s) => n + (s.poses ?? 0), 0);
  return total ? { taken: blocks.reduce((n, s) => n + (s.taken ?? 0), 0), total } : null;
}

/** What a measurement takes, from its run's own blocks of poses ("1 + 58 poses, then 26 held out
 * to score them"); before its run has listed them, in words. */
export function measurePlan(run: HandRun | null): string {
  const blocks = poseBlocks(run).map((s) => s.poses ?? 0);
  const turn = "at each pose the plate turns through its stops.";
  if (!blocks.length || !posesOf(run)) return `The poses, then the held-out poses that score them; ${turn}`;
  const last = blocks.length > 1 ? blocks.pop() : null;
  return last ? `${blocks.join(" + ")} poses, then ${last} held out to score them; ${turn}` : `${blocks[0]} poses; ${turn}`;
}

/** The one button's progress by step, with the time left: a run step from its poses and the run's
 * own estimate, the calibration from its operation, the rest from their usual minutes. `now`: s. */
export function chainProgress(
  chain: HandChain,
  run: HandRun | null,
  op: Pick<OperationSnapshot, "kind" | "progress"> | null,
  now: number,
): ChainProgress {
  let leftS = 0;
  let poses: ChainProgress["poses"] = null;
  const running = chain.steps?.find((s) => s.state === "running") ?? null;
  const segments = (chain.steps ?? []).map((s): Segment => {
    const minutes = CHAIN_MINUTES[s.name] ?? 1;
    const nominal = minutes * 60;
    if (s.state === "done" || s.state === "skipped") return { name: s.name, label: s.label, state: s.state, frac: 1, minutes };
    if (s.state !== "running") {
      if (s.state === "todo") leftS += nominal;
      return { name: s.name, label: s.label, state: s.state, frac: 0, minutes };
    }
    const elapsed = s.started ? Math.max(0, now - s.started) : 0;
    let frac = Math.min(0.95, elapsed / nominal);
    let left = Math.max(0, nominal - elapsed);
    const kind = s.name === "check" ? "check" : "measure";
    if ((s.name === "measure" || s.name === "check") && run?.state === "running" && (run.kind ?? "measure") === kind) {
      poses = posesOf(run);
      if (poses) frac = poses.taken / poses.total;
      left = run.progress?.eta_s ?? nominal * (1 - frac);
    } else if (s.name === "calibrate" && op?.kind === "calibrate" && op.progress !== null) {
      frac = op.progress;
      left = nominal * (1 - frac);
    }
    leftS += left;
    return { name: s.name, label: s.label, state: s.state, frac: Math.max(0, Math.min(1, frac)), minutes };
  });
  return { segments, step: running, leftS: chain.state === "running" ? Math.round(leftS) : null, poses };
}

/** A hand run's state in one word: the console not answering, a solve worker dead, the fit rising,
 * else running fine. */
export function handRunState(
  run: Pick<HandRun, "dead_workers"> | null,
  driftTone: Drift["tone"] | null,
  answering: boolean,
): { tone: Tone; word: string } {
  if (!answering) return { tone: "err", word: "Console not answering" };
  if (run?.dead_workers?.length) return { tone: "err", word: "Poses not being solved" };
  if (driftTone === "warn") return { tone: "warn", word: "Check the cameras" };
  return { tone: "ok", word: "Running fine" };
}

/** What to say of a one button lost to a restart of the console. */
export function lostText(lost: ChainSeen, what: "hand" | "rig"): string {
  const run = what === "rig" ? "the rig calibration" : `hand ${lost.hand ?? "?"}’s run`;
  return `The console restarted during ${run} (started ${clock(lost.started)}). It did not finish. Start again.`;
}

/** "31 min", "45 s", "1 h 14 min". */
export function duration(s: number | null | undefined): string {
  if (s === null || s === undefined) return "–";
  if (s < 90) return `${Math.max(0, Math.round(s))} s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** A duration as a big number and its unit: [31, "min"], [45, "s"], ["1 h 14", "min"]. */
export function durationParts(s: number | null | undefined): [string, string] {
  if (s === null || s === undefined) return ["–", ""];
  if (s < 90) return [String(Math.max(0, Math.round(s))), "s"];
  const m = Math.round(s / 60);
  return m < 90 ? [String(m), "min"] : [`${Math.floor(m / 60)} h ${m % 60}`, "min"];
}

/** Seconds as m:ss, rounded first: 119.6 s is 2:00, never 1:60. */
export function mmss(s: number): string {
  const t = Math.max(0, Math.round(s));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}

/** A wall-clock time from epoch seconds: 19:07. */
export function clock(epochS: number): string {
  return new Date(epochS * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** The stop the plate is at (index into `stops`), within `tolerance` degrees; null between stops. */
export function stopAt(stops: number[], angle: number | null | undefined, tolerance = 1.5): number | null {
  if (angle === null || angle === undefined) return null;
  const i = stops.findIndex((s) => Math.abs(s - angle) <= tolerance);
  return i < 0 ? null : i;
}

const SWEEPS = new Set(["camera_sweep", "rotation_sweep"]);

/** The plate's dial while the rig calibrates: the stop the plate is at, from its angle (during
 * Light too); the stops done only during the two sweeps, which take a photo at each. */
export function rigDial(chain: RigChain, stops: number[]): { current: number | null; done: number } {
  const p = chain.progress;
  const step = chain.steps?.find((s) => s.state === "running")?.name ?? chain.step ?? null;
  const sweeping = !!step && SWEEPS.has(step) && !!p?.stop;
  return {
    current: stopAt(stops, p?.angle) ?? (sweeping ? p!.stop! - 1 : null),
    done: sweeping ? p!.stop! - 1 : 0,
  };
}

export interface Drift {
  tone: "ok" | "warn" | "idle";
  title: string;
  text: string;
}

/** The run's fit over time, warn only: the cameras or the hand moving shows as a rise. */
export function driftOf(d: RunDrift | null | undefined): Drift | null {
  if (!d) return null;
  if (d.baseline_px === null || d.current_px === null)
    return {
      tone: "idle",
      title: "Camera fit",
      text: `${d.poses} pose${d.poses === 1 ? "" : "s"} solved so far; the trend starts after ${d.window}.`,
    };
  const now = `${d.current_px.toFixed(2)} px now, ${d.baseline_px.toFixed(2)} px at the start`;
  if (d.warning) return { tone: "warn", title: "Camera fit rising", text: `${now}. ${d.warning}` };
  return { tone: "ok", title: "Camera fit steady", text: `${now}. A jump here means a camera or the hand moved.` };
}

/** The fit residuals as a line in a `w` × `h` box (y down), with the baseline's height; null
 * residuals (suspect poses) are left out. */
export function trendLine(
  fits: (number | null)[],
  baseline: number | null,
  w: number,
  h: number,
): { points: string; baseY: number | null; max: number } | null {
  const pts = fits.map((v, i) => [i, v] as const).filter((p): p is readonly [number, number] => p[1] !== null);
  if (pts.length < 2) return null;
  const max = Math.max(...pts.map((p) => p[1]), baseline ?? 0) * 1.25 || 1;
  const x = (i: number) => (fits.length > 1 ? (i / (fits.length - 1)) * w : 0);
  const y = (v: number) => h - (v / max) * h;
  return {
    points: pts.map(([i, v]) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" "),
    baseY: baseline === null ? null : y(baseline),
    max,
  };
}

/** A quick check's numbers in a few words: B against A (deg, mm), each camera's tiles reprojected (px). */
export function checkText(c: RigCheck): string {
  const [a, b] = c.pair ?? ["a", "b"];
  const px = [a, b].map((k) => `${k.toUpperCase()} ${c.reprojection_px[k]?.toFixed(1) ?? "–"}`).join(" · ");
  return `${b.toUpperCase()} vs ${a.toUpperCase()} ${c.rotation_deg.toFixed(2)}° · ${c.translation_mm.toFixed(1)} mm · tiles ${px} px`;
}

/** A hand run's fit residual: where it started, where it is now (warn only). */
export function driftText(d: RunDrift | null | undefined): string {
  if (!d) return "";
  if (d.baseline_px === null)
    return `fit ${d.current_px?.toFixed(1) ?? "–"} px over ${d.poses} poses (a baseline after ${d.window} good ones)`;
  return `fit ${d.baseline_px.toFixed(1)} px at the start, ${d.current_px?.toFixed(1) ?? "–"} px over the last ${d.window} poses`;
}

/** A camera's trouble as the backend holds it, in one plain line: lost (until found again), its
 * capture stale, else the last note about it; null when there is nothing to say. */
export function cameraLine(c: CamerasState["cameras"][number] | null | undefined): string | null {
  if (!c) return null;
  if (c.lost) return `Lost since ${c.lost.since}: ${c.lost.why}.`;
  if (c.stale) return `Its capture: ${c.stale}.`;
  return c.note ? `${c.note.replace(/^./, (x) => x.toUpperCase())}.` : null;
}

/** The camera exposure as the rig config gives it (in 100 µs, 300 = 30 ms), in ms. */
export function exposureMs(v: number): string {
  return `${Math.round(v / 10)} ms`;
}

/** Where Tab (or Shift+Tab, `back`) moves the focus in a dialog's cycle: the next one, round from
 * the last to the first; from outside the cycle (the dialog itself), its first or last. */
export function cycleFocus<T>(cycle: T[], at: T | null, back: boolean): T | null {
  if (!cycle.length) return null;
  const i = at === null ? -1 : cycle.indexOf(at);
  if (i < 0) return back ? cycle[cycle.length - 1] : cycle[0];
  return cycle[(i + (back ? cycle.length - 1 : 1)) % cycle.length];
}

/** A stored camera turn as one of 0, 90, 180 or 270 degrees; anything unreadable is the default 270. */
export function quarterTurn(turn: unknown): number {
  const t = typeof turn === "number" ? turn : typeof turn === "string" && turn.trim() ? Number(turn) : NaN;
  if (!Number.isFinite(t)) return 270;
  return (((Math.round(t / 90) * 90) % 360) + 360) % 360;
}

/** A frame's width and height once turned: a quarter turn either way swaps them. */
export function turnedSize([width, height]: [number, number], turn: number): [number, number] {
  const side = quarterTurn(turn) % 180 === 90;
  return side ? [height, width] : [width, height];
}

/** A live camera tile's shape (width / height): the turned frame's own, so the whole frame fills it
 * and nothing is cut. Before the first frame it takes the stream's 1280×720; the tile's height cap
 * (rigHands.css) can only letterbox it, never crop it. */
export function cameraTileAspect(size: [number, number] | null | undefined, turn: number): number {
  const ok = size && size[0] > 0 && size[1] > 0;
  const [w, h] = turnedSize(ok ? size : [1280, 720], turn);
  return w / h;
}

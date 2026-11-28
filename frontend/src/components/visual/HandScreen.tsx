// The hand on the Rig & hands page: prepare (five items, two of them ticked by the console, the
// three the assembler ticks gate Start), the one button running (both cameras, progress by step with
// the time left, pose n of N, the plate, the run's fit over time, one good/bad state) and the
// verdict at its end, with the one next action and the details behind it.

import { useEffect, useState } from "react";
import { api } from "../../api/rest";
import type { BoardEntry, OperationSnapshot } from "../../api/types";
import { useAppStore } from "../../state/appStore";
import { loadBoards, useBoards } from "../../state/boardsStore";
import { isOperationActive } from "../../state/operationStore";
import { visualApi, type ChainSummary, type ErrorStats, type HandChain, type HandRun, type RigInfo, type Turntable } from "./api";
import type { StepId } from "./instructions";
import { LiveCameras } from "./LiveCameras";
import { useRigMissing } from "./missing";
import { clearPrep, PREP_KEY, store, stored } from "./rigHandsData";
import {
  CHAIN_TOTAL_MIN,
  chainProgress,
  checkJointText,
  checkLimitText,
  clock,
  driftOf,
  duration,
  durationParts,
  handBoards,
  handRunState,
  heldOutLine,
  MANUAL,
  measurePlan,
  mmss,
  NO_PREP,
  plateAt,
  prepAuto,
  prepLeft,
  prepOf,
  prepRedo,
  prepStale,
  prepTick,
  redoes,
  stopAt,
  trendLine,
  verdictOf,
  PREP_NAME,
  type Prep,
  type PrepId,
} from "./rigHandsModel";
import { Check, itemOf, Note, NotAnswering, Pill } from "./rigHandsUi";
import { StopDial } from "./StopDial";


/** A chain step's own page in the debug drawer. */
export const STEP_PAGE: Record<string, StepId> = {
  calibrate: "hand-calibrate",
  measure: "hand-measure",
  write: "hand-write",
  check: "hand-verify",
};

const RUNNING_TITLE: Record<string, string> = {
  calibrate: "Calibrating the motors",
  measure: "Measuring the joint ranges",
  write: "Writing to the hand’s board",
  check: "Checking with the cameras",
};

const short = (d: string) => d.split("/").pop() || d;
const side = (b: BoardEntry) => (b.side === "left" ? "Left hand" : b.side === "right" ? "Right hand" : "Hand");

/** The plate from above: the thumb and index side toward camera A, the little finger away. */
function PlateFigure() {
  return (
    <div className="rh-plate-fig">
      <svg viewBox="-75 -80 150 155" role="img" aria-label="Plate from above: the thumb and index side faces camera A">
        <defs>
          <marker id="rh-arr" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
            <path d="M0 0 L10 5 L0 10z" className="rh-fig-accent-fill" />
          </marker>
        </defs>
        <rect x="-16" y="-78" width="32" height="14" className="rh-fig-ink" />
        <text x="0" y="-67.5" textAnchor="middle" className="rh-fig-label-inv">
          CAM A
        </text>
        <circle cy="8" r="58" className="rh-fig-plate" />
        <path d="M0 -34 L0 -56" className="rh-fig-accent-line" markerEnd="url(#rh-arr)" />
        <rect x="-11" y="-30" width="22" height="70" rx="10" className="rh-fig-palm" />
        <circle cx="0" cy="-19" r="4" className="rh-fig-accent-fill" />
        <circle cx="0" cy="-4" r="4" className="rh-fig-finger" />
        <circle cx="0" cy="11" r="4" className="rh-fig-finger" />
        <circle cx="0" cy="26" r="4" className="rh-fig-finger" />
        <path d="M-11 -18 q-18 -6 -16 -20" className="rh-fig-thumb" />
        <text x="16" y="-16" className="rh-fig-text">
          index
        </text>
        <text x="-50" y="-34" className="rh-fig-text">
          thumb
        </text>
        <text x="16" y="30" className="rh-fig-text dim">
          little
        </text>
      </svg>
      <div className="rh-fig-text-block">
        <b>Seen from above.</b> Camera A is the low camera. The thumb and index finger point toward it, the little finger
        away. The palm can’t face camera A. If the thumb points away, lift the hand off and turn it round.
      </div>
    </div>
  );
}

export function HandPrepare({
  rig,
  tt,
  setTt,
  blocked,
  rigNote,
  onStarted,
  onStartError,
  onDebug,
  onRig,
  rigEvent,
}: {
  rig: RigInfo | null;
  tt: Turntable | null;
  setTt: (t: Turntable) => void;
  blocked: string | null; // why nothing may start now (a run, an operation, the rig's own calibration)
  rigNote: string | null; // the rig wants doing first (said, not enforced)
  onStarted: () => void;
  onStartError: (message: string) => void; // also shown once the page has turned to a chain that holds the rig
  onDebug: (step: StepId) => void;
  onRig: () => void;
  rigEvent: number | null; // the last time the tower went on the plate (ms): ticks from before are stale
}) {
  const status = useAppStore((s) => s.status);
  const hand = useAppStore((s) => s.handInfo?.hand ?? null);
  const handSide = useAppStore((s) => s.handInfo?.side ?? null);
  const missing = useRigMissing((s) => s.missing);
  const [prep, setPrep] = useState<Prep>(() => prepOf(stored<unknown>(PREP_KEY, null)));
  const ticks = prep.ticks;
  const [boards, setBoards] = useBoards();
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const update = (f: (p: Prep) => Prep) =>
    setPrep((p) => {
      const next = f(p);
      if (next !== p) store(PREP_KEY, next);
      return next;
    });
  const tick = (id: PrepId, on = true) => update((p) => prepTick(p, id, on));
  // A done step reopened: it and the ticks resting on it (rigHandsModel.PREP_AFTER).
  const redo = (id: PrepId) => update((p) => prepRedo(p, id));
  // The tower went on the plate since the first tick (a rig check or calibration, here or from
  // anywhere else): the list starts again.
  useEffect(() => {
    if (prepStale(prep, rigEvent)) {
      clearPrep();
      setPrep(NO_PREP);
    }
  }, [prep, rigEvent]);

  const swap = rig?.swap_angle ?? 180;
  // Park's own rule (rigHandsModel.prepAuto): the plate read at the swap angle with the torque off
  // ticks it; a Park reopened by hand waits until the plate has been seen away first.
  const plate = plateAt(tt, swap);
  useEffect(() => {
    update((p) => prepAuto(p, plate));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plate, ticks.parked, prep.held]);
  const plateOff =
    tt?.connected && tt.angle !== null && tt.angle !== undefined && plate !== "parked" ? tt.angle : null;
  const redoLink = (id: PrepId) => (
    <button
      className="rh-link"
      onClick={() => redo(id)}
      disabled={!!busy}
      title={
        redoes(id).length > 1
          ? `Untick this and what rests on it: ${redoes(id).slice(1).map((r) => PREP_NAME[r]).join(", ")}`
          : "Untick this step"
      }
    >
      Redo
    </button>
  );

  // The boards are probed when the hand settles (connected or gone), not on every step between.
  const settled = status?.state === "connected" || status?.state === "disconnected" ? status.state : null;
  useEffect(() => {
    if (settled) loadBoards().catch(() => undefined);
  }, [settled]);
  const pinned = status?.board_pinned ?? boards?.selected ?? null;
  // One per board (its two CDC ports are one candidate), never the turntable's.
  const candidates = boards?.available ? handBoards(boards.boards, rig?.rig_board.devices ?? [], pinned) : [];
  const ambiguous = candidates.length > 1 && (!pinned || picking);
  const connected = status?.state === "connected" && !!hand;

  const done: Partial<Record<PrepId, boolean>> = { ...ticks, connected: connected && !ambiguous };
  const left = prepLeft(done);
  const manualLeft = left.filter((p) => MANUAL.includes(p)).length;

  const park = async () => {
    setBusy("parking…");
    setError(null);
    try {
      if (!tt?.connected) setTt(await visualApi.connect(false));
      await visualApi.park(tt?.estop_count);
      setTt(await visualApi.torqueOff());
      tick("parked");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const pick = async (b: BoardEntry) => {
    setError(null);
    try {
      setBoards(await api.selectBoard(b.device));
      setPicking(false);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const start = async () => {
    setBusy("starting…");
    setError(null);
    try {
      await visualApi.handChainStart(tt?.estop_count);
      clearPrep();
      setPrep(NO_PREP);
      onStarted();
    } catch (e) {
      setError((e as Error).message);
      onStartError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handName = `${handSide === "left" ? "Left" : "Right"} hand`;
  const connectDetail = ambiguous ? (
    <>
      <Note tone="warn">Two hands are plugged in. Which one is on the plate?</Note>
      <div className="rh-picker">
        {candidates.map((b) => (
          <button key={b.device} onClick={() => void pick(b)} disabled={b.busy && !b.held_by_console}>
            <span>
              {side(b)} <b className="rh-num">{b.serial ?? b.hand_id ?? "not provisioned"}</b>
              {b.held_by_console ? " · connected now" : b.busy ? " · in use by another console" : ""}
            </span>
            <span className="rh-sub">{short(b.device)}</span>
          </button>
        ))}
      </div>
    </>
  ) : connected ? (
    <>
      {handName} <b className="rh-num">{hand?.id}</b> connected.
      {candidates.length > 1 && (
        <>
          {" "}
          <button className="rh-link" onClick={() => setPicking(true)}>
            Another hand?
          </button>
        </>
      )}
    </>
  ) : status?.released ? (
    <>
      The console let go of the hand.{" "}
      <button className="rh-link" onClick={() => void api.reconnect().catch((e: Error) => setError(e.message))}>
        Connect it again
      </button>
    </>
  ) : status?.state === "maintenance" ? (
    "Busy with an operation: it connects again when that ends."
  ) : status?.state === "disconnected" || !status ? (
    "Plug in the hand’s USB and power. The console finds it by itself."
  ) : (
    "Looking for the hand…"
  );

  return (
    <div className="rh-work">
      <div className="rh-card">
        <div>
          <p className="rh-kicker">Measure the hand</p>
          <h2 className="rh-title">Put the hand on the plate</h2>
          <p className="rh-lead">Go down the list. The console ticks what it can check itself.</p>
        </div>
        {rigNote && (
          <Note tone="warn">
            {rigNote}{" "}
            <button className="rh-link" onClick={onRig}>
              Go to the rig
            </button>
          </Note>
        )}
        <ol className="rh-checklist">
          <Check
            n={1}
            state={done.parked ? "done" : "todo"}
            title="Park the plate"
            side={done.parked ? redoLink("parked") : <span className="rh-auto">auto</span>}
          >
            {done.parked ? (
              <>
                Parked at <span className="rh-num">{swap}°</span>: the two rods face you, and the plate turns freely by hand.
                {!done.mount && plateOff !== null && Math.abs(plateOff - swap) > 2 && (
                  <Note tone="warn">
                    The plate reads <span className="rh-num">{plateOff.toFixed(0)}°</span>. If it turned before the hand
                    went on, Redo and park it again.
                  </Note>
                )}
              </>
            ) : prep.held && plate === "parked" ? (
              <>
                Reopened. The plate reads <span className="rh-num">{tt?.angle?.toFixed(0)}°</span>, at the park, torque
                off: tick it once the rods face you again.
                <div className="rh-row">
                  <button className="btn btn-secondary rh-tick" onClick={() => tick("parked")} disabled={!!busy}>
                    It is parked
                  </button>
                  <button className="rh-link" onClick={() => void park()} disabled={!!busy || !!blocked}>
                    {busy === "parking…" ? "parking…" : "Park it again"}
                  </button>
                </div>
              </>
            ) : (
              <>
                The plate turns to <span className="rh-num">{swap}°</span> and lets go.
                <div>
                  <button className="btn btn-secondary rh-tick" onClick={() => void park()} disabled={!!busy || !!blocked}>
                    {busy === "parking…" ? "parking…" : "Park the plate"}
                  </button>
                </div>
              </>
            )}
          </Check>
          <Check n={2} state={done.tower ? "done" : "todo"} title="The tower is off the plate" side={done.tower && redoLink("tower")}>
            Undo the four side screws and lift the tower straight up off the rods.
            {!done.tower && (
              <div>
                <button className="btn btn-secondary rh-tick" onClick={() => tick("tower")}>
                  Done
                </button>
              </div>
            )}
          </Check>
          <Check n={3} state={done.mount ? "done" : "todo"} title="Mount the hand: thumb side toward camera A" side={done.mount && redoLink("mount")}>
            On the same two rods, upright, then the four side screws.
            {!done.mount && (
              <>
                <PlateFigure />
                <div className="rh-row">
                  <button className="btn btn-secondary rh-tick" onClick={() => tick("mount")}>
                    Done, it matches
                  </button>
                  <button className="rh-link" onClick={() => onDebug("swap")}>
                    Check it against the model on camera A
                  </button>
                </div>
              </>
            )}
          </Check>
          <Check n={4} state={done.cables ? "done" : "todo"} title="Leave slack in the cables" side={done.cables && redoLink("cables")}>
            Turn the plate by hand from one end to the other (<span className="rh-num">{rig?.travel ?? 320}°</span>). Nothing
            should pull or catch.
            {!done.cables && (
              <div>
                <button className="btn btn-secondary rh-tick" onClick={() => tick("cables")}>
                  Done
                </button>
              </div>
            )}
          </Check>
          <Check
            n={5}
            state={done.connected ? "done" : ambiguous ? "warn" : "todo"}
            title="Connect the hand"
            side={<span className="rh-auto">auto</span>}
          >
            {connectDetail}
          </Check>
        </ol>
        <div className="rh-start">
          <button
            className="btn btn-primary btn-big"
            disabled={left.length > 0 || !!blocked || !!busy || !!missing}
            onClick={() => void start()}
          >
            {busy === "starting…" ? "starting…" : (
              <>
                Start measuring <small>about {CHAIN_TOTAL_MIN} min</small>
              </>
            )}
          </button>
          <p className="rh-hint">
            {missing
              ? missing.message
              : blocked
                ? blocked
                : manualLeft
                  ? `Tick the ${manualLeft} item${manualLeft > 1 ? "s" : ""} above to start.`
                  : left.length
                    ? "Waiting for the console to tick the rest."
                    : "Everything is ready."}
          </p>
          <p className="rh-hint">
            It calibrates the motors, measures the joint ranges, writes them to the hand’s board and checks them with the
            cameras. Keep clear of the rig while it runs.
          </p>
        </div>
        {error && <Note tone="err">{error}</Note>}
      </div>
      <div className="rh-camcol">
        <LiveCameras
          cameras={rig?.cameras ?? []}
          caption={(c) => (c === "a" ? "Camera A, low: it should see the thumb and index side" : "Camera B, high, looking down 45°")}
        />
        <Note tone="info">Close Logi Tune or any other camera app before you start. It changes focus and exposure.</Note>
      </div>
    </div>
  );
}

function Trend({ run }: { run: HandRun | null }) {
  const fits = run?.progress?.fits ?? [];
  const drift = run?.progress?.drift ?? null;
  const line = trendLine(fits, drift?.baseline_px ?? null, 400, 80);
  const solved = fits.filter((f) => f !== null).length;
  return (
    <div className="rh-panel">
      <div className="rh-panel-title">
        Camera fit per pose{" "}
        <span className="rh-num rh-dim">{fits.length ? `${solved} of ${fits.length} solved` : "no pose solved yet"}</span>
      </div>
      {line ? (
        <svg viewBox="0 -6 400 92" width="100%" height="90" preserveAspectRatio="none" role="img" aria-label="Fit per pose">
          {line.baseY !== null && <line x1="0" x2="400" y1={line.baseY} y2={line.baseY} className="rh-trend-base" />}
          <polyline points={line.points} className="rh-trend-line" />
        </svg>
      ) : (
        <p className="rh-hint">The line starts with the second solved pose.</p>
      )}
      <p className="rh-hint">
        px, lower is better{line ? `, up to ${line.max.toFixed(1)}` : ""}. The dashed line is the start. It only warns: the
        run goes on.
      </p>
    </div>
  );
}

export function HandRunning({
  chain,
  run,
  rig,
  tt,
  op,
  onStop,
  stopping,
  error,
  answering,
  lastOk,
}: {
  chain: HandChain;
  run: HandRun | null;
  rig: RigInfo | null;
  tt: Turntable | null;
  op: OperationSnapshot | null;
  onStop: () => void;
  stopping: boolean; // Stop is on its way, or the chain is stopping
  error: string | null; // Stop's or Start's
  answering: boolean; // the console answers its polls
  lastOk: number | null; // when it last did (ms)
}) {
  const [, setNow] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setNow((n) => n + 1), 5000);
    return () => window.clearInterval(id);
  }, []);
  // Not answering: everything as it was at the last answer, and no time left (it isn't known).
  const now = !answering && lastOk ? lastOk / 1000 : Date.now() / 1000;
  const mine = run && run.hand === chain.hand && run.state === "running" ? run : null;
  const active = isOperationActive(op) ? op : null;
  const progress = chainProgress(chain, mine, active, now);
  const p = answering ? progress : { ...progress, leftS: null };
  const left = durationParts(p.leftS);
  const drift = driftOf(mine?.progress?.drift);
  const state = handRunState(mine, drift?.tone ?? null, answering);
  const stops = rig?.stops ?? [];
  const at = stopAt(stops, tt?.angle);
  const step = p.step?.name ?? null;
  const block = mine?.progress?.steps.find((s) => s.state === "running" && s.poses);
  const detail = (name: string, s: { state: string; reason: string | null }) => {
    if (s.reason) return s.reason;
    if (name === "calibrate")
      return s.state === "running"
        ? (active?.kind === "calibrate" && active.detail) || "The motors drive every joint to its stops. Keep clear."
        : s.state === "done"
          ? "Every finger joint found its stops."
          : "Every joint driven to its stops.";
    if (name === "measure" || name === "check") {
      const measuring = mine && (mine.kind ?? "measure") === "measure" ? mine : null;
      const n = name === "check" ? "12 held-out poses with the ranges now on the board, per joint, about 8 min." : measurePlan(measuring);
      if (s.state === "running" && p.poses)
        return (
          <>
            Pose <b className="rh-num">{p.poses.taken}</b> of <span className="rh-num">{p.poses.total}</span>
            {block ? ` · ${block.label}` : ""}.
          </>
        );
      return s.state === "done" ? (name === "check" ? "All poses solved." : "The ranges are recorded.") : n;
    }
    return s.state === "running"
      ? (active?.kind === "board_write" && active.detail) || "Writing, then reading it back."
      : s.state === "done"
        ? "Written and read back."
        : "Then read back to confirm.";
  };
  return (
    <div className="rh-work">
      <div className="rh-card">
        <div>
          <p className="rh-kicker">
            Hand <span className="rh-num">{chain.hand}</span>
            {chain.started ? ` · started ${clock(chain.started)}` : ""}
          </p>
          <h2 className="rh-title">{chain.state === "stopping" ? "Stopping…" : step ? RUNNING_TITLE[step] : chain.state === "running" ? "Starting…" : "Finishing…"}</h2>
          <div className="rh-state">
            <Pill tone={state.tone}>{state.word}</Pill>
          </div>
        </div>
        <div className="rh-bignums">
          {p.poses ? (
            <div>
              <div className="rh-bignum-v">
                {p.poses.taken} <small>/ {p.poses.total}</small>
              </div>
              <div className="rh-bignum-l">poses</div>
            </div>
          ) : step === "calibrate" && active?.kind === "calibrate" && active.progress !== null ? (
            <div>
              <div className="rh-bignum-v">
                {Math.round(active.progress * 100)} <small>%</small>
              </div>
              <div className="rh-bignum-l">of the motor calibration</div>
            </div>
          ) : null}
          <div>
            <div className="rh-bignum-v">
              {left[0]} <small>{left[1]}</small>
            </div>
            <div className="rh-bignum-l">left, about</div>
          </div>
          {p.leftS !== null && (
            <div>
              <div className="rh-bignum-v">{clock(now + p.leftS)}</div>
              <div className="rh-bignum-l">done around</div>
            </div>
          )}
        </div>
        <div
          className="rh-segbar"
          style={{ gridTemplateColumns: p.segments.map((s) => `minmax(48px, ${s.minutes}fr)`).join(" ") }}
          aria-label="Progress by step"
        >
          {p.segments.map((s) => (
            <div key={s.name} className={`rh-seg ${itemOf(s.state)}`}>
              <div className="rh-bar">
                <i style={{ width: `${s.frac * 100}%` }} />
              </div>
              <span className="rh-seg-label">{s.label}</span>
            </div>
          ))}
        </div>
        <ol className="rh-checklist">
          {(chain.steps ?? []).map((s, i) => (
            <Check
              key={s.name}
              n={i + 1}
              state={itemOf(s.state)}
              title={s.label}
              side={s.started ? mmss((s.ended ?? now) - s.started) : null}
            >
              {detail(s.name, s)}
            </Check>
          ))}
        </ol>
        {!answering && <NotAnswering lastOk={lastOk} />}
        {drift && (
          <Note tone={drift.tone === "idle" ? "idle" : drift.tone} icon="≈">
            <b>{drift.title}:</b> <span className="rh-num">{drift.text}</span>
          </Note>
        )}
        {!!mine?.dead_workers?.length && (
          <Note tone="err">A solve worker died: the poses are not being solved. Stop the run and tell Diego.</Note>
        )}
        <div className="rh-actions">
          <button className="btn btn-stop" onClick={onStop} disabled={stopping}>
            {stopping ? "Stopping…" : "■ Stop the run"}
          </button>
          <span className="rh-hint">It can’t be resumed: Start begins a new one. You can close this page, but keep the console app open.</span>
        </div>
        {error && <Note tone="err">{error}</Note>}
      </div>
      <div className="rh-camcol">
        <LiveCameras
          cameras={rig?.cameras ?? []}
          foot={() => (
            <>
              <span>{p.poses ? `pose ${p.poses.taken}` : (p.step?.label ?? "")}</span>
              <span>{at !== null ? `stop ${at + 1} of ${stops.length}` : tt?.angle != null ? `plate ${tt.angle.toFixed(0)}°` : ""}</span>
            </>
          )}
        />
        {(step === "measure" || step === "check") && <Trend run={mine} />}
        {rig && stops.length > 0 && (
          <div className="rh-panel">
            <div className="rh-panel-title">
              Plate{" "}
              <span className="rh-num rh-dim">
                {at !== null ? `stop ${at + 1} of ${stops.length}` : tt?.angle != null ? `${tt.angle.toFixed(0)}°` : "–"}
              </span>
            </div>
            <StopDial
              stops={stops}
              travel={rig.travel}
              side0Stop={rig.side0_stop ?? 180}
              taken={new Map()}
              current={at}
              angle={tt?.angle ?? null}
              object={false}
            />
          </div>
        )}
      </div>
    </div>
  );
}

const err = (e: ErrorStats | null | undefined) => (e ? `${e.rms.toFixed(1)}° / ${e.max.toFixed(1)}°` : "–");
const range = (r: [number, number]) => `${r[0].toFixed(1)} … ${r[1].toFixed(1)}`;

export function Verdict({
  chain,
  summary: s,
  onNext,
  onDebug,
}: {
  chain: HandChain;
  summary: ChainSummary;
  onNext: () => void;
  onDebug: (step: StepId) => void;
}) {
  const v = verdictOf(s);
  const steps = chain.steps ?? [];
  const failed = steps.find((x) => x.name === s.failed_step) ?? null;
  const res = s.results;
  const joints = res ? Object.keys(res.joints).length : 0;
  const board = s.board;
  const check = s.check;
  const acc = check?.accuracy ?? {};
  const own = check?.measured_after ?? res?.accuracy?.after ?? {};
  const meta = [
    `Hand ${chain.hand}`,
    chain.ended ? new Date(chain.ended * 1000).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "",
    chain.started && chain.ended ? duration(chain.ended - chain.started) : "",
    failed ? `at ${failed.label}` : "",
  ].filter(Boolean);
  const boardOk = !!board?.written && !!board?.confirmed;
  const checkOk = check?.state === "done";
  const retakes = Object.entries(check?.attempts ?? {}).filter(([, n]) => n > 1);
  const perJoint = check?.joints ?? {};
  const jointsPassed = Object.values(perJoint).filter((d) => d.state === "pass").length;
  const held = res?.accuracy?.report?.chosen ?? null;
  const accTone = res?.accuracy?.verdict === "fail" ? "err" : res?.accuracy?.verdict === "warn" ? "warn" : held ? "ok" : "idle";
  // a measurement that did not succeed staged its ranges in the run, never made them the hand's
  const written = !!res?.outcome?.successful;
  const jointsTone = !res ? "idle" : !written ? "err" : s.missing.length ? "warn" : "ok";
  const rechecked = check?.recheck?.joints ?? [];
  return (
    <div className="rh-verdict-page">
      <div className={`rh-verdict ${v.tone}`} role={v.tone === "err" ? "alert" : "status"}>
        <div className="rh-verdict-word">
          {v.mark} {v.word}
        </div>
        <div className="rh-verdict-meta">{meta.join(" · ")}</div>
        <p className="rh-verdict-next">{s.next}</p>
        <div className="rh-actions">
          {s.verdict === "pass" ? (
            <button className="btn btn-primary" onClick={onNext}>
              Measure the next hand →
            </button>
          ) : s.verdict === "not_written" ? (
            <>
              <button className="btn btn-primary" onClick={() => onDebug("hand-write")}>
                Open Write to board
              </button>
              <button className="btn btn-secondary" onClick={onNext}>
                Close
              </button>
            </>
          ) : s.verdict === "fail" && failed ? (
            <>
              <button className="btn btn-primary" onClick={() => onDebug(STEP_PAGE[failed.name])}>
                Open {failed.label} on its own
              </button>
              <button className="btn btn-secondary" onClick={onNext}>
                Start again
              </button>
            </>
          ) : (
            <button className="btn btn-primary" onClick={onNext}>
              Start again
            </button>
          )}
        </div>
        <div className="rh-strip">
          {steps.map((x) => (
            <span key={x.name} className={itemOf(x.state)}>
              <b>{x.state === "done" ? "✓" : x.state === "failed" ? "✕" : x.state === "skipped" ? "–" : x.state === "stopped" ? "■" : "○"}</b>{" "}
              {x.label}
            </span>
          ))}
        </div>
      </div>
      <div className="rh-tiles">
        <div className="rh-tile">
          <div className="rh-tile-head">
            <span className={`rh-tile-mark ${jointsTone}`}>
              {jointsTone === "idle" ? "–" : jointsTone === "err" ? "✕" : jointsTone === "warn" ? "!" : "✓"}
            </span>
            Joints measured
          </div>
          <div className="rh-tile-value">{res ? `${s.recorded.length} of ${joints}${written ? "" : " staged"}` : "–"}</div>
          <div className="rh-tile-sub">
            {!res
              ? "Not measured."
              : !written
                ? `Staged in the run, not written: the measurement did not succeed${res.outcome?.why ? ` (${res.outcome.why})` : ""}. The hand keeps the ranges it had.`
                : s.missing.length
                  ? `Not measured: ${s.missing.join(", ")}. They keep the model’s range.`
                  : "Every joint has its own range."}
          </div>
        </div>
        <div className="rh-tile">
          <div className="rh-tile-head">
            <span className={`rh-tile-mark ${boardOk ? "ok" : board?.state === "todo" ? "idle" : "err"}`}>
              {boardOk ? "✓" : board?.state === "todo" ? "–" : "✕"}
            </span>
            Board
          </div>
          <div className="rh-tile-value">{boardOk ? "read back" : board?.written ? "differs" : "not written"}</div>
          <div className="rh-tile-sub">
            {boardOk && board?.board
              ? `Calibration #${board.board.sequence} and ${board.board.ranges.length} ranges, exactly as written.`
              : board?.state === "todo"
                ? "The steps stopped before it."
                : (board?.reason ?? "")}
          </div>
        </div>
        <div className="rh-tile">
          <div className="rh-tile-head">
            <span className={`rh-tile-mark ${checkOk ? "ok" : check?.state === "todo" ? "idle" : "err"}`}>
              {checkOk ? "✓" : check?.state === "todo" ? "–" : "✕"}
            </span>
            Camera check
          </div>
          <div className="rh-tile-value">{check?.n !== undefined && check.poses !== undefined ? `${check.n} of ${check.poses}` : "–"}</div>
          <div className="rh-tile-sub">
            {checkOk
              ? `${check?.joints ? `${jointsPassed} of ${Object.keys(perJoint).length} joints within their limit. ` : ""}${
                  rechecked.length ? `Re-checked on new photos: ${rechecked.map((j) => `${j} ${checkJointText(perJoint[j])}`).join(", ")}. ` : ""
                }${check?.not_measured?.length ? `Not measured: ${check.not_measured.join(", ")}. ` : ""}${
                  retakes.length ? `Taken again: ${retakes.map(([p, n]) => `${p} ${n}×`).join(", ")}.` : "No retakes."
                }`
              : check?.state === "todo"
                ? "Not run."
                : `${check?.reason ?? ""}${rechecked.length ? ` Re-checked: ${rechecked.map((j) => `${j} ${checkJointText(perJoint[j])}`).join(", ")}.` : ""}`}
          </div>
        </div>
        <div className="rh-tile">
          <div className="rh-tile-head">
            <span className={`rh-tile-mark ${accTone}`}>{accTone === "ok" ? "✓" : accTone === "err" ? "✕" : accTone === "warn" ? "!" : "–"}</span>
            Held-out accuracy
          </div>
          <div className="rh-tile-value">{held?.rms != null ? `${held.rms.toFixed(2)}°` : err(own.all)}</div>
          <div className="rh-tile-sub">
            {res?.accuracy ? `${heldOutLine(res.accuracy)} Camera check: ${err(acc.all)}.` : `RMS / worst. Camera check: ${err(acc.all)}.`}
          </div>
        </div>
      </div>
      {res && (
        <details className="rh-more">
          <summary>Show all {joints} joints</summary>
          <div className="rh-table-wrap">
            <table className="rh-table">
              <thead>
                <tr>
                  <th>Joint</th>
                  <th className="n">Before (°)</th>
                  <th className="n">{written ? "Measured (°)" : "Staged, not written (°)"}</th>
                  <th className="n">Held-out</th>
                  <th className="n" title="RMS on the check's poses with the ranges in force: the latest look's, the first look's beside when it was checked again">
                    Camera check
                  </th>
                  <th className="n" title="the measurement's own RMS on the same poses plus the joint's margin">Limit</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(res.joints).map(([j, x]) => (
                  <tr key={j}>
                    <td className="j">{j}</td>
                    <td className="n">{range(x.old)}</td>
                    <td className={`n${x.measured && written ? "" : " warn"}`}>
                      {x.measured ? `${range(x.new)}${written ? "" : " (staged)"}` : "not measured"}
                    </td>
                    <td className="n">{err(own[j])}{res?.accuracy?.kept?.[j] ? " (board’s)" : ""}</td>
                    <td className={`n${perJoint[j]?.state === "fail" ? " warn" : ""}`} title={perJoint[j]?.why}>
                      {checkJointText(perJoint[j], acc[j])}
                    </td>
                    <td className="n">{checkLimitText(perJoint[j])}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </div>
  );
}

/** Why the one button can't start now, or null. */
export function startBlocked(
  chain: HandChain | null,
  run: HandRun | null,
  rigRunning: boolean,
  op: OperationSnapshot | null,
): string | null {
  if (chain && chain.state !== "idle" && !chain.ended) return `The rig is busy with hand ${chain.hand}.`;
  if (run?.state === "running") return `A hand run of ${run.hand} is on the rig: stop it in the debug steps first.`;
  if (rigRunning) return "The rig is calibrating: wait for it to end.";
  if (isOperationActive(op)) return "An operation is running: wait for it to end.";
  return null;
}

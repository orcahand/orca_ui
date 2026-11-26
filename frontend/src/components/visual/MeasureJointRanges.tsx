// The assemblers' hand steps after the rig is calibrated (orca_core hand_study.run_hand):
// one button that chains them (HandChainPanel, the backend's /hand-chain, and its pop-up at the
// end), and each on its own: calibrate the motor stops (Setup's own Calibrate step), measure the
// joint ranges on the rig (a run of about an hour that the console's backend owns), the results
// per joint with the hand's accuracy before and after, writing them to the hand's board, and the
// short camera check with the ranges written.

import { useCallback, useEffect, useState } from "react";
import { api } from "../../api/rest";
import { useAppStore } from "../../state/appStore";
import { isOperationActive, useOperationStore } from "../../state/operationStore";
import { HandDetails } from "../hand/HandDetails";
import { CalibrateStep } from "../setup/CalibrateStep";
import { shortDate } from "../setup/setupUtils";
import {
  handRunPhotoUrl,
  visualApi,
  type BoardWriteResult,
  type BoardWriter,
  type ChainSummary,
  type CheckResults,
  type ErrorStats,
  type HandChain,
  type HandRun,
  type HandRunResults,
} from "./api";
import { driftText } from "./RigStatusLine";

const POLL_MS = 2000;
const SWAPPED = /swapped/i; // the camera check found camera A where B should be, or the other way round

/** Whether the connected hand's calibration in force was taken today. */
export function calibratedToday(at: string | null | undefined): boolean {
  return !!at && new Date(at).toDateString() === new Date().toDateString();
}

/** The hand run, polled while `on` (every 2 s while it runs, else every 10 s). */
export function useHandRun(on: boolean): [HandRun | null, () => void] {
  const [run, setRun] = useState<HandRun | null>(null);
  const refresh = useCallback(() => {
    visualApi.handRun().then(setRun, () => undefined);
  }, []);
  const running = run?.state === "running";
  useEffect(() => {
    if (!on) return;
    refresh();
    const id = window.setInterval(refresh, running ? POLL_MS : 5 * POLL_MS);
    return () => window.clearInterval(id);
  }, [on, running, refresh]);
  return [run, refresh];
}

const minutes = (s: number | null | undefined) =>
  s === null || s === undefined ? "" : s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`;

/** The console's run as this hand sees it: `mine` (this hand's run, or idle), `other` (another
 * hand's run, still measuring on the rig). A run of another hand that ended is not shown. */
export function runsFor(run: HandRun | null, handId: string | null): { mine: HandRun | null; other: HandRun | null } {
  if (!run || run.state === "idle" || !handId || run.hand === handId) return { mine: run, other: null };
  return { mine: null, other: run.state === "running" ? run : null };
}

export function runNote(run: HandRun | null): string {
  if (!run || run.state === "idle") return "~65 min";
  if (run.state === "running") {
    const block = run.progress?.steps.find((s) => s.state === "running");
    return block?.poses ? `${block.taken} / ${block.poses} · ${block.label}` : (block?.label ?? "starting");
  }
  return run.state === "ended" ? "listed (dry run)" : run.state;
}

export function HandCalibrate() {
  const handInfo = useAppStore((s) => s.handInfo);
  const at = handInfo?.hand?.calibration.calibrated_at ?? null;
  const today = calibratedToday(at);
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <p className="visual-cal-note">
        {today
          ? `Calibrated today (${shortDate(at)}).`
          : at
            ? `Last calibrated ${shortDate(at)}, not today.`
            : "No calibration on this computer yet."}{" "}
        The one button calibrates first in any case; calibrate here to run this step on its own.
      </p>
      <CalibrateStep state={today ? "done" : "next"} />
    </div>
  );
}

/** The console's run as a step of `kind` sees it: its own kind's; for Measure during or after a
 * check, the measurement before it (a check is not a measurement); `busy`: a run of the other kind
 * still running on the rig. */
export function runOfKind(run: HandRun | null, kind: "measure" | "check"): { run: HandRun | null; busy: HandRun | null } {
  if (!run || run.state === "idle" || (run.kind ?? "measure") === kind) return { run, busy: null };
  return {
    run: kind === "measure" ? (run.measurement ?? null) : null,
    busy: run.state === "running" ? run : null,
  };
}

export function MeasureRun({
  run: anyRun,
  other,
  refresh,
  kind = "measure",
  chainRunning = false,
}: {
  run: HandRun | null;
  other: HandRun | null;
  refresh: () => void;
  kind?: "measure" | "check";
  chainRunning?: boolean; // the one button is running: this step waits
}) {
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const handInfo = useAppStore((s) => s.handInfo);
  const handState = useAppStore((s) => s.status?.state ?? null);
  const operation = useOperationStore((s) => s.operation);
  const { run, busy: otherKind } = runOfKind(anyRun, kind);
  const running = run?.state === "running" || !!other || !!otherKind;
  const p = run?.progress ?? null;
  const blocks = p?.steps.filter((s) => s.poses) ?? [];
  const total = blocks.reduce((n, s) => n + (s.poses ?? 0), 0);
  const taken = blocks.reduce((n, s) => n + (s.taken ?? 0), 0);
  const blocked =
    handState !== "connected"
      ? "connect the hand first"
      : isOperationActive(operation)
        ? "an operation is running"
        : chainRunning
          ? "the one button is running these steps"
          : null;

  const act = async (what: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setNote(null);
    try {
      await what();
      setNote({ text: done, bad: false });
    } catch (e) {
      setNote({ text: (e as Error).message, bad: true });
    } finally {
      setBusy(false);
      refresh();
    }
  };
  const start = () =>
    act(
      async () => {
        await visualApi.connect(false); // the plate read-only (torque off), if the watcher has not
        await visualApi.handRunStart(false, kind === "check");
      },
      kind === "check" ? "cameras checked: checking" : "cameras checked: measuring",
    );
  const stop = () => act(() => visualApi.handRunStop(), "stopped: hand and plate torque off");

  return (
    <div style={{ display: "grid", gap: 8 }}>
      <div className="flow-row" style={{ gap: 8, alignItems: "center" }}>
        <span>
          hand <code>{run?.hand ?? handInfo?.hand?.id ?? "?"}</code>
        </span>
        {running ? (
          <button className="btn btn-secondary" onClick={() => void stop()} disabled={busy}>
            Stop
          </button>
        ) : (
          <button
            className="btn btn-primary"
            onClick={() => void start()}
            disabled={busy || !!blocked}
            title={
              blocked ??
              (kind === "check"
                ? "Check both cameras, then photograph 6 poses with the ranges in force (about 5 minutes)"
                : "Check both cameras, then start the run (about 65 minutes)")
            }
          >
            {busy
              ? "checking the cameras…"
              : kind === "check"
                ? run && run.state !== "idle"
                  ? "Check again"
                  : "Check"
                : run && run.state !== "idle"
                  ? "Measure again"
                  : "Measure"}
          </button>
        )}
        {blocked && !running && <span className="visual-cal-hint">{blocked}</span>}
      </div>
      {note && <p className={`visual-cal-note${note.bad ? " warn" : ""}`}>{note.text}</p>}
      {note?.bad && SWAPPED.test(note.text) && (
        <p className="visual-cal-note warn">
          Cameras A and B swapped: trade them in the rig config with{" "}
          <code>python -m visual_calibration.sweep --assign-cameras --swap</code> (in orca_core’s
          experiments/visual_calibration), then Measure again.
        </p>
      )}
      {other && (
        <p className="visual-cal-note warn">
          The rig is measuring hand {other.hand}: stop that run before measuring this hand.
        </p>
      )}
      {otherKind && (
        <p className="visual-cal-note warn">
          The rig is {kind === "check" ? "measuring" : "checking"} this hand: wait for it, or stop it.
        </p>
      )}
      {!!run?.dead_workers?.length && (
        <p className="visual-cal-note warn">
          A solve worker died: the poses are not being solved. See {run.dead_workers.join(", ")}.
        </p>
      )}
      {run && run.state !== "idle" && (
        <>
          <p className={`visual-cal-note${["failed", "stopped"].includes(run.state) ? " warn" : ""}`}>
            {run.state === "running"
              ? `${kind === "check" ? "checking" : "measuring"} · ${taken} / ${total} poses${p?.eta_s ? ` · about ${minutes(p.eta_s)} left` : ""}`
              : run.state === "done"
                ? kind === "check"
                  ? "done: the check’s numbers are below"
                  : "done: the ranges are recorded on this computer (see Results)"
                : run.state === "stopped"
                  ? `stopped (${run.stopped}): hand and plate torque off`
                  : run.state === "ended"
                    ? "dry run: the steps below were planned, nothing moved"
                    : `failed: ${run.reason ?? "see the log"}`}
            {kind === "measure" && partly(run) && " The ranges were fitted before that, but not made the hand’s."}
          </p>
          {p?.drift && (
            <p
              className={`visual-cal-note${p.drift.warning ? " warn" : ""}`}
              title="The median fit residual of the run's solved poses: a camera or the mount moving shows here (warn only)"
            >
              {driftText(p.drift)}
              {p.drift.warning ? ` · ${p.drift.warning}` : ""}
            </p>
          )}
          {total > 0 && (
            <div className="setup-progress" title={`${taken} of ${total} poses`}>
              <div className="setup-progress-fill" style={{ width: `${(taken / total) * 100}%` }} />
            </div>
          )}
          <ol className="setup-copy visual-cal-items">
            {(p?.steps ?? []).map((s) => (
              <li key={s.name} style={{ opacity: s.state === "todo" ? 0.6 : 1 }}>
                {s.state === "done" ? "✓ " : s.state === "running" ? "● " : ""}
                {s.label}
                {s.poses ? ` · ${s.taken} / ${s.poses} poses` : ""}
              </li>
            ))}
          </ol>
          {Object.keys(p?.photos ?? {}).length > 0 && (
            <div style={{ display: "flex", gap: 8 }}>
              {Object.entries(p!.photos).map(([cam, path]) => (
                <figure key={cam} style={{ margin: 0, flex: 1 }}>
                  <img
                    src={handRunPhotoUrl(cam, path)}
                    alt={`camera ${cam}`}
                    style={{ width: "100%", display: "block" }}
                  />
                  <figcaption className="visual-cal-hint">
                    camera {cam.toUpperCase()} · {path.split("/").slice(-2).join("/")}
                  </figcaption>
                </figure>
              ))}
            </div>
          )}
          {run.state !== "running" && run.state !== "done" && !!run.log_tail?.length && (
            <details>
              <summary className="visual-cal-hint">log ({run.log})</summary>
              <pre className="visual-cal-hint" style={{ whiteSpace: "pre-wrap" }}>
                {run.log_tail.join("\n")}
              </pre>
            </details>
          )}
        </>
      )}
    </div>
  );
}

const range = (r: [number, number]) => `${r[0].toFixed(1)} … ${r[1].toFixed(1)}`;
const err = (e: ErrorStats | null | undefined) => (e ? `${e.rms.toFixed(1)} / ${e.max.toFixed(1)}` : "–");

const runName = (path: string | null | undefined) => (path ?? "").split("/").pop() || "?";

/** The check's retakes, said after its count of poses ("" without any). */
const retakes = (check: Partial<CheckResults>) => {
  const again = Object.entries(check.attempts ?? {}).filter(([, n]) => n > 1);
  return again.length ? ` (taken again: ${again.map(([p, n]) => `${p} ${n}×`).join(", ")})` : "";
};

/** A run that failed or was stopped after its fit had recorded the ranges (the accuracy check left). */
const partly = (run: HandRun | null) =>
  !!run && ["failed", "stopped"].includes(run.state) && !!run.progress?.recorded;
const why = (run: HandRun) => (run.state === "stopped" ? `it was stopped (${run.stopped})` : run.reason);

/** The connected hand's results: of this run once it is done; nothing from a run that failed or
 * was stopped; with no run here, the hand's newest measured run, named as an earlier one. */
export function MeasureResults({ run }: { run: HandRun | null }) {
  const [got, setGot] = useState<{ hand: string; latest: string | null; results: HandRunResults | null } | null>(
    null,
  );
  const [note, setNote] = useState<string | null>(null);
  const handInfo = useAppStore((s) => s.handInfo);
  const connected = useAppStore((s) => s.status?.state === "connected");
  const handId = handInfo?.hand?.id ?? null;
  const ended = run?.ended ?? null;
  useEffect(() => {
    setGot(null);
    if (!connected) return; // and again once the hand is back after a run (its new ranges in force)
    visualApi.handRunResults().then(
      (r) => {
        setGot(r);
        setNote(r.results ? null : `no measured run of ${r.hand} on this rig yet`);
      },
      (e: Error) => setNote(e.message),
    );
  }, [ended, connected, handId]);
  if (run?.state === "running")
    return <p className="visual-cal-note">Measuring: the results come when this run is done.</p>;
  if (run && ["failed", "stopped"].includes(run.state) && !partly(run))
    return (
      <p className="visual-cal-note warn">
        This run ({runName(run.run)}) {run.state === "stopped" ? `was stopped (${run.stopped})` : `failed: ${run.reason}`}:
        no results from it. Measure again.
      </p>
    );
  const res = got && got.hand === handId ? got.results : null; // another hand's never shows
  if (!res) return <p className="visual-cal-note">{note ?? "loading…"}</p>;
  if (partly(run) && res.run !== run!.run)
    return <p className="visual-cal-note">loading this run’s results…</p>;
  const thisRun = (run?.state === "done" || partly(run)) && run!.run === res.run;
  const acc = res.accuracy;
  const measured = Object.values(res.joints).filter((j) => j.measured).length;
  return (
    <div style={{ display: "grid", gap: 8 }}>
      {partly(run) && (
        <p className="visual-cal-note warn">
          The ranges were fitted, but the run did not finish ({why(run!)}): they stay in this run’s folder and
          the hand keeps the ranges it had. Measure again.
        </p>
      )}
      {res.outcome && !res.outcome.successful && (
        <p className="visual-cal-note warn">
          This run did not succeed ({res.outcome.why}): its ranges were not made the hand’s (they stay in the run’s
          folder), and Write to board refuses them.
        </p>
      )}
      {res.outcome?.successful && !!res.outcome.missing?.length && (
        <p className="visual-cal-note warn">
          <b>Not measured: {res.outcome.missing.join(", ")}</b> (they keep the model’s range).
        </p>
      )}
      <p className={`visual-cal-note${thisRun ? "" : " warn"}`}>
        {thisRun ? "This run" : "An earlier run"}, {runName(res.run)} ({res.started ? shortDate(res.started) : "?"}, rig{" "}
        {res.rig}): {measured} of {Object.keys(res.joints).length} joints measured from {res.poses} poses.{" "}
        {res.joint_ranges
          ? `Now the hand’s ranges, in ${res.joint_ranges}.`
          : res.staged
            ? "Not made the hand’s ranges: the run did not succeed."
            : "No joint measured: nothing recorded."}
        {!thisRun && got?.latest && got.latest !== res.run
          ? ` The hand’s newest run, ${runName(got.latest)}, recorded no ranges.`
          : ""}
      </p>
      {res.joint_ranges && (
        <p className="visual-cal-hint">
          Once the run succeeded, its ranges replaced the hand’s joint_ranges.yaml whole: a joint not measured in
          this run has no measured range on this computer, it uses the model’s range here. For a hand whose ranges came from its board, those
          joints fall back to the model’s range here too, and the next Write to board would drop them from the
          board.
          {res.gone.length
            ? ` Had a measured range before this run, now the model’s: ${res.gone.join(", ")}.`
            : ""}
        </p>
      )}
      {/* TODO(quality gate): which joints get a measured range is not decided; for now every joint
          the fit's coverage check passes (the motor covered min_span of its range). */}
      <p className="visual-cal-hint">
        Measured: the motor covered at least {Math.round((res.min_span ?? 0) * 100)}% of the joint’s range in the
        short block (the fit’s coverage check), and its fit is a range. No quality gate yet.
      </p>
      <table className="visual-cal-joints">
        <thead>
          <tr>
            <th>joint</th>
            <th>before (°)</th>
            <th>measured (°)</th>
            <th title="RMS / max error on the 25-pose check, before and after (deg)">check before → after</th>
          </tr>
        </thead>
        <tbody>
          {Object.entries(res.joints).map(([j, s]) => (
            <tr key={j} style={{ opacity: s.measured ? 1 : 0.6 }}>
              <td>{j}</td>
              <td>{range(s.old)}</td>
              <td
                title={
                  s.measured
                    ? `${s.n} poses, fit rms ${s.rms}°`
                    : (s.rejected ?? (s.uncalibrated ? "no calibration for this joint" : "coverage too small"))
                }
              >
                {s.measured ? range(s.new) : s.rejected ? "left out" : "not measured"}
              </td>
              <td>
                {acc ? `${err(acc.before[j])} → ${err(acc.after[j])}` : "–"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="visual-cal-note">
        {acc
          ? `Accuracy on the check (${acc.n} of ${acc.n_all} poses solved well), RMS / max: ${err(acc.before.all)}° before → ${err(acc.after.all)}° after.`
          : "No accuracy yet: the check’s photos were not solved."}
      </p>
      {res.drift && (
        <p className={`visual-cal-note${res.drift.warning ? " warn" : ""}`}>
          Over the run: {driftText(res.drift)}
          {res.drift.warning ? ` · ${res.drift.warning}` : ""}.
        </p>
      )}
      {handInfo?.hand && <HandDetails hand={handInfo.hand} />}
    </div>
  );
}

const fullDate = (iso: string | null | undefined) =>
  iso
    ? new Date(iso).toLocaleString([], { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })
    : "?";

/** One plain line: what a write would replace on the board, as sure as what is known of it (read at
 * this connect, written since, the copy last read, or unreadable at connect). */
export function boardLine(board: BoardWriter["board"]): { text: string; warn: boolean } | null {
  if (!board) return null;
  if (!board.known)
    return {
      text: "What the board holds was not read when the hand connected: the write reads it first, and asks before replacing newer ranges.",
      warn: false,
    };
  if (board.source === "unreadable")
    return {
      text: "The board could not be read at connect; the write reads it first, and asks before replacing newer ranges.",
      warn: true,
    };
  const when =
    board.source === "copy"
      ? `Last known (copy from ${fullDate(board.copy_from)}): the board held`
      : board.source === "written"
        ? "Since the last write the board holds"
        : "At connect the board held";
  if (!board.file_ranges.length)
    return {
      text: `No measured ranges for this hand on this computer: the write carries its calibration only. ${when} ${board.ranges.length ? `ranges measured ${fullDate(board.ranges_measured_at)}; it keeps them.` : "no ranges."}`,
      warn: false,
    };
  if (!board.ranges.length) return { text: `${when} no ranges; this writes the first ones.`, warn: false };
  const base = `${when} ranges measured ${fullDate(board.ranges_measured_at)} (${board.ranges.length} joints); writing replaces them.`;
  return board.newer_than_file
    ? {
        text: `${base} Careful: they were chosen after this computer’s (measured ${fullDate(board.file_measured_at)}) and are the ones in force, so writing replaces them with this computer’s.`,
        warn: true,
      }
    : { text: base, warn: false };
}

export function BoardWrite({ chainRunning = false }: { chainRunning?: boolean }) {
  const [writer, setWriter] = useState<BoardWriter | null>(null);
  const [error, setError] = useState<string | null>(null);
  const operation = useOperationStore((s) => s.operation);
  const handInfo = useAppStore((s) => s.handInfo);
  const connected = useAppStore((s) => s.status?.state === "connected");
  const handId = handInfo?.hand?.id ?? null;
  const mine = operation?.kind === "board_write" ? operation : null;
  const active = isOperationActive(mine);
  const done = mine?.state === "done" ? (mine.result as BoardWriteResult | null) : null;
  const result = done && done.hand === handId ? done : null; // another hand's write is not this hand's
  useEffect(() => {
    // again once a write ended and the hand is back: what the board holds now
    if (active) return;
    visualApi.boardWriter().then(setWriter, (e: Error) => setError(e.message));
  }, [active, connected, handId, mine?.run_id]);
  if (!writer) return <p className="visual-cal-note">{error ?? "loading…"}</p>;
  if (!writer.available)
    return (
      <div className="visual-cal-explain">
        <p>
          Not offered on this computer: <WithPath text={writer.reason ?? ""} path={writer.looked_in} />.
        </p>
        <p>The measured ranges stay in force here (the hand’s joint_ranges.yaml).</p>
      </div>
    );
  const line = boardLine(writer.board);
  const write = (replaceNewer: boolean) => {
    setError(null);
    api.operationStart("board_write", { replace_newer: replaceNewer }).catch((e: Error) => setError(e.message));
  };
  const writeChecked = () => {
    // newer ranges on the board are replaced only on the operator's explicit say-so
    if (writer.board?.newer_than_file) {
      if (!window.confirm(`${line?.text}\n\nReplace the board's newer ranges anyway?`)) return;
      write(true);
    } else write(false);
  };
  const replaceRefused = () => {
    if (
      window.confirm(
        `The board's ranges (measured ${fullDate(result?.newer_on_board)}) were chosen after this computer's. Writing replaces them with this computer's, chosen now.\n\nReplace them anyway?`,
      )
    )
      write(true);
  };
  const blocked = !writer.allowed ? writer.why_not : chainRunning ? "the one button is running these steps" : null;
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <div className="flow-row" style={{ gap: 8, alignItems: "center" }}>
        <button
          className="btn btn-primary"
          onClick={writeChecked}
          disabled={active || isOperationActive(operation) || !!blocked}
          title={
            blocked ??
            `The hand lets go of its port, the board is written with ${writer.tool}, read back, and the hand reconnects`
          }
        >
          {active ? "writing…" : `Write hand ${handId ?? "?"} to its board`}
        </button>
        {active && <span className="visual-cal-hint">{mine?.detail ?? mine?.phase}</span>}
      </div>
      {line && <p className={`visual-cal-note${line.warn ? " warn" : ""}`}>{line.text}</p>}
      {!writer.allowed && writer.why_not && (
        <p className="visual-cal-note warn">Not offered for these ranges: {writer.why_not}.</p>
      )}
      {error && <p className="visual-cal-note warn">{error}</p>}
      {mine?.state === "error" && <p className="visual-cal-note warn">{mine.error}</p>}
      {result && (
        <p className={`visual-cal-note${result.written && result.confirmed ? "" : " warn"}`}>
          {`Hand ${result.hand}: `}
          {!result.written
            ? `Not written: ${result.reason}`
            : result.confirmed && result.board
              ? `Written and read back: the board holds calibration ${result.board.sequence} and the ranges of ${result.board.ranges.length} joints.${result.newer_on_board ? ` It replaced ranges measured ${fullDate(result.newer_on_board)}.` : ""}`
              : `Written, but the read-back differs: board sequence ${result.board?.sequence ?? "?"} (wrote ${result.sequence}), ranges of ${result.board?.ranges.length ?? 0} joints (file: ${result.file_ranges.length}).`}
        </p>
      )}
      {result && !result.written && result.newer_on_board && (
        <div className="flow-row" style={{ gap: 8, alignItems: "center" }}>
          <button className="btn btn-secondary" onClick={replaceRefused} disabled={isOperationActive(operation)}>
            Replace the board’s newer ranges…
          </button>
          <span className="visual-cal-hint">asks first; only if these ranges are the ones the hand should keep</span>
        </div>
      )}
      {handInfo?.hand && <HandDetails hand={handInfo.hand} />}
    </div>
  );
}

/** `text` with `path` (where it occurs) on a line of its own. */
function WithPath({ text, path }: { text: string; path?: string }) {
  const at = path ? text.indexOf(path) : -1;
  if (!path || at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at).trimEnd()}
      <code className="visual-cal-path">{path}</code>
      {text.slice(at + path.length).trimStart()}
    </>
  );
}

/** The connected hand's newest camera check, beside the measurement it checked. */
export function CheckResultsView({ run }: { run: HandRun | null }) {
  const [got, setGot] = useState<{ hand: string; measured: string | null; check: CheckResults | null } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const handId = useAppStore((s) => s.handInfo?.hand?.id ?? null);
  const connected = useAppStore((s) => s.status?.state === "connected");
  const ended = run?.ended ?? null;
  useEffect(() => {
    if (!connected) return;
    visualApi.handCheck().then(
      (r) => {
        setGot(r);
        setNote(
          r.check
            ? null
            : r.measured
              ? `no check yet of ${runName(r.measured)}`
              : `no successful measurement of ${r.hand} on this rig yet: measure it first`,
        );
      },
      (e: Error) => setNote(e.message),
    );
  }, [ended, connected, handId]);
  const check = got && got.hand === handId ? got.check : null;
  if (!check) return <p className="visual-cal-note">{note ?? "loading…"}</p>;
  return (
    <div style={{ display: "grid", gap: 8 }}>
      {got?.measured && check.of !== got.measured && (
        <p className="visual-cal-note warn">
          This check is of {runName(check.of)}, not of the hand’s newest successful measurement ({runName(got.measured)}).
        </p>
      )}
      <CheckNumbers check={check} />
    </div>
  );
}

/** A check's numbers: per joint and overall RMS / max with the ranges in force, beside the run's own. */
export function CheckNumbers({ check }: { check: Partial<CheckResults> }) {
  const acc = check.accuracy ?? {};
  const own = check.measured_after ?? {};
  const joints = Object.keys(acc).filter((j) => j !== "all");
  const failed = check.outcome ? !check.outcome.successful : check.ok === false;
  return (
    <>
      <p className={`visual-cal-note${failed ? " warn" : ""}`}>
        {failed
          ? `The check failed: ${check.outcome?.why ?? `only ${check.n} of ${check.poses} poses solved well (needs all ${check.min_solved})`}.`
          : `Check ${runName(check.check)}: all ${check.n} poses solved well${retakes(check)}. RMS / max: ${err(acc.all)}° with the ranges in force; the measurement’s own check after: ${err(own.all)}°. No pass mark for accuracy yet.`}
      </p>
      {!!check.differs?.length && (
        <p className="visual-cal-note warn">
          In force otherwise than measured: {check.differs.join(", ")} (was the hand reconnected after the run?).
        </p>
      )}
      {joints.length > 0 && (
        <table className="visual-cal-joints">
          <thead>
            <tr>
              <th>joint</th>
              <th title="RMS / max error on the check's poses, with the ranges in force (deg)">check (°)</th>
              <th title="RMS / max error on the measurement's 25-pose check, after (deg)">measurement’s check (°)</th>
            </tr>
          </thead>
          <tbody>
            {joints.map((j) => (
              <tr key={j}>
                <td>{j}</td>
                <td>{err(acc[j])}</td>
                <td>{err(own[j])}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/** The one button's state, polled while `on` (every 2 s while it runs, else every 10 s). */
export function useHandChain(on: boolean): [HandChain | null, () => void] {
  const [chain, setChain] = useState<HandChain | null>(null);
  const refresh = useCallback(() => {
    visualApi.handChain().then(setChain, () => undefined);
  }, []);
  const running = chain?.state === "running" || (!!chain && chain.state !== "idle" && !chain.ended);
  useEffect(() => {
    if (!on) return;
    refresh();
    const id = window.setInterval(refresh, running ? POLL_MS : 5 * POLL_MS);
    return () => window.clearInterval(id);
  }, [on, running, refresh]);
  return [chain, refresh];
}

const STEP_MARK: Record<string, string> = {
  done: "✓ ",
  running: "● ",
  skipped: "– ",
  failed: "✗ ",
  stopped: "■ ",
  todo: "",
};

/** The one button for the hand on the plate: calibrate, measure, write, check, then the pop-up. */
export function HandChainPanel({
  chain,
  run,
  refresh,
  onShow,
}: {
  chain: HandChain | null;
  run: HandRun | null;
  refresh: () => void;
  onShow: () => void;
}) {
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const handInfo = useAppStore((s) => s.handInfo);
  const handState = useAppStore((s) => s.status?.state ?? null);
  const operation = useOperationStore((s) => s.operation);
  const handId = handInfo?.hand?.id ?? null;
  const mine = chain && chain.hand === handId ? chain : null;
  const running = chain?.state === "running";
  const blocked =
    handState !== "connected" && !running
      ? "connect the hand first"
      : run?.state === "running" && !running
        ? "a hand run is running: wait for it or stop it"
        : isOperationActive(operation) && !running
          ? "an operation is running"
          : chain?.state === "running" && chain.hand !== handId
            ? `the rig is busy with hand ${chain.hand}`
            : null;
  const act = async (what: () => Promise<unknown>) => {
    setBusy(true);
    setNote(null);
    try {
      await what();
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
      refresh();
    }
  };
  const step = mine?.steps?.find((s) => s.state === "running");
  const p = run?.state === "running" ? run.progress : null;
  const blocks = p?.steps.filter((s) => s.poses) ?? [];
  const total = blocks.reduce((n, s) => n + (s.poses ?? 0), 0);
  const taken = blocks.reduce((n, s) => n + (s.taken ?? 0), 0);
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <div className="flow-row" style={{ gap: 8, alignItems: "center" }}>
        <span>
          hand <code>{handId ?? "?"}</code>
        </span>
        {running ? (
          <button className="btn btn-secondary" onClick={() => void act(() => visualApi.handChainStop())} disabled={busy}>
            Stop
          </button>
        ) : (
          <button
            className="btn btn-primary"
            onClick={() => void act(() => visualApi.handChainStart())}
            disabled={busy || !!blocked}
            title={blocked ?? "Calibrate the motors, measure the joint ranges, write them to the board, check (about 75 minutes)"}
          >
            {busy ? "starting…" : "Calibrate, measure, write, check"}
          </button>
        )}
        {blocked && !running && <span className="visual-cal-hint">{blocked}</span>}
        {mine?.summary && !running && (
          <button className="btn btn-secondary btn-sm" onClick={onShow}>
            Show the results
          </button>
        )}
      </div>
      {note && <p className="visual-cal-note warn">{note}</p>}
      {mine && mine.state !== "idle" && (
        <>
          <p
            className={`visual-cal-note${["failed", "stopped"].includes(mine.state) || (mine.summary && (mine.summary.verdict !== "pass" || mine.summary.missing.length)) ? " warn" : ""}`}
          >
            {running
              ? `${step?.label ?? "starting"}${step?.name === "measure" || step?.name === "check" ? (total ? ` · ${taken} / ${total} poses` : "") + (p?.eta_s ? ` · about ${minutes(p.eta_s)} left` : "") : ""}`
              : mine.state === "done"
                ? mine.summary?.verdict === "not_written"
                  ? "measured and checked, but the board was not written: see the results"
                  : mine.summary?.missing.length
                    ? "done, but joints were not measured: see the results"
                    : "done: see the results"
                : mine.state === "stopped"
                  ? `stopped (${mine.stopped}): hand and plate torque off`
                  : `${mine.steps?.find((s) => s.name === mine.failed_step)?.label ?? "a step"} failed: ${mine.reason}`}
          </p>
          <ol className="setup-copy visual-cal-items">
            {(mine.steps ?? []).map((s) => (
              <li key={s.name} style={{ opacity: s.state === "todo" ? 0.6 : 1 }}>
                {STEP_MARK[s.state] ?? ""}
                {s.label}
                {s.reason ? ` · ${s.reason}` : ""}
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  );
}

/** The big pop-up at the end of the one button (and when one of its steps fails). */
export function ChainPopup({ chain, onClose }: { chain: HandChain; onClose: () => void }) {
  const s: ChainSummary | null | undefined = chain.summary;
  if (!s) return null;
  const res = s.results;
  const check = s.check ?? null;
  const board = s.board ?? null;
  const acc = check?.accuracy ?? {};
  const own = check?.measured_after ?? res?.accuracy?.after ?? {};
  const verdict =
    s.verdict === "pass"
      ? s.missing.length
        ? "SET ASIDE"
        : "PASSED"
      : s.verdict === "stopped"
        ? "STOPPED"
        : s.verdict === "not_written"
          ? "BOARD NOT WRITTEN"
          : "FAILED";
  const good = s.verdict === "pass" && !s.missing.length;
  const failedLabel = chain.steps?.find((x) => x.name === s.failed_step)?.label;
  return (
    <div className="gt-overlay" role="dialog" aria-modal="true" aria-label="Hand results">
      <div className="gt-dialog" style={{ height: "auto", maxHeight: "100%", width: "min(980px, 100%)" }}>
        <div className="gt-header">
          <span className="gt-title">
            Hand {chain.hand}: {verdict}
          </span>
          <span className="gt-header-spacer" />
          <button className="gt-close" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        <div style={{ display: "grid", gap: 12, padding: 16, overflow: "auto" }}>
          {s.verdict === "not_written" ? (
            <div className="setup-alert error" role="alert">
              <div className="setup-alert-title">The board was not written</div>
              <p style={{ fontSize: 16, fontWeight: 700 }}>{s.next}</p>
              <p>Every hand leaves the bench with its board written: don’t take the next hand yet.</p>
            </div>
          ) : (
            <p
              className={`visual-cal-note${good ? "" : " warn"}`}
              style={{ fontSize: 16, fontWeight: 700, whiteSpace: "normal" }}
            >
              {s.next}
            </p>
          )}
          {failedLabel && s.verdict !== "pass" && (
            <p className="visual-cal-note warn" style={{ whiteSpace: "normal" }}>
              {s.verdict === "stopped" ? "Stopped during" : "Failed at"} {failedLabel}: {s.reason}
            </p>
          )}
          {s.missing.length > 0 && (
            <div className="setup-alert error" role="alert">
              <div className="setup-alert-title">
                Not measured: {s.missing.length} joint{s.missing.length > 1 ? "s" : ""}
              </div>
              <p style={{ fontSize: 15, fontWeight: 700 }}>{s.missing.join(", ")}</p>
              <p>
                These joints keep the model’s range, here and on the board; only the measured ones were written. Set this
                hand aside and tell Diego.
              </p>
            </div>
          )}
          <p className={`visual-cal-note${board && board.state !== "done" ? " warn" : ""}`} style={{ whiteSpace: "normal" }}>
            Board:{" "}
            {!board || board.state === "todo"
              ? "not written (the steps stopped before)."
              : board.state === "skipped"
                ? `${board.reason}.`
                : board.state === "stopped" && board.written === undefined
                  ? "stopped before the write began: not written."
                  : board.state === "stopped"
                    ? `stopped while writing; the write was left to end: ${board.written ? (board.confirmed ? "written and read back as written." : "written, but the read-back differs.") : `not written (${board.reason ?? "?"}).`}`
                : board.written && board.confirmed && board.board
                  ? `written and read back: calibration ${board.board.sequence}, the ranges of ${board.board.ranges.length} joints, as written.`
                  : board.written
                    ? `WRITTEN, BUT THE READ-BACK DIFFERS: ${board.reason ?? ""}`
                    : `not written: ${board.reason ?? board.state}.`}
          </p>
          {check?.state === "failed" ? (
            <div className="setup-alert error" role="alert">
              <div className="setup-alert-title">The check with the cameras failed</div>
              <p style={{ fontSize: 15, fontWeight: 700 }}>{check.reason}</p>
              <p>Every check pose must be solved well (each is taken up to 3 times).</p>
            </div>
          ) : (
            <p
              className={`visual-cal-note${check && check.state !== "done" ? " warn" : ""}`}
              style={{ whiteSpace: "normal" }}
            >
              Check with the cameras:{" "}
              {!check || check.state === "todo"
                ? "not run (the steps stopped before)."
                : check.state !== "done"
                  ? `${check.state}: ${check.reason}`
                  : `all ${check.n} poses solved well${retakes(check)}. RMS / max ${err(acc.all)}°, beside the measurement’s own ${err(own.all)}°. No pass mark for accuracy yet.`}
            </p>
          )}
          {res && (
            <table className="visual-cal-joints">
              <thead>
                <tr>
                  <th>joint</th>
                  <th>before (°)</th>
                  <th>measured (°)</th>
                  <th title="RMS / max on the measurement's 25-pose check, after (deg)">run check (°)</th>
                  <th title="RMS / max on the camera check with the ranges in force (deg)">camera check (°)</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(res.joints).map(([j, x]) => (
                  <tr key={j}>
                    <td>{j}</td>
                    <td>{range(x.old)}</td>
                    <td style={x.measured ? undefined : { color: "var(--warn)", fontWeight: 700 }}>
                      {x.measured ? range(x.new) : "NOT MEASURED"}
                    </td>
                    <td>{err(own[j])}</td>
                    <td>{err(acc[j])}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="flow-row" style={{ gap: 8, justifyContent: "flex-end" }}>
            <button className="btn btn-primary" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

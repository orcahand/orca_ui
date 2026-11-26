// The rig on the Rig & hands page: its state (ready, due, not calibrated, a check that warned)
// with the one next action, the one-button calibration while it runs (a self-ticking checklist,
// both cameras, the plate) and its save gate when it ends. Without the rig's one button on this
// console (GET /rig-chain 404s), calibrating opens the steps in the debug drawer instead.

import { useEffect, useState } from "react";
import { visualApi, type CalStatus, type RigChain, type RigChainStep, type RigInfo, type RigStatus } from "./api";
import { clearPrep } from "./rigHandsData";
import { LiveCameras } from "./LiveCameras";
import {
  checkText,
  degText,
  exposureMs,
  gateOf,
  lostText,
  mmss,
  mmText,
  PRECISION_DEG,
  PRECISION_MM,
  precisionOk,
  rigDial,
  rigNeedsWork,
  rigVerdictName,
  rigVerdictOf,
  when,
  whenDay,
  type ChainSeen,
} from "./rigHandsModel";
import { Check, Fact, FitGauge, itemOf, Note, NotAnswering, Pill } from "./rigHandsUi";
import { StopDial } from "./StopDial";


type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** A rig step's result in a few words, from what it reports (anything it doesn't report is left out). */
function stepResult(s: RigChainStep): string | null {
  const r = obj(s.result);
  const parts: string[] = [];
  if (s.name === "cameras") {
    const tuned = Object.entries(obj(r.tuned)).map(([c, t]) => [c, obj(t)] as const).filter(([, t]) => t.tuned);
    const focus = tuned.filter(([, t]) => num(t.absolute_focus) !== null).map(([c, t]) => `${c.toUpperCase()} ${t.absolute_focus}`);
    const exposure = tuned
      .filter(([, t]) => num(t.absolute_exposure_time) !== null)
      .map(([c, t]) => `${c.toUpperCase()} ${exposureMs(t.absolute_exposure_time as number)}`);
    if (r.identified_by) parts.push(`A and B found by ${r.identified_by}`);
    if (focus.length) parts.push(`focus ${focus.join(", ")}`);
    if (exposure.length) parts.push(`exposure ${exposure.join(", ")}`);
  } else if (s.name === "light") {
    const cams = Object.entries(obj(r.cameras)).map(([c, v]) => {
      const x = obj(v);
      const seen = Array.isArray(x.seen) ? x.seen.length : 0;
      const missing = Array.isArray(x.missing_letters) ? (x.missing_letters as string[]) : [];
      return `${c.toUpperCase()} ${seen} tiles${missing.length ? ` (no ${missing.join(", ")})` : ""}`;
    });
    if (cams.length) parts.push(cams.join(" · "));
  } else {
    if (num(r.photos) !== null) parts.push(`${r.photos} photos`);
    const fit = num(r.fit_px) ?? num(obj(r.gate).fit_px);
    if (fit !== null) parts.push(`fit ${fit.toFixed(2)} px`);
  }
  for (const w of Array.isArray(r.warnings) ? r.warnings : [])
    parts.push(typeof w === "string" ? w : String(obj(w).message ?? ""));
  return parts.filter(Boolean).join(" · ") || null;
}

const PHASE: Record<string, string> = {
  identify: "Finding which camera is which.",
  tune: "Tuning focus and exposure on the tower.",
  lock: "Locking the camera controls.",
  homing: "Homing the plate.",
  solve: "Solving.",
};

const STEP_HINT: Record<string, string> = {
  cameras: "Which camera is which, then focus and exposure tuned on the tower.",
  light: "Every tile seen by both cameras, no glare.",
  camera_sweep: "The plate turns through every stop; one photo per camera at each.",
  rotation_sweep: "The same stops again, to find the turning axis.",
  save: "Saved when the fit and both cameras pass the gate.",
};

function RigRunning({
  chain,
  rig,
  onStop,
  stopping,
  error,
  answering,
  lastOk,
}: {
  chain: RigChain;
  rig: RigInfo | null;
  onStop: () => void;
  stopping: boolean; // Stop is on its way, or the chain is stopping
  error: string | null; // Stop's, Start's or the quick check's
  answering: boolean; // the console answers its polls
  lastOk: number | null; // when it last did (ms)
}) {
  const p = chain.progress;
  const now = !answering && lastOk ? lastOk / 1000 : Date.now() / 1000; // the clocks stop with the answers
  const stops = rig?.stops ?? [];
  const dial = rigDial(chain, stops);
  return (
    <div className="rh-work">
      <div className="rh-card">
        <div>
          <p className="rh-kicker">Tower on the plate</p>
          <h2 className="rh-title">{chain.state === "stopping" ? "Stopping the rig calibration…" : "Calibrating the rig"}</h2>
          <p className="rh-lead">Keep clear of the plate and don’t touch the cameras.</p>
          {!answering && (
            <div className="rh-state">
              <Pill tone="err">Console not answering</Pill>
            </div>
          )}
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
              {s.state === "running" && p?.of && p.stop ? (
                <>
                  Stop <b className="rh-num">{p.stop}</b> of <span className="rh-num">{p.of}</span>.
                  <div className="rh-bar">
                    <i style={{ width: `${(p.stop / p.of) * 100}%` }} />
                  </div>
                </>
              ) : s.state === "running" ? (
                (PHASE[p?.phase ?? ""] ?? STEP_HINT[s.name])
              ) : (
                (s.reason ?? stepResult(s) ?? (s.state === "todo" ? STEP_HINT[s.name] : null))
              )}
            </Check>
          ))}
        </ol>
        <div className="rh-actions">
          <button className="btn btn-stop" onClick={onStop} disabled={stopping}>
            {stopping ? "Stopping…" : "■ Stop"}
          </button>
          <span className="rh-hint">E-STOP (top right) stops the plate at once.</span>
        </div>
        {!answering && <NotAnswering lastOk={lastOk} />}
        {error && <Note tone="err">{error}</Note>}
      </div>
      <div className="rh-camcol">
        <LiveCameras
          cameras={rig?.cameras ?? []}
          foot={() =>
            p?.of && p.stop ? <span>{`stop ${p.stop} of ${p.of}${p.angle != null ? ` · ${p.angle.toFixed(0)}°` : ""}`}</span> : null
          }
        />
        {rig && stops.length > 0 && (
          <div className="rh-panel">
            <div className="rh-panel-title">
              Plate <span className="rh-num rh-dim">{p?.of && p.stop ? `stop ${p.stop} of ${p.of}` : ""}</span>
            </div>
            <StopDial
              stops={stops}
              travel={rig.travel}
              side0Stop={rig.side0_stop ?? 180}
              taken={new Map()}
              done={dial.done}
              current={dial.current}
              angle={p?.angle ?? null}
              object
            />
          </div>
        )}
      </div>
    </div>
  );
}

function RigResult({
  chain,
  rig,
  onDone,
  onAgain,
  onDebug,
}: {
  chain: RigChain;
  rig: RigInfo | null;
  onDone: () => void;
  onAgain: () => void;
  onDebug: () => void;
}) {
  const s = chain.summary;
  const verdict = rigVerdictName(chain);
  const v = rigVerdictOf({ verdict });
  const gate = gateOf(s?.gate);
  const fit = s?.gate?.fit_px ?? null;
  const saved = verdict === "saved" || verdict === "saved_with_warning";
  const failed = chain.steps?.find((x) => x.name === chain.failed_step);
  return (
    <div className="rh-work">
      <div className="rh-card">
        <div className={`rh-band ${v.tone}`} role="status">
          <div className="rh-band-word">
            {v.mark} {v.word}
          </div>
          <p className="rh-band-next">
            {s?.next ||
              (failed ? `${failed.label}: ${failed.reason ?? chain.reason ?? "it failed"}` : (chain.reason ?? ""))}
          </p>
        </div>
        {fit !== null && <FitGauge fit={fit} />}
        {s?.gate?.precision && (
          <div className="rh-facts">
            {Object.entries(s.gate.precision).map(([c, p]) => {
              const ok = precisionOk(p);
              return (
                <Fact
                  key={c}
                  label={`Camera ${c.toUpperCase()} precision`}
                  value={mmText(p.mm)}
                  sub={
                    <>
                      <span className="rh-num">{degText(p.deg)}</span> · limit ±{PRECISION_MM} mm / ±
                      {PRECISION_DEG}° {ok ? "✓" : "✕"}
                    </>
                  }
                />
              );
            })}
          </div>
        )}
        {gate.why && !saved && <Note tone="err">Not saved: {gate.why}.</Note>}
        {saved && !!s?.gate?.warnings?.length && <Note tone="warn">{s.gate.warnings.join("; ")}.</Note>}
        {!!s?.gate?.retake?.length && (
          <Note tone="idle">
            Photos over 3 px: <span className="rh-num">{s.gate.retake.map((r) => `${r.photo} ${r.px.toFixed(1)} px`).join(", ")}</span>
            . They never block; calibrate again if the fit is poor.
          </Note>
        )}
        <div className="rh-actions">
          {saved ? (
            <>
              <button className="btn btn-primary" onClick={onDone}>
                Done
              </button>
              <button className="btn btn-secondary" onClick={onAgain}>
                Calibrate again
              </button>
            </>
          ) : (
            <>
              <button className="btn btn-primary" onClick={onAgain}>
                Calibrate again
              </button>
              {failed && (
                <button className="btn btn-secondary" onClick={onDebug}>
                  Open the steps one by one
                </button>
              )}
              <button className="btn btn-secondary" onClick={onDone}>
                Close
              </button>
            </>
          )}
        </div>
      </div>
      <div className="rh-camcol">
        <LiveCameras cameras={rig?.cameras ?? []} />
        <div className="rh-panel">
          <div className="rh-panel-title">The rule for saving</div>
          <ul className="rh-rules">
            <li>
              <b className="ok">Under 1.0 px:</b> saved.
            </li>
            <li>
              <b className="warn">1.0 to 1.6 px:</b> saved, with a warning.
            </li>
            <li>
              <b className="err">Over 1.6 px, or a camera worse than ±0.5 mm / ±0.2°:</b> not saved. Calibrate again.
            </li>
          </ul>
        </div>
      </div>
    </div>
  );
}

export function RigScreen({
  rig,
  status,
  unread,
  check,
  checking,
  checkError,
  rigBusy,
  chain,
  chainAvailable,
  answering,
  lastOk,
  lost,
  closeLost,
  refreshChain,
  seen,
  onSeen,
  onMeasure,
  onDebug,
}: {
  rig: RigInfo | null;
  status: RigStatus | null;
  unread: string | null;
  check: () => void;
  checking: boolean;
  checkError: string | null;
  rigBusy: string | null; // why the rig can't be checked or calibrated now (a hand on it)
  chain: RigChain | null;
  chainAvailable: boolean | null;
  answering: boolean; // the console answers the rig chain's polls
  lastOk: number | null; // when it last did (ms)
  lost: ChainSeen | null; // a rig calibration lost to a restart of the console
  closeLost: () => void;
  refreshChain: () => void;
  seen: number | null; // the rig calibration whose result was closed
  onSeen: (started: number | null) => void;
  onMeasure: () => void;
  onDebug: () => void;
}) {
  const [cal, setCal] = useState<CalStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const calibratedAt = status?.calibrated_at ?? null;
  useEffect(() => {
    visualApi.status().then(setCal, () => setCal(null));
  }, [calibratedAt]);

  const start = () => {
    closeLost();
    clearPrep(); // the tower goes on the plate: the hand's ticks start again after
    if (chainAvailable === false) return onDebug();
    setStarting(true);
    setError(null);
    visualApi
      .rigChainStart()
      .catch((e: Error) => setError(e.message))
      .finally(() => {
        setStarting(false);
        refreshChain();
      });
  };
  const stop = () => {
    setStopping(true);
    setError(null);
    visualApi
      .rigChainStop()
      .catch((e: Error) => setError(e.message))
      .finally(() => {
        setStopping(false);
        refreshChain();
      });
  };

  if (chain && chain.state !== "idle" && !chain.ended)
    return (
      <RigRunning
        chain={chain}
        rig={rig}
        onStop={stop}
        stopping={stopping || chain.state === "stopping"}
        error={error ?? checkError}
        answering={answering}
        lastOk={lastOk}
      />
    );
  if (chain?.ended && chain.started !== seen && chain.state !== "idle")
    return (
      <RigResult
        chain={chain}
        rig={rig}
        onDone={() => onSeen(chain.started ?? null)}
        onAgain={() => {
          onSeen(chain.started ?? null);
          start();
        }}
        onDebug={() => {
          onSeen(chain.started ?? null);
          onDebug();
        }}
      />
    );

  const needs = status ? rigNeedsWork(status) : false;
  const never = !!status && !status.calibrated_at;
  const last = status?.last_check && !status.last_check.stale ? status.last_check : null;
  const warned = !!last?.warnings.length;
  const fit = cal?.steps.find((s) => s.id === "rotation")?.numbers.residual_px ?? null;
  const tone = !status ? "idle" : never ? "err" : needs ? "warn" : "ok";
  const title = unread
    ? "The rig’s status can’t be read"
    : !status
      ? "Reading the rig…"
      : never
        ? "The rig is not calibrated"
        : status.due
          ? "The rig calibration is due"
          : warned
            ? "The last rig check warned"
            : "The rig is ready";
  const lead = unread
    ? unread
    : !status
      ? ""
      : never
        ? "Put the tower on the plate and calibrate the rig once before measuring a hand."
        : status.due
          ? `Last calibrated ${when(status.calibrated_at)}; it was due ${whenDay(status.due_at)}. Put the tower on the plate and calibrate before measuring a hand.`
          : warned
            ? `${last!.warnings.join("; ")}. Check again with the tower on the plate, or calibrate the rig.`
            : `Calibrated ${when(status.calibrated_at)}. The next full calibration is due ${whenDay(status.due_at)}.`;
  // Until /rig-chain has answered the one button is assumed (start() checks again).
  const calibrate = chainAvailable !== false ? (
    <>
      Calibrate the rig <small>tower on the plate</small>
    </>
  ) : (
    <>Calibrate the rig step by step</>
  );
  return (
    <div className="rh-work">
      <div className="rh-card">
        <div className="rh-hero">
          <div className={`rh-big-icon ${tone}`}>{tone === "ok" ? "✓" : tone === "idle" ? "…" : tone === "err" ? "✕" : "!"}</div>
          <div>
            <h2 className="rh-title">{title}</h2>
            <p className="rh-lead">{lead}</p>
          </div>
        </div>
        {lost && (
          <Note tone="err">
            {lostText(lost, "rig")}{" "}
            <button className="rh-link" onClick={closeLost}>
              OK
            </button>
          </Note>
        )}
        {status?.calibrated_at && (
          <div className="rh-facts">
            {fit !== null && <Fact label="Fit" value={`${fit.toFixed(2)} px`} sub="limit 1.6 px" />}
            <Fact label="Next calibration" value={whenDay(status.due_at)} sub={`every ${status.recalibrate_every_days} days`} />
            <Fact
              label="Last quick check"
              value={last ? when(last.at) : "none yet"}
              sub={last ? (warned ? "warned" : status.thresholds_on ? "matched the calibration" : "numbers only") : "10 s, tower on the plate"}
            />
          </div>
        )}
        <div className="rh-actions">
          {needs || !status ? (
            <button className="btn btn-primary" onClick={start} disabled={starting || !!rigBusy || !status}>
              {starting ? "starting…" : calibrate}
            </button>
          ) : (
            <button className="btn btn-primary" onClick={onMeasure}>
              Measure a hand →
            </button>
          )}
          {!never && (
            <button
              className="btn btn-secondary"
              onClick={check}
              disabled={checking || !!rigBusy || !status}
              title="One photo per camera of the tower on the plate, against the rig calibration. Nothing turns."
            >
              {checking ? "checking…" : (
                <>
                  Check the rig <small>10 s · tower on the plate</small>
                </>
              )}
            </button>
          )}
        </div>
        {rigBusy && <p className="rh-hint">{rigBusy}</p>}
        {!needs && status && !rigBusy && (
          <p className="rh-hint">
            Moved the cameras or the plate?{" "}
            <button className="rh-link" onClick={start} disabled={starting}>
              Calibrate the rig anyway
            </button>
          </p>
        )}
        {chainAvailable === false && needs && (
          <p className="rh-hint">This console has no one-button rig calibration yet: the steps open one by one.</p>
        )}
        {(error || checkError) && <Note tone="err">{error ?? checkError}</Note>}
      </div>
      <div className="rh-camcol">
        <LiveCameras cameras={rig?.cameras ?? []} />
        {last && (
          <Note tone={warned ? "warn" : "idle"}>
            Last check {when(last.at)}: <span className="rh-num">{checkText(last)}</span>.
            {!status?.thresholds_on && " The quick check has no limits yet: it shows its numbers, it doesn’t judge them."}
          </Note>
        )}
      </div>
    </div>
  );
}

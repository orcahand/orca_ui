// The rig's status in one line above the Visual calibration page (GET /rig-check,
// visual_calibration.rig_check): when the rig was calibrated and when that is due again, the
// last quick check (the tower in one still per camera against the calibration) and how the
// hand run's fit residual moves. "Check the rig" takes the quick check. Grey while the
// thresholds are off (they only measure); amber when the calibration is due, or once a
// threshold set later warns.

import { useCallback, useEffect, useState } from "react";
import { visualApi, type HandRun, type RigCheck, type RigStatus, type RunDrift } from "./api";

const REFRESH_MS = 60_000; // the due date passes while the page is open

const when = (iso: string | null | undefined) =>
  iso
    ? new Date(iso).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
    : "–";

/** A check's numbers in a few words: B against A (deg, mm), each camera's tiles reprojected (px). */
function checkText(c: RigCheck): string {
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

/** Per camera, what its own fit of the tower rests on: the tooltip of the check. */
function cameraText(c: RigCheck): string {
  return Object.entries(c.cameras ?? {})
    .map(
      ([k, v]) =>
        `camera ${k.toUpperCase()}: own fit ${v.pnp_px.toFixed(2)} px, ${v.corners} corners` +
        (v.dropped ? ` (${v.dropped} dropped)` : "") +
        `, ${v.faces ?? "?"} faces, tiles ${(v.tiles ?? []).join(", ")}`,
    )
    .join("\n");
}

/** `applied`: changes whenever a calibration is applied on the page (the line is read again then). */
export function RigStatusLine({ run, applied }: { run: HandRun | null; applied?: number }) {
  const [status, setStatus] = useState<RigStatus | null>(null);
  const [error, setError] = useState<string | null>(null); // the check's refusal
  const [unread, setUnread] = useState<string | null>(null); // the status could not be read
  const [checking, setChecking] = useState(false);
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
    const id = window.setInterval(refresh, REFRESH_MS);
    return () => window.clearInterval(id);
  }, [refresh, applied]);

  const check = () => {
    setChecking(true);
    setError(null);
    visualApi
      .rigCheck()
      .then((s) => {
        setStatus(s);
        setUnread(null);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setChecking(false));
  };

  const busy = run?.state === "running";
  const drift = run && run.state !== "idle" ? run.progress?.drift : null;
  const last = status?.last_check ?? null;
  const stale = !!last?.stale;
  const warned = !!((!stale && last?.warnings.length) || drift?.warning);
  const due = !!status?.due;
  return (
    <div className={`visual-cal-status${due || warned ? " due" : ""}`}>
      <span>
        <b>Rig</b>{" "}
        {!status
          ? unread
            ? ""
            : "…"
          : status.calibrated_at
            ? `calibrated ${when(status.calibrated_at)} · ${due ? "due since" : "next"} ${when(status.due_at)}`
            : "not calibrated"}
      </span>
      {unread && <span className="err">{unread}</span>}
      {status && (
        <span
          title={
            last && !stale ? `${cameraText(last)}\nagainst the calibration of ${when(last.calibrated_at)}` : undefined
          }
        >
          {checking
            ? "checking the rig…"
            : !last
              ? "no quick check yet"
              : stale
                ? `last check ${when(last.at)} was against an earlier calibration: check again`
                : `last check ${when(last.at)}: ${checkText(last)}`}
          {!stale && last?.warnings.length ? ` · ${last.warnings.join("; ")}` : ""}
        </span>
      )}
      {drift && (
        <span title={`hand run of ${run?.hand ?? "?"}: the median fit residual of its solved poses`}>
          hand run: {driftText(drift)}
          {drift.warning ? ` · ${drift.warning}` : ""}
        </span>
      )}
      {status && !status.thresholds_on && <span className="dim">thresholds off: numbers only</span>}
      {error && <span className="err">{error}</span>}
      <button
        className="btn btn-secondary btn-sm"
        onClick={check}
        disabled={checking || busy}
        title={
          busy
            ? "The hand run is on the rig: check it once the run has ended"
            : "The calibration tower on the plate, two faces to each camera: one photo per camera, against the rig calibration"
        }
      >
        Check the rig
      </button>
    </div>
  );
}

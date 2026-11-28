// Every step on its own, for when a big button stops at one: this computer (the rig doctor), the
// rig's steps with the tower on the plate, the hand's with the hand on it, the research extras with
// --research-ui, and the boards on USB with their ports. Open shows the step's own page.

import { useEffect, useRef, useState, type RefObject } from "react";
import { useAppStore, useResearchUi } from "../../state/appStore";
import { loadBoards, useBoards } from "../../state/boardsStore";
import type { HandRun, RigInfo, RigStatus } from "./api";
import { ASSEMBLER_STEPS, STEPS, type StepDef, type StepId } from "./instructions";
import { calibratedToday, runNote, runOfKind } from "./MeasureJointRanges";
import { RigDoctor } from "./RigDoctor";
import { CHAIN_MINUTES, CHECK_NOTE, checkText, cycleFocus, when } from "./rigHandsModel";
import { Note } from "./rigHandsUi";

type Mark = "ok" | "warn" | "idle";
const GLYPH: Record<Mark, string> = { ok: "✓", warn: "!", idle: "○" };
const short = (d: string) => d.split("/").pop() || d;
/** The tower's seat as the instructions want it, and the last calibration's when it was turned from it. */
function mountLast(rig: RigInfo | null): string {
  const turned = rig?.mounting ? ((Math.round(rig.mounting.yaw) % 360) + 360) % 360 : 0;
  return `side 0 toward camera A, plate parked at ${rig?.swap_angle ?? 180}°${turned ? ` · the last calibration found it turned ${turned}°` : ""}`;
}
const FOCUSABLE = "button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex='-1'])";

function Row({
  mark,
  name,
  last,
  action,
  onClick,
  disabled,
}: {
  mark: Mark;
  name: string;
  last: string;
  action: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <div className="rh-drow">
      <span className={`rh-drow-st ${mark}`} aria-label={mark}>
        {GLYPH[mark]}
      </span>
      <div>
        <div className="rh-drow-name">{name}</div>
        {last && <div className="rh-drow-last">{last}</div>}
      </div>
      <button className="btn btn-secondary btn-sm" onClick={onClick} disabled={disabled}>
        {action}
      </button>
    </div>
  );
}

export function DebugDrawer({
  open,
  onClose,
  onOpen,
  rig,
  status,
  run,
  check,
  checking,
  checkError,
  checkBlocked,
  returnFocus,
}: {
  open: boolean;
  onClose: () => void;
  onOpen: (step: StepId) => void;
  rig: RigInfo | null;
  status: RigStatus | null;
  run: HandRun | null;
  check: () => void;
  checking: boolean;
  checkError: string | null;
  checkBlocked: string | null;
  returnFocus?: RefObject<HTMLElement | null>; // where the focus goes back to on close
}) {
  const research = useResearchUi();
  const hand = useAppStore((s) => s.handInfo?.hand ?? null);
  const handState = useAppStore((s) => s.status?.state ?? null);
  const [boards] = useBoards();
  const [top, setTop] = useState(0); // under the header: its E-STOP stays in reach
  // Once per opening: the boards are a probe of the serial ports.
  useEffect(() => {
    if (!open) return;
    setTop(Math.max(0, document.querySelector("header")?.getBoundingClientRect().bottom ?? 0));
    loadBoards().catch(() => undefined);
  }, [open]);
  const close = useRef(onClose);
  close.current = onClose;
  const panel = useRef<HTMLElement>(null);
  const back = useRef(returnFocus);
  back.current = returnFocus;
  // A dialog under the live header: the focus moves into it, Tab goes round it and the header's
  // E-STOP (after its last, before its first: E-STOP is never out of reach of the keyboard),
  // Escape closes it, and the focus goes back to the button that opened it. Not aria-modal: the
  // header outside it stays live.
  useEffect(() => {
    if (!open) return;
    panel.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") return close.current();
      if (e.key !== "Tab" || !panel.current) return;
      const estop = document.querySelector<HTMLElement>("header .btn-estop:not([disabled])");
      const cycle = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE), ...(estop ? [estop] : [])];
      const to = cycleFocus(cycle, document.activeElement as HTMLElement | null, e.shiftKey);
      if (!to) return;
      e.preventDefault();
      to.focus();
    };
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      back.current?.current?.focus();
    };
  }, [open]);
  if (!open) return null;

  const mine = run && run.hand === hand?.id ? run : null;
  const measure = runOfKind(mine, "measure").run;
  const verify = runOfKind(mine, "check").run;
  const runMark = (r: HandRun | null): Mark =>
    r?.state === "done" ? "ok" : r?.state === "failed" || r?.state === "stopped" ? "warn" : "idle";
  const last = status?.last_check && !status.last_check.stale ? status.last_check : null;
  const rigDevices = new Set(rig?.rig_board.devices ?? []);

  const known: Partial<Record<StepId, { mark: Mark; last: string }>> = {
    mount: { mark: "idle", last: mountLast(rig) },
    camera: { mark: "idle", last: "A low, almost level · B high, 45° down" },
    lens: { mark: "idle", last: "one photo per camera at every stop, then a solve" },
    rotation: {
      mark: status?.calibrated_at ? "ok" : "idle",
      last: status?.calibrated_at ? `saved ${when(status.calibrated_at)}` : "the same sweep again; saves the rig",
    },
    swap: { mark: "idle", last: `parks at ${rig?.swap_angle ?? 180}°, overlay of the hand on the cameras` },
    "hand-board": {
      mark: handState === "connected" && hand ? "ok" : "idle",
      last: handState === "connected" && hand ? `${hand.id} connected` : (handState ?? ""),
    },
    "hand-calibrate": {
      mark: calibratedToday(hand?.calibration.calibrated_at) ? "ok" : "idle",
      last: hand?.calibration.calibrated_at ? `calibrated ${when(hand.calibration.calibrated_at)}` : `about ${CHAIN_MINUTES.calibrate} min`,
    },
    "hand-measure": { mark: runMark(measure), last: runNote(measure) },
    "hand-results": { mark: "idle", last: "per joint, before and measured" },
    "hand-write": { mark: "idle", last: "calibration and ranges, then read back" },
    "hand-verify": { mark: runMark(verify), last: verify ? runNote(verify) : CHECK_NOTE },
  };
  const rows = (steps: StepDef[]) =>
    steps.map((s) => (
      <Row
        key={s.id}
        mark={known[s.id]?.mark ?? "idle"}
        name={`${s.title}${s.tag ? ` (${s.tag})` : ""}`}
        last={known[s.id]?.last ?? ""}
        action="Open"
        onClick={() => onOpen(s.id)}
      />
    ));
  const offered = research ? STEPS : ASSEMBLER_STEPS;
  return (
    <>
      <div className="rh-scrim" onClick={onClose} style={{ top }} />
      <aside
        ref={panel}
        className="rh-drawer"
        role="dialog"
        aria-labelledby="rh-drawer-title"
        tabIndex={-1}
        style={{ top }}
      >
        <div className="rh-drawer-head">
          <div>
            <h2 id="rh-drawer-title">Debug steps</h2>
            <p className="rh-hint">Each step on its own, for when a big button stops at one. The big buttons run them for you.</p>
          </div>
          <button className="rh-x" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        <div className="rh-drawer-body">
          <section className="rh-dgroup">
            <h3>This computer</h3>
            <RigDoctor />
          </section>
          <section className="rh-dgroup">
            <h3>Rig · tower on the plate</h3>
            {rows(offered.filter((s) => s.phase === "rig"))}
            <Row
              mark={last ? (last.warnings.length ? "warn" : "ok") : "idle"}
              name="Quick rig check"
              last={last ? `${when(last.at)} · ${checkText(last)}` : "one photo per camera, nothing turns"}
              action={checking ? "checking…" : "Check"}
              onClick={check}
              disabled={checking || !!checkBlocked || !status?.calibrated_at}
            />
            {checkError && <Note tone="err">The quick check failed: {checkError}</Note>}
          </section>
          <section className="rh-dgroup">
            <h3>Hand · hand on the plate</h3>
            {rows(offered.filter((s) => s.phase === "hand" && !s.research))}
          </section>
          {research && (
            <section className="rh-dgroup">
              <h3>Research extras</h3>
              {rows(offered.filter((s) => s.research))}
            </section>
          )}
          <section className="rh-dgroup">
            <h3>Boards on USB</h3>
            <div className="rh-ports">
              {!boards ? (
                <div>looking…</div>
              ) : !boards.available ? (
                <div>no serial ports here (simulated hand)</div>
              ) : !boards.boards.length ? (
                <div>no boards found</div>
              ) : (
                boards.boards.map((b) => {
                  const turntable = rigDevices.has(b.device) || b.ports.some((p) => rigDevices.has(p));
                  return (
                    <div key={b.device} className={turntable || !b.held_by_console ? "dimr" : ""}>
                      <span>{short(b.device)}</span>
                      <span>
                        {turntable
                          ? "turntable (rig board) · never the hand"
                          : [
                              b.kind === "motor_adapter" ? "motor adapter" : `${b.side ?? "?"} hand`,
                              b.serial ?? b.hand_id,
                              b.held_by_console ? "this console" : b.busy ? "in use" : "",
                              boards.selected === b.device ? "picked" : "",
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </section>
          {!research && (
            <p className="rh-hint">
              Research extras (the Study tab, hand pose, overlay check, sandbox) stay hidden. Start the console with{" "}
              <code>--research-ui</code> to show them.
            </p>
          )}
        </div>
      </aside>
    </>
  );
}

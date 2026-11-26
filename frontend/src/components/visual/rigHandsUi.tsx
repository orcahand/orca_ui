// The Rig & hands page's small parts: a state's mark (icon, colour and word, never colour alone),
// a checklist row, a fact tile, a note and the fit gauge.

import type { ReactNode } from "react";
import { FIT_GOOD_PX, FIT_MAX_PX, type Tone } from "./rigHandsModel";

export type ItemState = "todo" | "run" | "done" | "warn" | "fail" | "skip";

const MARK: Record<ItemState, string> = { todo: "", run: "", done: "✓", warn: "!", fail: "✕", skip: "–" };

/** A chain step's state as a checklist row's. */
export function itemOf(state: string): ItemState {
  return state === "running"
    ? "run"
    : state === "done"
      ? "done"
      : state === "failed"
        ? "fail"
        : state === "stopped"
          ? "warn"
          : state === "skipped"
            ? "skip"
            : "todo";
}

export function Pill({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`rh-pill ${tone}`}>{children}</span>;
}

export function Check({
  n,
  state,
  title,
  side,
  children,
}: {
  n: number;
  state: ItemState;
  title: ReactNode;
  side?: ReactNode; // right: a time, "auto"
  children?: ReactNode;
}) {
  return (
    <li className="rh-check" data-s={state}>
      <span className="rh-mark" aria-label={state}>
        {MARK[state] || (state === "todo" ? n : "")}
      </span>
      <div className="rh-check-body">
        <div className="rh-check-title">{title}</div>
        {children && <div className="rh-check-detail">{children}</div>}
      </div>
      <span className="rh-check-side">{side}</span>
    </li>
  );
}

export function Fact({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="rh-fact">
      <span className="rh-fact-label">{label}</span>
      <span className="rh-fact-value">{value}</span>
      {sub && <span className="rh-fact-sub">{sub}</span>}
    </div>
  );
}

const NOTE_ICON = { info: "i", ok: "✓", warn: "!", err: "✕", idle: "i" } as const;

export function Note({
  tone,
  children,
  icon,
}: {
  tone: keyof typeof NOTE_ICON;
  children: ReactNode;
  icon?: string;
}) {
  return (
    <div className={`rh-note ${tone}`} role={tone === "err" ? "alert" : undefined}>
      <span className="rh-note-ic">{icon ?? NOTE_ICON[tone]}</span>
      <div>{children}</div>
    </div>
  );
}

/** A run goes on and the console does not answer: what shows is from its last answer. */
export function NotAnswering({ lastOk }: { lastOk: number | null }) {
  const at = lastOk ? new Date(lastOk).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : null;
  return (
    <Note tone="err">
      <b>Console not answering{at ? ` since ${at}` : ""}.</b> What shows here is from its last answer, and the time left is
      not known. The run may still be going: keep the console app open. This page picks it up again when the console
      answers.
    </Note>
  );
}

const SCALE = 2.5; // px across the gauge

/** The fit against the save gate: good, usable, blocked. */
export function FitGauge({ fit }: { fit: number }) {
  const at = Math.min(1, Math.max(0, fit / SCALE)) * 100;
  const cols = `${FIT_GOOD_PX}fr ${FIT_MAX_PX - FIT_GOOD_PX}fr ${SCALE - FIT_MAX_PX}fr`;
  return (
    <div className="rh-gauge" role="img" aria-label={`Fit ${fit.toFixed(2)} px`}>
      <div className="rh-gauge-track" style={{ gridTemplateColumns: cols }}>
        <i />
        <i />
        <i />
        <span className="rh-gauge-marker" style={{ left: `${at}%` }} data-v={`${fit.toFixed(2)} px`} />
      </div>
      <div className="rh-gauge-scale" style={{ gridTemplateColumns: cols }}>
        <span>0 · good</span>
        <span>{FIT_GOOD_PX.toFixed(1)} · usable</span>
        <span>{FIT_MAX_PX} · blocked</span>
      </div>
    </div>
  );
}

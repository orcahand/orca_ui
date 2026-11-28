// The tower's list on the rig screen, before a rig check or calibration, shaped like the hand's
// (HandScreen.HandPrepare): Park ticked by the console, the hand off, the tower seated and nothing in
// the way ticked by the assembler. All four gate Calibrate and Check (RigScreen).

import { useEffect, useState } from "react";
import type { RigInfo, Turntable } from "./api";
import { TowerFigure } from "./MountFigures";
import { clearPrep, clearTowerPrep, parkPlate, store, stored, TOWER_PREP_KEY } from "./rigHandsData";
import {
  NO_PREP,
  plateAt,
  prepAuto,
  prepLeft,
  prepOf,
  prepRedo,
  prepStale,
  prepTick,
  redoes,
  TOWER_PREP,
  TOWER_PREP_AFTER,
  TOWER_PREP_NAME,
  type Prep,
  type TowerPrepId,
} from "./rigHandsModel";
import { Check, Note } from "./rigHandsUi";

export interface TowerPrep {
  prep: Prep<TowerPrepId>;
  left: TowerPrepId[]; // what is left to tick before Calibrate or Check
  swap: number;
  travel: number;
  plate: ReturnType<typeof plateAt>;
  angle: number | null; // the plate's, when it is read
  tick: (id: TowerPrepId, on?: boolean) => void;
  redo: (id: TowerPrepId) => void;
  park: () => Promise<void>;
  busy: string | null;
  error: string | null;
}

export function useTowerPrep(
  rig: RigInfo | null,
  tt: Turntable | null,
  setTt: (t: Turntable) => void,
  handEvent: number | null, // the last time a hand went on the plate (ms): ticks from before are stale
): TowerPrep {
  const [prep, setPrep] = useState<Prep<TowerPrepId>>(() => prepOf<TowerPrepId>(stored<unknown>(TOWER_PREP_KEY, null)));
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const update = (f: (p: Prep<TowerPrepId>) => Prep<TowerPrepId>) =>
    setPrep((p) => {
      const next = f(p);
      if (next !== p) store(TOWER_PREP_KEY, next);
      return next;
    });
  const tick = (id: TowerPrepId, on = true) => {
    if ((id === "hand" || id === "seated") && on) clearPrep(); // the hand came off, the tower went on: the hand's list starts again
    update((p) => prepTick(p, id, on));
  };
  const redo = (id: TowerPrepId) => update((p) => prepRedo(p, id, TOWER_PREP_AFTER));
  useEffect(() => {
    if (prepStale(prep, handEvent)) {
      clearTowerPrep();
      setPrep(NO_PREP);
    }
  }, [prep, handEvent]);

  const swap = rig?.swap_angle ?? 180;
  const plate = plateAt(tt, swap);
  useEffect(() => {
    update((p) => prepAuto(p, plate));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plate, prep.ticks.parked, prep.held]);

  const park = async () => {
    setBusy("parking…");
    setError(null);
    try {
      await parkPlate(tt, setTt);
      tick("parked");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const left = prepLeft(prep.ticks, TOWER_PREP);
  return {
    prep,
    left,
    swap,
    travel: rig?.travel ?? 320,
    plate,
    angle: tt?.connected && tt.angle !== null && tt.angle !== undefined ? tt.angle : null,
    tick,
    redo,
    park,
    busy,
    error,
  };
}

export function TowerChecklist({ t, blocked }: { t: TowerPrep; blocked: string | null }) {
  const done = t.prep.ticks;
  const deg = <span className="rh-num">{t.swap}°</span>;
  const redoLink = (id: TowerPrepId) => (
    <button
      className="rh-link"
      onClick={() => t.redo(id)}
      disabled={!!t.busy}
      title={
        redoes(id, TOWER_PREP_AFTER).length > 1
          ? `Untick this and what rests on it: ${redoes(id, TOWER_PREP_AFTER)
              .slice(1)
              .map((r) => TOWER_PREP_NAME[r])
              .join(", ")}`
          : "Untick this step"
      }
    >
      Redo
    </button>
  );
  return (
    <div className="rh-tower-prep">
      <p className="rh-kicker">Before you check or calibrate: the tower on the plate</p>
      <ol className="rh-checklist">
        <Check
          n={1}
          state={done.parked ? "done" : "todo"}
          title="Park the plate"
          side={done.parked ? redoLink("parked") : <span className="rh-auto">auto</span>}
        >
          {done.parked ? (
            <>
              Parked at {deg}, torque off: the plate turns freely by hand.
              {!done.seated && t.angle !== null && t.plate === "away" && (
                <Note tone="warn">
                  The plate reads <span className="rh-num">{t.angle.toFixed(0)}°</span>. The tower goes on at {deg}: Redo and
                  park it again.
                </Note>
              )}
            </>
          ) : t.prep.held && t.plate === "parked" ? (
            <>
              Reopened. The plate reads <span className="rh-num">{t.angle?.toFixed(0)}°</span>, the park, torque off. Tick it
              if it has not been turned since, or park it again.
              <div className="rh-row">
                <button className="btn btn-secondary rh-tick" onClick={() => t.tick("parked")} disabled={!!t.busy}>
                  It is parked
                </button>
                <button className="rh-link" onClick={() => void t.park()} disabled={!!t.busy || !!blocked}>
                  {t.busy === "parking…" ? "parking…" : "Park it again"}
                </button>
              </div>
            </>
          ) : (
            <>
              The plate turns to {deg} and lets go. The tower goes on with the plate parked there.
              <div>
                <button className="btn btn-secondary rh-tick" onClick={() => void t.park()} disabled={!!t.busy || !!blocked}>
                  {t.busy === "parking…" ? "parking…" : "Park the plate"}
                </button>
              </div>
            </>
          )}
        </Check>
        <Check n={2} state={done.hand ? "done" : "todo"} title="Take the hand off" side={done.hand && redoLink("hand")}>
          If a hand is on the plate: undo the four side screws, lift it straight up off the two rods and put it aside with its
          cables.
          {!done.hand && (
            <div>
              <button className="btn btn-secondary rh-tick" onClick={() => t.tick("hand")} disabled={!!blocked}>
                Done, no hand on the plate
              </button>
            </div>
          )}
        </Check>
        <Check
          n={3}
          state={done.seated ? "done" : "todo"}
          title="Seat the tower: side 0 toward camera A"
          side={done.seated && redoLink("seated")}
        >
          Keep the plate parked at {deg}: don’t turn it. Put the tower on the two rods, upright, with the side marked{" "}
          <b>“0 → camera”</b> facing camera A. Slide it straight down until it sits flat and fully down, then do up the four
          side screws.
          {!done.seated && (
            <>
              <TowerFigure swap={t.swap} />
              <div>
                <button className="btn btn-secondary rh-tick" onClick={() => t.tick("seated")} disabled={!!blocked}>
                  Done, it matches
                </button>
              </div>
            </>
          )}
        </Check>
        <Check n={4} state={done.clear ? "done" : "todo"} title="Nothing in the way" side={done.clear && redoLink("clear")}>
          No cable on the plate or across its turn (<span className="rh-num">{t.travel}°</span>), and nothing between the tower
          and the cameras. Don’t touch the cameras.
          {!done.clear && (
            <div>
              <button className="btn btn-secondary rh-tick" onClick={() => t.tick("clear")} disabled={!!blocked}>
                Done
              </button>
            </div>
          )}
        </Check>
      </ol>
      {t.error && <Note tone="err">{t.error}</Note>}
    </div>
  );
}
